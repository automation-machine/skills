#!/usr/bin/env python3
"""Intent-aware review of a pull request or of local changes.

Two independent reviewers (intent and code), a blinded judge, one optional
rebuttal round, and a fixed disposition rule. Every agent call is a separate
headless CLI process started by agents.py, so each stage has a fresh context.

Standard library only. Requires git; gh for pull request mode.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import hashlib
import itertools
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import agents as clis
from discovery import classify, historical, prepare_context, inventory, openspec_configs, text_file, write
from processes import pause, remove_tree, run_tree, stop_on_signals
from scope import file_diffs, generated_paths, plan_parts

SKILL_DIR = Path(__file__).resolve().parent.parent
PROMPTS = SKILL_DIR / "prompts"
PROTOCOL = SKILL_DIR / "reference" / "protocol.md"


# These must match reference/protocol.md.
TYPES = {"bug", "maintainability", "violation", "scope", "evidence-gap", "drift", "broken-premise", "doc-conflict", "question"}
IMPACTS = ["low", "medium", "high", "critical"]
ORIGINS = {"introduced", "pre-existing"}
VERDICTS = {"confirmed", "refuted", "uncertain"}
PUBLIC_FIELDS = ("lens", "type", "impact", "origin", "file", "line_start", "line_end",
                 "claim", "evidence", "source", "needs_decision", "resolution", "decision")
# What the pipeline adds to a finding to decide what may be collapsed; an agent's answer cannot set it.
PIPELINE_FIELDS = ("part", "same_problem", "same_problem_reason", "also_reported_as", "also_reported_by")
# Types that ask a human to choose; with needs_decision, these findings must state the decision itself.
DECISION_TYPES = {"broken-premise", "doc-conflict", "question"}

DISPOSITIONS = {  # order = report order
    "decision-needed": "Needs a human decision",
    "blocking": "Blocking: confirmed, introduced, high or critical impact",
    "should-fix": "Should fix: confirmed, introduced, medium impact",
    "optional": "Optional: low impact",
    "noted": "Noted: unverified or pre-existing",
}
# Seconds before each new attempt after a temporary failure; the last value repeats. The CLIs already retry
# quickly themselves, so a failure that reaches the pipeline needs a longer wait.
RETRY_DELAYS = (30, 120)
# Failures that waiting a few minutes does not fix, even when the message also mentions a limit or a status code.
PERMANENT = re.compile(
    r"(?:usage|session|weekly|monthly|spending|5-hour) limit|hit your (?:\w+ )?limit|limit\b.{0,40}\bresets?\b"
    r"|quota|credit balance|billing|(?:error|status|http)\D{0,20}40[013]\b|authenticat|unauthorized|invalid api key"
    r"|prompt is too long|context (?:window|length)", re.I)
TEMPORARY = re.compile(
    r"(?:error|status|http)\D{0,20}(?:408|429|5\d\d)\b|rate.?limit|too many requests|overloaded|at capacity"
    r"|temporarily unavailable|service unavailable|bad gateway|internal server error|timed? ?out"
    r"|connection (?:error|reset|refused|closed|aborted)|error connecting|network error|fetch failed|socket hang up"
    r"|stream disconnected|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND", re.I)
PARALLEL_PARTS = 4  # code reviewers of a large change running at once
MAX_OPTIONAL = 5
MAX_AUTO_SOURCES = 5
# One time budget for all referenced-repository network steps, so slow remotes cannot stall
# or time out a pipeline.
AUTO_CONTEXT_SECONDS = 150
LOOKUP_BATCH = 100  # mentioned names looked up on GitHub per query, best ranked first
MAX_LOOKUPS = 500
VISIBILITY_RANK = {"PUBLIC": 0, "INTERNAL": 1, "PRIVATE": 2}
SOURCE_NAME = re.compile(r"[A-Za-z0-9_-]+")

# A link in the reviewed change could point at any file on this machine, and reading the link would read that file.
# Git then checks a link out as a small text file that holds its target.
NO_SYMLINKS = ("--config", "core.symlinks=false")

INSTRUCTION_FILES = re.compile(
    r"(^|/)(AGENTS|CLAUDE|REVIEW)\.md$|^\.agents/|^\.claude/|^\.codex/|^\.github/(copilot-instructions\.md|agents/|skills/)"
)


# --------------------------------------------------------------------------- helpers

def log(msg: str) -> None:
    print(f"[pr-review] {msg}", file=sys.stderr, flush=True)


def run_text(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    """Capture command output as UTF-8 on every platform."""
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", **kwargs)


def run(cmd: list[str], cwd: Path | None = None) -> str:
    result = run_text(cmd, cwd=cwd)
    if result.returncode != 0:
        raise RuntimeError(f"Command failed ({result.returncode}): {' '.join(cmd)}\n{(result.stderr or '').strip()}")
    return result.stdout or ""


def git(repo: Path, *args: str) -> str:
    return run(["git", *args], cwd=repo)


def ref_exists(repo: Path, ref: str) -> bool:
    return subprocess.run(["git", "rev-parse", "--verify", "--quiet", ref + "^{commit}"],
                          cwd=repo, capture_output=True).returncode == 0


def extract_json(text: str, key: str) -> dict | None:
    """Return the last JSON object in text that contains key, preferring fenced blocks."""
    for block in reversed(re.findall(r"```(?:json)?\s*\n(.*?)```", text, re.DOTALL)):
        try:
            obj = json.loads(block)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and key in obj:
            return obj
    decoder = json.JSONDecoder()
    for i in range(len(text) - 1, -1, -1):
        if text[i] == "{":
            try:
                obj, _ = decoder.raw_decode(text[i:])
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict) and key in obj:
                return obj
    return None


def resolve_agent(name: str) -> str:
    if name != "auto":
        clis.load(name)  # a wrong name or configuration is reported before anything is started
        return name
    for agent in clis.AUTO:
        if clis.installed(agent):
            return agent
    raise SystemExit(f"No agent CLI ({', '.join(clis.AUTO)}) found on PATH. Install one, or use --agent mock to test.")


# --------------------------------------------------------------------------- workspace

class Workspace:
    def __init__(self) -> None:
        self.repo = Path()
        self.dir: Path | None = None
        self.pr: dict | None = None
        self.base_ref = ""
        self.base_sha = ""
        self.head_sha = ""
        self.merge_base = ""
        self.label = ""
        self.snapshot = False
        self.code_mode = ""
        self.files_unstated = False  # the code reviewer cannot say which files it read
        self.versions: dict[str, str] = {}
        self.warnings: list[str] = []
        self.copies: list[Path] = []
        self.context: dict = {}
        self.changed_files: list[str] = []  # every file each reviewer must account for
        self.generated_files: list[str] = []  # changed, but left out of the review
        self.parts: list[dict] = []  # how the code review is divided; one part unless the change is large
        self.part_note = self.part_gap = ""  # reported only when the divided code review runs
        self.context_sources: list[dict] = []
        self.context_gaps: list[str] = []      # referenced repositories that could not be read: limitations
        self.context_errors: list[dict] = []   # their raw errors, which may contain local paths: final.json only
        self.incomplete: list[str] = []
        self.freshness = "local snapshot"
        self.elapsed_seconds = 0.0
        self.skill_version = ''

    @property
    def title(self) -> str:
        if self.pr:
            return f"PR #{self.pr['number']}: {self.pr['title']}"
        return f"Local changes on {self.label}" + (" (including uncommitted)" if self.snapshot else "")

    def cleanup(self) -> list[Path]:
        """Remove the snapshot checkouts and return any that could not be deleted; meta/, prompts, stage outputs and the report stay.

        Nothing was registered in the source repository (no worktrees or branches), so deleting
        the copies is all there is to clean up.
        """
        self.copies = [copy for copy in self.copies if not remove_tree(copy)]
        return self.copies


def copy_revision(source: Path, dest: Path, sha: str) -> None:
    """Independent refs and index, shared read-only objects; source checkout stays untouched."""
    run(["git", "-c", "core.hooksPath=/dev/null", "clone", *NO_SYMLINKS, "--quiet", "--shared", "--no-checkout",
         "--", str(source), str(dest)])
    git(dest, "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", sha)


def redact(text: str) -> str:
    """Drop credentials embedded in URLs (https://user:token@host/...) from text that is recorded or shown."""
    return re.sub(r"([a-z][a-z0-9+.-]*://)[^/@\s]*@", r"\1", str(text), flags=re.I)


def register_source(ws: Workspace, name: str, dest: Path, origin: str, ref: str, sha: str) -> dict:
    origin = redact(origin)
    from discovery import discover
    data = discover(dest, inventory(dest), [], "")
    entry = {"name": name, "path": origin, "ref": ref, "sha": sha,
             "snapshot": str(dest.relative_to(ws.dir)), "documents": data['documents'],
             "priority": data['priority'], "missing_links": data['missing_links']}
    ws.context_sources.append(entry)
    return entry


def source_dest(ws: Workspace, name: str) -> Path:
    dest = ws.dir / "sources" / name
    if dest.exists():
        raise SystemExit(f"Duplicate context source: {name}")
    ws.copies.append(dest)  # before anything is written, so that a failed snapshot is deleted too
    return dest


def snapshot_source(ws: Workspace, name: str, source: Path, ref: str) -> dict:
    sha = git(source, "rev-parse", "--verify", ref + "^{commit}").strip()
    dest = source_dest(ws, name)
    copy_revision(source, dest, sha)
    return register_source(ws, name, dest, str(source), ref, sha)


def context_roots(ws: Workspace) -> list[Path]:
    """Where sibling repositories live: $PR_REVIEW_CONTEXT_ROOTS, else the canonical checkout's parent."""
    configured = os.environ.get("PR_REVIEW_CONTEXT_ROOTS")
    if configured is not None:
        return [Path(p).expanduser() for p in configured.split(os.pathsep) if p]
    common = Path(git(ws.repo, "rev-parse", "--path-format=absolute", "--git-common-dir").strip())
    canonical = common.parent if common.name == ".git" else common
    return [canonical.parent]


class Budget:
    """A shared deadline: each network step gets what is left, capped, and none starts once it is spent."""

    def __init__(self, seconds: float) -> None:
        self.end = time.monotonic() + seconds

    def spent(self) -> bool:
        return self.end - time.monotonic() < 5

    def timeout(self, cap: int) -> int:
        if self.spent():
            raise RuntimeError("the time budget for referenced repositories is spent")
        return min(cap, int(self.end - time.monotonic()))


def network(cmd: list[str], timeout: int = 300, check: bool = True) -> str:
    """Git or gh with network access: never prompts (HTTPS or SSH), and gives up instead of hanging a review."""
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    env.setdefault("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")
    result = run_tree(cmd, timeout=timeout, env=env)
    if check and result.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd[:3])} failed: {(result.stderr or result.stdout).strip()[:300]}")
    return result.stdout or ("" if check else result.stderr) or ""


def repo_name(url: str) -> str:
    """The repository name in a git remote URL (SSH or HTTPS)."""
    return re.split(r"[/:]", re.sub(r"\.git$", "", url.strip().rstrip("/")))[-1]


def github_lookup(owner: str, names: list[str], budget: Budget) -> dict[str, dict]:
    """The repositories of `owner` with these names, looked up directly in one GraphQL query.

    Returns {lowercase name: {"name": ..., "visibility": "PUBLIC" | "INTERNAL" | "PRIVATE"}}. A name that is
    not a repository, or not one this user can read, is absent. Listing the owner's repositories instead
    stops at gh's 1,000-repository cap and silently misses the rest of a large organization.
    """
    if not names:
        return {}
    fields = " ".join(f"r{i}: repository(owner: {json.dumps(owner)}, name: {json.dumps(name)}) {{ name visibility }}"
                      for i, name in enumerate(names))
    # gh exits non-zero when any name is not found, but still prints the data for the others.
    out = network(["gh", "api", "graphql", "-f", f"query=query {{ {fields} }}"], timeout=budget.timeout(60), check=False)
    try:
        answer = json.loads(out)
    except ValueError:
        raise RuntimeError(f"gh api graphql gave no answer: {out.strip()[:200]}")
    if not isinstance(answer, dict) or not isinstance(answer.get("data"), dict):
        raise RuntimeError(f"gh api graphql gave no data: {json.dumps(answer)[:300]}")
    other = [e for e in answer.get("errors") or [] if e.get("type") != "NOT_FOUND"]
    if other:
        raise RuntimeError(f"gh api graphql failed: {other[0].get('message', other[0])}"[:300])
    found = {}
    for item in answer["data"].values():
        if isinstance(item, dict) and item.get("name"):
            found[str(item["name"]).lower()] = {"name": str(item["name"]), "visibility": str(item.get("visibility", "")).upper()}
    return found


def github_remote(repo: Path, remote: str) -> tuple[str, str] | None:
    """(owner, remote URL) when the reviewed repository's remote is on GitHub."""
    try:
        url = git(repo, "remote", "get-url", remote).strip()
    except RuntimeError:
        return None
    match = re.search(r"github\.com[:/]([^/]+)/[^/]+?(?:\.git)?/?$", url)
    return (match.group(1), url) if match else None


def remote_owner(url: str) -> tuple[str, str]:
    """(host, owner path) of a git remote: SSH and HTTPS forms of one GitHub owner compare equal."""
    url = url.strip()
    match = re.match(r"^[a-z][a-z0-9+.-]*://(?:[^@/]*@)?([^/]*)(/.*)$", url, re.I)
    if not match:
        match = re.match(r"^(?:[^@/]+@)?([^:/]{2,}):(?!//)(.+)$", url)
    host, path = (match.group(1), match.group(2)) if match else ("", url)
    path = re.sub(r"\.git$", "", path.rstrip("/"))
    return host.lower().split(":")[0], path.rsplit("/", 1)[0].strip("/").lower()


def sibling_url(url: str, name: str) -> str:
    """The reviewed repository's remote URL with another repository name: same host, owner and auth."""
    return re.sub(r"[^/:]+?(\.git)?/?$", lambda m: name + (m.group(1) or ""), url, count=1)


def default_branch(url: str, budget: Budget) -> str:
    head = network(["git", "ls-remote", "--symref", "--", url, "HEAD"], timeout=budget.timeout(60))
    match = re.search(r"^ref: refs/heads/(\S+)\s+HEAD", head, re.M)
    if not match:
        raise RuntimeError("the remote has no default branch")
    return match.group(1)


def last_fetched(repo: Path) -> str | None:
    """A sibling's remote default branch as last fetched. Never a local branch, which may be work in progress."""
    for ref in ("origin/HEAD", "origin/main", "origin/master"):
        if ref_exists(repo, ref):
            return ref
    return None


def snapshot_local(ws: Workspace, name: str, repo: Path, budget: Budget) -> tuple[dict, str]:
    """Snapshot a sibling checkout at its remote's current default branch, fetched into the snapshot.

    The snapshot borrows the sibling's objects read-only (a shared clone) and receives the fetch itself,
    so the sibling's refs, branches and working tree are never changed.
    """
    dest = source_dest(ws, name)
    run(["git", "-c", "core.hooksPath=/dev/null", "clone", *NO_SYMLINKS, "--quiet", "--shared", "--no-checkout", "--", str(repo), str(dest)])
    url = ""
    try:
        url = git(repo, "remote", "get-url", "origin").strip()
        branch = default_branch(url, budget)
        network(["git", "-C", str(dest), "fetch", "--quiet", "--no-tags", "--", url,
                 f"+refs/heads/{branch}:refs/remotes/origin/{branch}"], timeout=budget.timeout(300))
        (dest / ".git" / "FETCH_HEAD").unlink(missing_ok=True)  # it records the fetch URL, credentials included
        ref, note = f"origin/{branch}", "fetched now"
        sha = git(dest, "rev-parse", f"refs/remotes/{ref}^{{commit}}").strip()
    except (RuntimeError, subprocess.TimeoutExpired) as exc:
        ref = last_fetched(repo)
        if not ref:
            remove_tree(dest)
            raise RuntimeError(f"no fetched remote default branch to review against ({exc})")
        sha = git(repo, "rev-parse", "--verify", ref + "^{commit}").strip()
        note = f"the last fetched {ref}; fetching failed"
        ws.context_errors.append({"repository": name, "step": "fetch", "error": redact(exc)[:500]})
    git(dest, "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", sha)
    # The clone's branches mirror the sibling's local branches, which may be work in progress. Keep only the
    # recorded ref, so that `git log origin/<branch>` in the snapshot shows what the report names.
    for other in git(dest, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes").split():
        if other != f"refs/remotes/{ref}":
            git(dest, "update-ref", "--no-deref", "-d", other)
    git(dest, "update-ref", "--no-deref", f"refs/remotes/{ref}", sha)
    if url:
        git(dest, "remote", "set-url", "origin", redact(url))
    return register_source(ws, name, dest, str(repo), ref, sha), note


def snapshot_remote(ws: Workspace, name: str, url: str, budget: Budget) -> tuple[dict, str]:
    """A shallow clone of the default branch inside the work directory, deleted with the other snapshots.

    Shallow rather than blobless: a blobless snapshot fetches file contents lazily while reviewers read it,
    and reviewers run without network access. The current tree is complete; older history is not included.
    """
    dest = source_dest(ws, name)
    branch = default_branch(url, budget)
    network(["git", "-c", "core.hooksPath=/dev/null", "clone", *NO_SYMLINKS, "--quiet", "--depth", "1", "--single-branch",
             "--no-tags", "--no-checkout", "--branch", branch, "--", url, str(dest)], timeout=budget.timeout(300))
    sha = git(dest, "rev-parse", "HEAD").strip()
    git(dest, "remote", "set-url", "origin", redact(url))  # reviewers read this snapshot's .git
    git(dest, "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", sha)
    return register_source(ws, name, dest, url, f"origin/{branch}", sha), "cloned for this review"


def lookup_name(token: str) -> bool:
    """Whether a mentioned token is worth looking up as a repository that is not checked out.

    Repository names joined with `-` or `_` are; numbers, commit IDs and keys such as PROJ-6100 or ADR-059 are
    not, so a document full of identifiers costs no extra lookups.
    """
    return bool(re.search(r"[a-z].*[-_]|[-_].*[a-z]", token) and not re.search(r"[-_]$", token)
                and not re.fullmatch(r"[0-9a-f]{7,40}|[a-z]{2,10}-[0-9]+", token))


def mentions(text: str) -> dict[str, int]:
    counts: dict[str, int] = {}
    for token in re.findall(r"[A-Za-z0-9][A-Za-z0-9_.-]*", text):
        token = token.rstrip(".").lower().removesuffix(".git")
        counts[token] = counts.get(token, 0) + 1
    return counts


def auto_context_sources(ws: Workspace, text: tuple[str, str], wanted: set[str], remote: str = "origin") -> None:
    """Snapshot the repositories that the change's description, commits or documents name.

    A reviewer opens a referenced repository rather than stopping at the link. Every snapshot lives in the
    work directory and is deleted with the others: a local checkout beside the reviewed repository is
    borrowed read-only and its remote default branch fetched into the snapshot; a same-owner GitHub
    repository that is not checked out is cloned shallow. The user's checkouts are never changed.

    `text` is (the PR's own text, governing documents). Repositories the PR names, or an OpenSpec store the
    project configures, rank first and their absence is a limitation; repositories that governing documents
    merely mention fill the remaining places and are context.

    A report may be posted on the reviewed repository, so a source more restricted than it is named as such
    in "Review context", and a non-public source is not read at all for a public reviewed repository.
    """
    roots = [r for r in context_roots(ws) if r.is_dir()]
    if not roots:
        return
    budget = Budget(float(os.environ.get("PR_REVIEW_CONTEXT_TIMEOUT", AUTO_CONTEXT_SECONDS)))
    supplied = {s['name'] for s in ws.context_sources}
    own = {ws.repo.resolve(), Path(git(ws.repo, "rev-parse", "--path-format=absolute",
                                          "--git-common-dir").strip()).parent.resolve()}
    in_pr, in_docs = mentions(text[0]), mentions(text[1])
    candidates: dict[str, tuple[tuple[int, int, int], Path | None]] = {}

    def consider(name: str, path: Path | None) -> None:
        if (name in supplied or name.lower() in {c.lower() for c in candidates} or not SOURCE_NAME.fullmatch(name)
                or name in {'base', 'head', 'before'}):
            return
        # A plain word such as "docs" or "private" is not taken as a repository reference.
        if not (re.search(r"[-_0-9]", name) or name in wanted):
            return
        score = (int(name in wanted), in_pr.get(name.lower(), 0), in_docs.get(name.lower(), 0))
        if any(score):
            candidates[name] = (score, path)

    # A PR's own text selects the candidates, so only repositories of the reviewed repository's owner are
    # read: a sibling checkout of another owner (a private notes repository, say) is never pulled in.
    try:
        owner = remote_owner(git(ws.repo, "remote", "get-url", remote).strip())
    except RuntimeError:
        owner = None
        ws.warnings.append(f"Referenced repositories were not read: the reviewed repository has no {remote} remote "
                           "to compare their owner with; pass --context-source to add one.")
    github_names: dict[str, str] = {}  # candidate -> its repository name on GitHub
    for root in roots if owner else []:
        for repo in sorted(root.iterdir()):
            if not (repo / '.git').exists() or repo.resolve() in own:
                continue
            try:
                url = git(repo, "remote", "get-url", "origin").strip()
                same_owner = remote_owner(url) == owner
            except RuntimeError:
                same_owner = False
            if same_owner:
                consider(repo.name, repo)
                github_names[repo.name] = repo_name(url)
    origin = github_remote(ws.repo, remote) if owner else None
    visibility: dict[str, str] = {}
    reviewed_visibility = ""
    if origin:
        # Every mentioned name is looked up directly, so a repository is found however large the owner is.
        # The owner's own name is in every GitHub URL, so it is not taken as a mention of a repository.
        own_names = {r.name.lower() for r in own} | {repo_name(origin[1]).lower(), origin[0].lower()}
        for token in sorted(set(in_pr) | set(in_docs) | {w.lower() for w in wanted}):
            if token not in own_names and (token in {w.lower() for w in wanted} or lookup_name(token)):
                consider(token, None)

        def rank(name: str) -> tuple:
            return tuple(-v for v in candidates[name][0]) + (name,)

        mentioned = sorted((n for n in candidates if candidates[n][1] is None), key=rank)
        local = [n for n in candidates if candidates[n][1] is not None]
        # The first query also asks for the visibility of the local checkouts and the reviewed repository.
        extra = list(dict.fromkeys([github_names[n] for n in local] + [repo_name(origin[1])])) if candidates else []
        found: dict[str, dict] | None = {}
        checked = 0
        stopped = ""
        while extra or checked < len(mentioned):
            if checked:
                # Names are looked up best ranked first, and the names the change itself gives rank above
                # every name only governing documents mention. Stop once no unchecked name can take a place.
                following = rank(mentioned[checked])
                named = [n for n in mentioned[checked:] if any(candidates[n][0][:2])]
                ahead = [n for n in local if rank(n) < following] + [n for n in mentioned[:checked] if n in found]
                if len(ahead) >= MAX_AUTO_SOURCES and not named:
                    break
                if checked >= MAX_LOOKUPS:
                    stopped = f"limit {MAX_LOOKUPS}"
                    break
            batch = mentioned[checked:checked + LOOKUP_BATCH]
            try:
                found.update(github_lookup(origin[0], batch + extra, budget))
            except (RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
                stopped = "GitHub lookup failed"
                if extra:  # nothing was looked up
                    found = None
                    ws.warnings.append(f"Could not look up {origin[0]} repositories on GitHub, so only local "
                                       "checkouts are read and their visibility is unknown; check that the report "
                                       f"quotes no private content before posting it: {redact(exc)}")
                else:
                    ws.warnings.append(f"Stopped looking up mentioned names as {origin[0]} repositories after "
                                       f"{checked}: {redact(exc)}")
                break
            checked += len(batch)
            extra = []
        looked_up = set(mentioned[:checked]) if found is not None else set()
        # Names only governing documents mention are context; a name the change gives may be a repository
        # that governs it, so leaving it unchecked is a limitation.
        unchecked = [n for n in mentioned if n not in looked_up and any(candidates[n][0][:2])]
        if stopped and unchecked:
            shown = ", ".join(unchecked[:8]) + (f" and {len(unchecked) - 8} more" if len(unchecked) > 8 else "")
            ws.context_gaps.append(f"Names the change gives were not looked up as repositories ({stopped}): "
                                   f"{shown}; pass --context-source if one governs the change.")
        for name in mentioned:
            score = candidates.pop(name)[0]
            hit = found.get(name) if name in looked_up else None
            if hit and not any(c.lower() == name for c in candidates):
                candidates[hit["name"]] = (score, None)
                visibility[hit["name"]] = hit["visibility"]
        for name, github_name in github_names.items():
            if name in candidates and found is not None:
                visibility[name] = found.get(github_name.lower(), {}).get("visibility", "UNKNOWN")
        reviewed_visibility = (found or {}).get(repo_name(origin[1]).lower(), {}).get("visibility", "")
        if found is not None and not reviewed_visibility and candidates:
            ws.warnings.append(f"The visibility of {repo_name(origin[1])} could not be established, so sources "
                               "are read as for a non-public repository; check that the report quotes no private "
                               "content before posting it.")
    ranked = sorted(candidates, key=lambda n: tuple(-v for v in candidates[n][0]) + (n,))

    def named_by_change(name: str) -> bool:
        wanted_score, pr_score, _ = candidates[name][0]
        return bool(wanted_score or pr_score)

    def unread(names: list[str], why: str) -> None:
        """Repositories the change names are a limitation; ones only governing documents mention are context."""
        gaps, others = [n for n in names if named_by_change(n)], [n for n in names if not named_by_change(n)]
        if gaps:
            ws.context_gaps.append(f"Referenced repositories not read ({why}): {', '.join(gaps)}; pass "
                                   "--context-source if one governs the change.")
        if others:
            ws.warnings.append(f"Repositories mentioned in governing documents but not read ({why}): "
                               f"{', '.join(others)}.")

    if reviewed_visibility == "PUBLIC":
        # A report on a public repository must not draw on content its readers cannot see.
        hidden = [n for n in ranked if visibility.get(n) != "PUBLIC"]
        if hidden:
            unread(hidden, "not public, and the reviewed repository is public")
            ranked = [n for n in ranked if n not in hidden]
    for index, name in enumerate(ranked[:MAX_AUTO_SOURCES]):
        path = candidates[name][1]
        if budget.spent():
            unread(ranked[index:MAX_AUTO_SOURCES], "time budget spent; raise PR_REVIEW_CONTEXT_TIMEOUT")
            break
        try:
            if path is None:
                entry, note = snapshot_remote(ws, name, sibling_url(origin[1], name), budget)
            else:
                entry, note = snapshot_local(ws, name, path.resolve(), budget)
        except (RuntimeError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            remove_tree(ws.dir / "sources" / name)
            # The error may name local paths; the report says what is missing, final.json keeps the detail.
            ws.context_errors.append({"repository": name, "step": "snapshot", "error": redact(exc)[:500]})
            unread([name], "snapshot failed; see context_errors in final.json")
            continue
        entry["auto"] = True
        level = visibility.get(name, "")
        if level:
            entry["visibility"] = level.lower()
        if VISIBILITY_RANK.get(level, -1) > VISIBILITY_RANK.get(reviewed_visibility, 0):
            # The report may quote it, and posting it would show that content to the reviewed repository's readers.
            note += f"; {level.lower()} repository, check quotes before posting"
        # The report may be posted: name, ref and commit only. The local path stays in meta/sources.json.
        ws.warnings.append(f"Context: {name} at {entry['ref']} ({entry['sha'][:10]}, {note}); "
                           "pass --context-source to pin another revision.")
    if len(ranked) > MAX_AUTO_SOURCES:
        unread(ranked[MAX_AUTO_SOURCES:], f"limit {MAX_AUTO_SOURCES}")


def add_context_sources(ws: Workspace, values: list[str], auto_text: tuple[str, str] | None = None,
                        remote: str = 'origin') -> None:
    """Explicit external repositories are snapshotted, never treated as instructions."""
    for value in values:
        name, sep, target = value.partition("=")
        path, at, ref = target.rpartition("@")
        if not sep or not SOURCE_NAME.fullmatch(name) or not at or name in {'base', 'head', 'before'}:
            raise SystemExit("Use --context-source NAME=/absolute/repository@REF")
        source = Path(path).expanduser()
        if not source.is_absolute() or not source.is_dir():
            raise SystemExit(f"Context repository does not exist: {source}")
        snapshot_source(ws, name, source.resolve(), ref)
    configs = openspec_configs(ws.dir / 'base', inventory(ws.dir / 'base'))
    if auto_text is not None:
        wanted = {c['store'] for c in configs if c['store_applies']} | {r for c in configs for r in c['references']}
        auto_context_sources(ws, auto_text, wanted, remote)
    # Store routing is recognized from committed project configuration, not the CLI's
    # machine-wide defaultStore. Supply matching snapshots explicitly for reproducibility.
    supplied = {s['name'] for s in ws.context_sources}
    for config in configs:
        if config['store_applies'] and config['store'] not in supplied:
            # A store-only project plans in the store: its specs are the governing root.
            ws.incomplete.append(f"OpenSpec store {config['store']} unavailable; "
                                 f"supply --context-source {config['store']}=PATH@REF")
        missing = [r for r in config['references'] if r not in supplied]
        if missing:
            # References are upstream context, not the project's root: disclose, do not block.
            ws.warnings.append(f"{config['config']} references OpenSpec store(s) {', '.join(missing)}, which were not "
                               f"supplied; supply --context-source NAME=PATH@REF if the change relies on their specs.")
    write(ws.dir / 'meta' / 'sources.json', json.dumps(ws.context_sources, indent=2) + '\n')


def refresh_head(ws: Workspace) -> None:
    if not ws.pr:
        return
    def view() -> str:
        for wait in (5, 15):  # a hiccup here must not cost a finished review
            try:
                return run(["gh", "pr", "view", str(ws.pr['number']), "--json", "headRefOid"], cwd=ws.repo)
            except RuntimeError as exc:
                if not is_temporary(str(exc)) or not pause(wait):
                    raise
        return run(["gh", "pr", "view", str(ws.pr['number']), "--json", "headRefOid"], cwd=ws.repo)

    try:
        current = json.loads(view())
        ws.freshness = "current" if current['headRefOid'] == ws.head_sha else "changed"
        if ws.freshness == "changed":
            ws.incomplete.append("PR head changed during review; review the new head before posting.")
    except (RuntimeError, KeyError, json.JSONDecodeError):
        ws.freshness = "unavailable"
        ws.incomplete.append("Could not recheck the current PR head.")


def parse_target(target: str | None) -> int | None:
    if not target:
        return None
    m = re.search(r"/pull/(\d+)", target) or re.fullmatch(r"#?(\d+)", target)
    if not m:
        raise SystemExit(f"'{target}' is not a pull request number or URL. To review a local branch, use --head {target}.")
    return int(m.group(1))


def same_pr_url(target: str, url: str) -> bool:
    """A PR number always matches; a URL must name this PR, though it may point at a tab such as /files."""
    given = re.match(r'https?://[^/]+/[^/]+/[^/]+/pull/\d+', target)
    return not given or given.group(0).lower() == url.rstrip('/').lower()


def detect_base(repo: Path, remote: str) -> str:
    sym = run_text(["git", "symbolic-ref", "--quiet", f"refs/remotes/{remote}/HEAD"], cwd=repo)
    if sym.returncode == 0:
        return (sym.stdout or "").strip().replace("refs/remotes/", "", 1)
    for ref in (f"{remote}/main", f"{remote}/master", "main", "master"):
        if ref_exists(repo, ref):
            return ref
    raise SystemExit("Could not detect the base branch. Pass --base <branch>.")


def resolve_pr(ws: Workspace, args: argparse.Namespace, number: int) -> str:
    if not shutil.which("gh"):
        raise SystemExit("Pull request mode needs the GitHub CLI (gh). Without it, check out the branch and run without a PR number.")
    ws.pr = json.loads(run(["gh", "pr", "view", str(number), "--json",
                            "number,title,body,baseRefName,headRefOid,url,isDraft,author,state,mergeCommit"], cwd=ws.repo))
    if not same_pr_url(args.target, ws.pr['url']):
        raise SystemExit('PR URL does not match the repository selected by this checkout.')
    base = args.base or ws.pr["baseRefName"]
    log(f"Fetching {args.remote}/{base} and PR #{number}")
    git(ws.repo, "fetch", "--quiet", "--no-tags", args.remote, f"+refs/heads/{base}:refs/remotes/{args.remote}/{base}")
    git(ws.repo, "fetch", "--quiet", "--no-tags", args.remote, f"pull/{number}/head")
    ws.head_sha = git(ws.repo, "rev-parse", "FETCH_HEAD").strip()
    ws.base_ref = f"{args.remote}/{base}"
    merge_sha = (ws.pr.get("mergeCommit") or {}).get("oid")
    if ws.pr.get("state") == "MERGED" and merge_sha and not args.base:
        # The current base tip already contains this PR and later fixes; governing context and
        # defect attribution must come from the base as it was when the PR merged.
        if not ref_exists(ws.repo, merge_sha):
            git(ws.repo, "fetch", "--quiet", "--no-tags", args.remote, merge_sha)
        ws.base_ref = f"{merge_sha}^1"
        ws.warnings.append(f"Merged PR: reviewed against {args.remote}/{base} as it was at the merge "
                           f"(first parent of {merge_sha[:10]}), not its current tip. Pass --base to override.")
    ws.label = f"pr{number}"
    if ws.head_sha != ws.pr["headRefOid"]:
        raise SystemExit("PR head moved while fetching. Retry to capture a consistent snapshot.")
    if ws.pr.get("isDraft"):
        ws.warnings.append("The pull request is a draft.")
    author = (ws.pr.get("author") or {}).get("login", "unknown")
    return f"# {ws.pr['title']}\n\nURL: {ws.pr['url']}\nAuthor: {author}\n\n{ws.pr.get('body') or '(no description)'}\n"


def resolve_local(ws: Workspace, args: argparse.Namespace) -> str:
    head_ref = args.head or "HEAD"
    if not ref_exists(ws.repo, head_ref):
        raise SystemExit(f"Head '{head_ref}' not found.")
    ws.head_sha = git(ws.repo, "rev-parse", head_ref).strip()
    ws.base_ref = args.base or detect_base(ws.repo, args.remote)
    if not ref_exists(ws.repo, ws.base_ref) and ref_exists(ws.repo, f"{args.remote}/{ws.base_ref}"):
        ws.base_ref = f"{args.remote}/{ws.base_ref}"
    if not ref_exists(ws.repo, ws.base_ref):
        raise SystemExit(f"Base '{ws.base_ref}' not found.")
    dirty = args.head is None and bool(git(ws.repo, "status", "--porcelain").strip())
    ws.snapshot = dirty and not args.committed_only
    if dirty and args.committed_only:
        ws.warnings.append("The working tree has uncommitted changes; they were not reviewed (--committed-only).")
    ws.label = args.head or git(ws.repo, "rev-parse", "--abbrev-ref", "HEAD").strip()
    if args.description:
        return Path(args.description).read_text(encoding="utf-8")
    return f"# Local changes on {ws.label}\n\nNo pull request description. Treat commit messages as the author's claims.\n"


def snapshot_uncommitted(ws: Workspace) -> None:
    """Copy staged, unstaged and untracked changes into head/ and commit them there.

    The commit exists only in the review's detached worktree, on no branch. The
    user's working tree, index and branches are not touched.
    """
    head = ws.dir / "head"
    patch = subprocess.run(["git", "diff", "--binary", "HEAD"], cwd=ws.repo, capture_output=True).stdout
    if patch.strip():
        applied = subprocess.run(["git", "apply", "--index", "--binary", "--whitespace=nowarn"], cwd=head, input=patch, capture_output=True)
        if applied.returncode != 0:
            raise SystemExit("Could not copy uncommitted changes into the review worktree:\n"
                             + applied.stderr.decode(errors="replace") + "\nUse --committed-only to review commits only.")
    untracked = subprocess.run(["git", "ls-files", "--others", "--exclude-standard", "-z"],
                               cwd=ws.repo, capture_output=True).stdout.decode().split("\0")
    links, copied = [], []
    for rel in filter(None, untracked):
        src, dst = ws.repo / rel, head / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_symlink():
            dst.write_bytes(os.fsencode(os.readlink(src)))
            links.append(rel)
        elif src.is_file():
            shutil.copy2(src, dst)
            copied.append(rel)
    if copied:
        # By name, also when head/ would ignore them: the user's repository has decided that they are not ignored.
        added = subprocess.run(["git", "--literal-pathspecs", "add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"],
                               cwd=head, input="\0".join(copied).encode(), capture_output=True)
        if added.returncode != 0:
            raise SystemExit("Could not add untracked files to the review snapshot:\n" + added.stderr.decode(errors="replace"))
    # head/ holds links as text; record the untracked ones as links ("apply --index" did so for the others).
    for rel in links:
        blob = git(head, "hash-object", "-w", "--no-filters", "--", rel).strip()
        git(head, "update-index", "--add", "--cacheinfo", f"120000,{blob},{rel}")
    if not git(head, "status", "--porcelain").strip():
        ws.snapshot = False
        return
    git(head, "-c", "core.hooksPath=/dev/null", "-c", "user.name=pr-review", "-c", "user.email=pr-review@localhost", "-c", "commit.gpgsign=false",
        "commit", "--quiet", "--no-verify", "-m", "pr-review snapshot of uncommitted changes")
    original, ws.head_sha = ws.head_sha, git(head, "rev-parse", "HEAD").strip()
    ws.warnings.append(f"Includes uncommitted changes (staged, unstaged and untracked) on top of {original[:10]}, "
                       f"reviewed as snapshot {ws.head_sha[:10]}. Your working tree was not modified.")


def changed_entries(name_status: str) -> list[list[str]]:
    """The paths of each entry in `git diff --name-status -z`, unquoted: [path], or [old, new] for a rename or copy."""
    fields = iter(name_status.split("\0"))
    return [[next(fields) for _ in range(2 if status[0] in "RC" else 1)] for status in fields if status]


def checks_for(paths: list[str]) -> list[str]:
    return sorted({kind for path in paths if not historical(path) for kind in classify(path)})


def plan_review(ws: Workspace, files: dict[str, tuple[list[str], str]], max_parts: int) -> None:
    """Divide a large change between several code reviewers. `files` maps each listed path to (its paths, its diff)."""
    parts, oversized = plan_parts([(name, len(diff)) for name, (_, diff) in files.items()], max_parts)
    ws.parts = [{"files": names, "checks": checks_for([p for name in names for p in files[name][0]])} for names in parts]
    size = f"{len(files)} files, {sum(diff.count(chr(10)) for _, diff in files.values()):,} lines of diff"
    if len(parts) > 1:
        for number, names in enumerate(parts, 1):
            folder = ws.dir / "meta" / "parts" / f"p{number}"
            write(folder / "files.txt", "".join(name + "\n" for name in names))
            write(folder / "diff.patch", "".join(files[name][1] for name in names))
        ws.part_note = (f"Large change ({size}): the code review was divided into {len(parts)} parts. "
                        "Problems that span parts are easier to miss; smaller pull requests get a better review.")
    if oversized:
        ws.part_gap = (f"The change is larger than one reviewer can read closely ({size} in {len(parts)} "
                       f"part{'s' if len(parts) > 1 else ''}), so problems are easier to miss. Split the pull "
                       "request, or raise --max-parts if it is at its limit.")


def one_line(path: str) -> str:
    """The path as reviewers see it: itself, or a JSON string when a line break or control character would split it.

    A path that starts with a quote is written as JSON too, so that no two paths look the same.
    """
    return path if path.isprintable() and not path.startswith('"') else json.dumps(path)


def changed_paths(name_status: str) -> list[str]:
    """Every path a change touches, including the old path of a rename."""
    return list(dict.fromkeys(path for entry in changed_entries(name_status) for path in entry))


def prepare(ws: Workspace, args: argparse.Namespace) -> None:
    """Capture immutable review copies without adding worktrees to the source repo."""
    ws.repo = Path(git(Path.cwd(), "rev-parse", "--show-toplevel").strip())
    number = parse_target(args.target)
    description = resolve_pr(ws, args, number) if number is not None else resolve_local(ws, args)

    ws.base_sha = git(ws.repo, "rev-parse", ws.base_ref).strip()
    ws.merge_base = git(ws.repo, "merge-base", ws.base_sha, ws.head_sha).strip()
    if ws.merge_base == ws.head_sha and not ws.snapshot and not args.prepare_only:
        raise SystemExit(f"Nothing to review: no commits or uncommitted changes that are not in {ws.base_ref}.")

    root = Path(args.workdir or os.environ.get("PR_REVIEW_WORKDIR") or Path(tempfile.gettempdir()) / "pr-review")
    safe_label = re.sub(r"[^A-Za-z0-9._-]", "-", ws.label) + ("-wip" if ws.snapshot else "")
    root.mkdir(parents=True, exist_ok=True)
    ws.dir = Path(tempfile.mkdtemp(prefix=f"{ws.repo.name}-{safe_label}-", dir=root)).resolve()
    # Announced before the slow part, so that the caller can follow status.txt from the start.
    write(ws.dir / "status.txt", f"{dt.datetime.now():%H:%M:%S} preparing snapshots and context\n")
    print(f"WORKDIR {ws.dir}", flush=True)
    meta = ws.dir / "meta"
    meta.mkdir(parents=True)
    ws.skill_version = skill_digest()
    shutil.copytree(PROMPTS, ws.dir / 'templates')
    clis.install_git_ro(ws.dir / 'runner')

    for name, ref in (("base", ws.base_sha), ("head", ws.head_sha), ("before", ws.merge_base)):
        ws.copies.append(ws.dir / name)
        copy_revision(ws.repo, ws.dir / name, ref)
    if ws.snapshot:
        snapshot_uncommitted(ws)

    span = (ws.merge_base, ws.head_sha)
    review_repo = ws.dir / 'head'
    # Git quotes and escapes non-ASCII paths by default ("s\\303\\270g.md"), which names no real file.
    readable = ("-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--submodule=short")
    files = git(review_repo, *readable, "--name-status", *span)
    commits = git(review_repo, "log", "--no-color", "--format=%h %s%n%n%b%n---", f"{ws.merge_base}..{ws.head_sha}")
    write(meta / "description.md", description)
    write(meta / "commits.txt", commits)
    write(meta / "files.txt", files)
    write(meta / "diffstat.txt", git(review_repo, *readable, "--stat", *span))
    name_status = git(review_repo, "diff", "--name-status", "-z", *span)
    changed = changed_paths(name_status)

    def raw_diff(*paths: str) -> bytes:
        limit = ["--", *(f":(literal){p}" for p in paths)] if paths else []
        return subprocess.run(["git", *readable, *span, *limit], cwd=review_repo, capture_output=True, check=True).stdout

    entries = changed_entries(name_status)
    diffs = file_diffs(raw_diff(), entries, lambda entry: raw_diff(*entry))
    patch = "".join(diffs)
    declared, lockfiles = (set(), set()) if args.include_generated else generated_paths(ws.dir / 'base', changed)
    generated = declared | lockfiles
    # A rename is left out only when both its paths are generated. A change of generated files alone is reviewed.
    kept = [n for n, entry in enumerate(entries) if not generated.issuperset(entry)] or list(range(len(entries)))
    left_out = [n for n in range(len(entries)) if n not in set(kept)]
    ws.changed_files = [one_line(entries[n][-1]) for n in kept]  # a renamed file counts once
    write(meta / "changed-files.txt", "".join(path + "\n" for path in ws.changed_files))
    write(meta / "diff.patch", "".join(diffs[n] for n in kept))
    if left_out:
        ws.generated_files = [one_line(entries[n][-1]) for n in left_out]
        write(meta / "generated-files.txt", "".join(path + "\n" for path in ws.generated_files))
        write(meta / "diff-generated.patch", "".join(diffs[n] for n in left_out))
        locked = [one_line(entries[n][-1]) for n in left_out if not declared.issuperset(entries[n])]
        others = [path for path in ws.generated_files if path not in set(locked)]
        if locked:
            # They decide which dependencies get installed, so an approval must not look as if it covered them.
            ws.context_gaps.append(f"Lockfiles not reviewed ({len(locked)}): {some(locked)}. Check that the dependency "
                                   "changes are expected, or pass --include-generated.")
        if others:
            ws.warnings.append(f"Generated files not reviewed ({len(others)}): {some(others)}. "
                               "Pass --include-generated to review them.")
    plan_review(ws, {one_line(entries[n][-1]): (entries[n], diffs[n]) for n in kept}, args.max_parts)
    # Changed identifier lines help find documentation the PR makes stale.
    identifiers = '\n'.join(line[1:] for line in patch.splitlines() if line.startswith(('+', '-')) and not line.startswith(('+++', '---')))
    ws.context = prepare_context(ws.dir / 'base', review_repo, changed, description + '\n' + commits + '\n' + identifiers, meta)
    ws.context['checks'] = sorted({check for part in ws.parts for check in part['checks']})
    auto_text = None
    if not args.no_auto_context:
        # Prose selects referenced repositories: the description, commits, governing documents and changed
        # documents. Code diffs are left out; their hyphenated identifiers (docker-compose) are not references.
        docs = [item['path'] for item in ws.context.get('priority', [])]
        # The PR's own text ranks first: its description, commits and changed documents.
        pr_text = '\n'.join([description, commits,
                             *(text_file(review_repo, d) for d in ws.context.get('head_documents', []))])
        doc_text = '\n'.join([*(link['url'] for link in ws.context.get('external_links', [])),
                              *(text_file(ws.dir / 'base', d) for d in docs)])
        auto_text = (pr_text, doc_text)
    add_context_sources(ws, args.context_source, auto_text, args.remote)
    ws.base_tree = git(ws.dir / 'base', 'rev-parse', 'HEAD^{tree}').strip()
    ws.head_tree = git(ws.dir / 'head', 'rev-parse', 'HEAD^{tree}').strip()
    write(meta / 'preparation.json', json.dumps({'base_sha': ws.base_sha, 'head': ws.head_sha,
          'merge_base': ws.merge_base, 'skill_digest': ws.skill_version,
          'changed_files': len(ws.changed_files), 'generated_files': ws.generated_files, 'parts': ws.parts,
          'missing_context': ws.incomplete, 'limitations': ws.context_gaps, 'warnings': ws.warnings,
          'context_errors': ws.context_errors}, indent=2) + '\n')

    if ws.pr:
        checks = run_text(["gh", "pr", "checks", str(ws.pr["number"])], cwd=ws.repo)
        write(meta / "checks.txt", checks.stdout or checks.stderr or "No checks reported.\n")
    else:
        write(meta / "checks.txt", "Local review: no CI results available.\n")

    touched = [p for p in changed if INSTRUCTION_FILES.search(p)]
    if touched:
        ws.warnings.append(f"The change modifies agent instruction files ({', '.join(touched)}). They were reviewed as "
                           "content; governing versions come from base/. Some CLIs may still load instruction files under head/.")

    shutil.copy(PROTOCOL, ws.dir / "protocol.md")
    for name in ('artifact-checks.md', 'maintainability.md'):
        write(ws.dir / 'reference' / name, (SKILL_DIR / 'reference' / name).read_text(encoding='utf-8'))
    write(ws.dir / "context.md", "\n".join([
        "# What is being reviewed", "",
        f"- {ws.title} in repository `{ws.repo.name}`",
        f"- Base: `{ws.base_ref}` at `{ws.base_sha}` in `base/`",
        f"- Head: `{ws.head_sha}` in `head/`" + (" (snapshot including uncommitted changes)" if ws.snapshot else ""),
        f"- Merge base: `{ws.merge_base}`", "",
        "`before/` is the merge-base snapshot for attributing introduced regressions; base/ is current target policy.",
        "Read meta/context-start.md, meta/artifacts.json, and meta/sources.json before selecting relevant source files.",
        "The workspace layout and the rules are in `protocol.md`.", ""]))


# --------------------------------------------------------------------------- running agents

class Runner:
    def __init__(self, ws: Workspace, timeout: int, retries: int = 2) -> None:
        self.ws = ws
        self.timeout = timeout
        self.retries = retries
        self.lock = threading.Lock()
        self.retried: dict[str, int] = {}  # stage -> new attempts after temporary failures
        self.events: list[str] = []
        self.stages: dict[str, str] = {}

    def status(self, line: str) -> None:
        self.events.append(line)
        # One at a time: on Windows, stages that append at the same moment overwrite each other's lines.
        with self.lock, (self.ws.dir / "status.txt").open("a", encoding="utf-8") as fh:
            fh.write(f"{dt.datetime.now():%H:%M:%S} {line}\n")
        log(line)

    def fragment(self, name: str) -> str:
        return (self.ws.dir / 'templates' / name).read_text(encoding="utf-8")

    def work_header(self, agent: str, read_rules: bool = True) -> str:
        # Forward slashes: Bash drops the backslashes of a Windows path. Permission rules match this same text.
        header = (f"Work directory: `{self.ws.dir.as_posix()}`. Relative paths are relative to it.\n"
                  f"Run git only as `{clis.git_command(agent, self.ws.dir)} <git arguments>`. "
                  "Instructions write this command as `git-ro`.\n")
        if read_rules:
            header += ("Before anything else, read `protocol.md` (the rules for this review) and `context.md` "
                       "(what is being reviewed) in the work directory.\n")
        return header + "\n"

    def prompt(self, agent: str, template: str, stage: str, input_path: Path | None = None, part: int = 0) -> Path:
        """Write a stage's prompt. `part` is the 1-based part of a divided code review, or 0 for the whole change."""
        body = self.fragment(template).replace("{{INPUT}}", input_path.as_posix() if input_path else "(none)")
        if '{{OUTPUT_CONTRACT}}' in body:
            # Reviewers get the exact finding format and the activated check IDs in the prompt itself.
            checks = ', '.join(f'`{c}`' for c in (
                self.ws.parts[part - 1]['checks'] if part else self.ws.context.get('checks', []))) or '(none activated)'
            listed = f"meta/parts/p{part}/files.txt" if part else "meta/changed-files.txt"
            diff = f"meta/parts/p{part}/diff.patch" if part else "meta/diff.patch"
            skill = clis.load(agent).get("code_review", {})
            for name, value in (('SKILL', skill.get('skill', '')), ('ARGUMENTS', skill.get('arguments', '')),
                                ('ROOT', self.ws.dir.as_posix()), ('GIT', clis.git_command(agent, self.ws.dir)),
                                ('DIFF', diff)):
                body = body.replace('{{' + name + '}}', value)
            body = body.replace('{{OUTPUT_CONTRACT}}', self.fragment('reviewer-output.md').replace('{{CHECKS}}', checks))
            body = body.replace('{{FILES}}', listed)
            if part:
                intro = self.fragment('part.md').replace('{{PART}}', str(part)).replace('{{TOTAL}}', str(len(self.ws.parts)))
                body = intro.replace('{{FILES}}', listed).replace('{{DIFF}}', diff) + body
        # One finding format, shared by the reviewer contract and the normalize stage.
        body = body.replace('{{FINDING_FORMAT}}', self.fragment('finding-format.md').rstrip('\n'))
        return write(self.ws.dir / "prompts" / f"{stage}.md", self.work_header(agent) + body)

    def run_agent(self, stage: str, mode: str, agent: str, cwd: Path, arg: str, out: Path) -> int | None:
        """Run an agent, again after a temporary failure; return its exit code, or None on timeout.

        Failures are recorded as events. A stage that used its whole --timeout is not repeated: it would
        cost the same time and tokens again.
        """
        for attempt in range(self.retries + 1):
            for old in (out, out.with_name(out.name + ".log")):
                old.unlink(missing_ok=True)  # a failure must not be explained by an earlier attempt
            code, reason, temporary = self.attempt(stage, mode, agent, cwd, arg, out)
            if code == 0:
                return code
            if not temporary or attempt == self.retries:
                break
            delay = RETRY_DELAYS[min(attempt, len(RETRY_DELAYS) - 1)]
            delay = round(delay * random.uniform(1, 1.25))  # parallel stages should not all return at once
            self.status(f"{stage}: temporary failure ({reason}); retry {attempt + 1} of {self.retries} in {delay}s")
            if not pause(delay):
                break
            self.retried[stage] = attempt + 1
        tries = self.retried.get(stage, 0) + 1
        self.status(f"{stage}: FAILED ({reason})" + (f" after {tries} attempts" if tries > 1 else ""))
        return code

    def attempt(self, stage: str, mode: str, agent: str, cwd: Path, arg: str, out: Path) -> tuple[int | None, str, bool]:
        """One run of an agent: its exit code (None without one), why it failed, and whether that looks temporary."""
        try:
            code, stderr = clis.call(agent, mode, self.ws.dir, arg, out, self.timeout, stage, cwd)
        except subprocess.TimeoutExpired:
            return None, f"timeout after {self.timeout}s", False
        except (OSError, clis.AgentError) as error:
            return None, str(error), False
        if code == 0:
            return code, "", False
        texts = [stderr] + [p.read_text(encoding="utf-8", errors="replace")
                            for p in (out, out.with_name(out.name + ".log")) if p.is_file()]
        return (code, f"exit {code}: {failure_reason(stderr, out)}",
                is_temporary("\n".join(final_error(text) for text in texts)))

    def call(self, agent: str, stage: str, prompt_path: Path, key: str, mode: str = "prompt") -> dict | None:
        """Run one stage in a fresh process and return its JSON answer, or None."""
        out = self.ws.dir / "out" / f"{stage}.txt"
        out.parent.mkdir(exist_ok=True)
        self.status(f"{stage}: running ({agent})")
        if self.run_agent(stage, mode, agent, self.ws.dir, str(prompt_path), out) != 0:
            self.stages[stage] = "failed"
            return None
        text = out.read_text(encoding="utf-8", errors="replace")
        data = extract_json(text, key)
        errors = validation_errors(data, key, stage)
        if errors and data is not None:
            data, errors = self.repair(agent, stage, key, errors)
        if errors:
            self.stages[stage] = "failed"
            hint = '' if data is not None else first_error_line(text)
            self.status(f"{stage}: FAILED ({validate_result(data, key, stage)}{'; ' + hint if hint else ''}; see out/{stage}.txt)")
            return None
        if key == "findings":
            for f in data[key]:
                for field in PIPELINE_FIELDS:
                    f.pop(field, None)
        self.stages[stage] = "complete"
        write(self.ws.dir / "parsed" / f"{stage}.json", json.dumps(data, indent=2))
        self.status(f"{stage}: done")
        return data

    def repair(self, agent: str, stage: str, key: str, errors: list[str]) -> tuple[dict | None, list[str]]:
        """One format-only repair by the same agent. Only offered when the answer has the stage's
        JSON block: rebuilding a missing answer from prose or error output could invent a review."""
        self.status(f"{stage}: answer rejected ({len(errors)} format problem(s)); asking {agent} to repair the format")
        problems = '\n'.join(f'- {e}' for e in errors[:40])
        prompt = write(self.ws.dir / "prompts" / f"{stage}.repair.md", self.work_header(agent, read_rules=False)
                       + self.fragment('repair.md').replace('{{STAGE}}', stage).replace('{{PROBLEMS}}', problems))
        fixed = self.ws.dir / "out" / f"{stage}.repair.txt"
        if self.run_agent(f"{stage}-repair", "prompt", agent, self.ws.dir, str(prompt), fixed) != 0:
            return None, errors
        data = extract_json(fixed.read_text(encoding="utf-8", errors="replace"), key)
        remaining = validation_errors(data, key, stage)
        if not remaining:
            self.ws.warnings.append(f"{stage}: {agent}'s answer broke the output format ({len(errors)} problem(s)); "
                                    f"it was repaired in a format-only pass (out/{stage}.repair.txt).")
        return data, remaining

    def fan_out(self, template: str, key: str, jobs: list[tuple[str, str, list[dict]]]) -> dict[str, dict | None]:
        """Run one fresh process per job, in parallel. A job is (agent, stage, input items)."""
        def one(job):
            agent, stage, items = job
            path = write(self.ws.dir / "inputs" / f"{stage}.json", json.dumps({"findings": items}, indent=2))
            return stage, self.call(agent, stage, self.prompt(agent, template, stage, path), key)
        if not jobs:
            return {}
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(jobs)) as pool:
            return dict(pool.map(one, jobs))


# --------------------------------------------------------------------------- stages

def code_stage(runner: Runner, agent: str, choice: str) -> dict | None:
    """The code review: by the agent's own reviewer where it has one, else with the pipeline's prompt.

    choice: "auto" uses the agent's own reviewer when its configuration makes that the default, "builtin" whenever it
    has one, and "own" never.
    """
    ws = runner.ws
    native = clis.load(agent).get("code_review") or {}
    if choice == "builtin" and not native:
        ws.warnings.append(f"{agent} has no code reviewer of its own; used the pipeline's.")
    # Replaced permission arguments may leave out what the agent's own reviewer needs.
    if choice == "own" or choice == "auto" and (not native.get("default") or clis.variable(agent, "ARGS")):
        native = {}
    if "run" in native:
        data = review_command(runner, agent, native["label"])
        if data is not None:
            ws.code_mode, ws.files_unstated = native["label"], True
            return data
        ws.warnings.append(f"No result from {native['label']}; used the pipeline's own code reviewer.")
        runner.stages.pop("code", None)  # the review below replaces the failed conversion, whatever its stages are called
        native = {}
    own = "pipeline code-reviewer prompt"
    ws.code_mode = native.get("label", own)
    if ws.part_note:
        ws.warnings.append(ws.part_note)
    if ws.part_gap:
        ws.context_gaps.append(ws.part_gap)

    def review_part(number: int) -> dict | None:
        stage = f"code-p{number}" if number else "code"
        if native:
            data = runner.call(agent, stage, runner.prompt(agent, "skill-review.md", stage, part=number), "findings", "skill")
            if data is not None:
                return data
            for folder in ("prompts", "out"):  # keep the failed attempt; the review below uses the same names
                for path in list((ws.dir / folder).glob(f"{stage}.*")):
                    path.replace(path.with_name("skill-" + path.name))
            ws.code_mode = f"{native['label']}, and the {own} where that failed"
            ws.warnings.append(f"No result from {native['label']} ({stage}); used the pipeline's own code reviewer.")
        return runner.call(agent, stage, runner.prompt(agent, "code-reviewer.md", stage, part=number), "findings")

    if len(ws.parts) < 2:
        return review_part(0)
    with concurrent.futures.ThreadPoolExecutor(max_workers=PARALLEL_PARTS) as pool:
        return merge_parts(ws, list(pool.map(review_part, range(1, len(ws.parts) + 1))))


def merge_parts(ws: Workspace, answers: list[dict | None]) -> dict | None:
    """One code review from the parts' answers. A failed part leaves its files unaccounted for, so it cannot be missed."""
    done = [(number, data) for number, data in enumerate(answers, 1) if data is not None]
    if not done:
        return None
    merged = {key: [] for key in ('findings', 'coverage', 'sources', 'files_read', 'files_not_read', 'missing_context',
                                  'not_checked')}
    merged['summary'] = '\n'.join(f"Part {number}: {data['summary']}" for number, data in done)
    for number, data in done:
        part = ws.parts[number - 1]
        covered = {entry['check'] for entry in data['coverage']}
        ws.incomplete += [f"code part {number}: No coverage result for {check}"
                          for check in part['checks'] + ['cross-artifact'] if check not in covered]
        merged['findings'] += [{**f, 'id': f"P{number}-{f['id']}", 'part': number} for f in data['findings']]
        merged['coverage'] += [{**entry, 'reason': f"part {number}: {entry['reason']}"} for entry in data['coverage']]
        # Only its own files: a reviewer cannot vouch for a file that belongs to another part.
        seen = file_coverage(part['files'], data)
        merged['files_read'] += seen['read']
        merged['files_not_read'] += seen['not_read']
        for key in ('sources', 'missing_context', 'not_checked'):
            merged[key] += [item for item in data[key] if item not in merged[key]]
    return merged


def review_command(runner: Runner, agent: str, label: str) -> dict | None:
    """The agent's own review command, whose free text a second call converts into findings."""
    ws = runner.ws
    raw = ws.dir / "meta" / "builtin-review.txt"
    runner.status(f"code: running {label}")
    if runner.run_agent("code (built-in)", "review", agent, ws.dir / "head", ws.base_sha, raw) != 0:
        return None
    return runner.call(agent, "code", runner.prompt(agent, "normalize.md", "code", raw), "findings")


UNSPECIFIC_PATH = re.compile(r"[*{}]|\.\.\.|, |; ")


def validation_errors(data: dict | None, key: str, stage: str) -> list[str]:
    """Every way an answer breaks its stage's contract, with the offending ID, for the repair prompt."""
    if not isinstance(data, dict) or not isinstance(data.get(key), list):
        return [f"expected JSON object with '{key}' array"]
    if any(not isinstance(item, dict) for item in data[key]):
        return [f"'{key}' entries must be objects"]
    errors = []
    ids = [item.get('id') for item in data[key]]
    if any(not isinstance(fid, str) or not fid for fid in ids) or len(set(ids)) != len(ids):
        errors.append(f"'{key}' IDs must be nonempty unique strings")
    if key == 'findings':
        if not isinstance(data.get('summary'), str) or not isinstance(data.get('not_checked'), list):
            errors.append('summary (string) and not_checked (array) are required')
        for f in data[key]:
            label = f"finding {f.get('id') or '?'}"
            missing = [k for k in ('id', 'claim', 'evidence') if not (isinstance(f.get(k), str) and f[k].strip())]
            if missing:
                errors.append(f"{label}: {', '.join(missing)} must be non-empty strings")
            for field, allowed in (('type', TYPES), ('impact', IMPACTS), ('origin', ORIGINS)):
                if f.get(field) not in allowed:
                    errors.append(f"{label}: {field} {str(f.get(field))[:40]!r} is not one of {', '.join(sorted(allowed))}")
            if f.get('needs_decision') is True or f.get('type') in DECISION_TYPES:
                errors += [f"{label}: {e}" for e in decision_errors(f.get('decision'))]
        if stage == 'intent' or re.fullmatch(r'code(-p\d+)?', stage):
            errors += [f'{k} array is required' for k in ('coverage', 'sources', 'missing_context', 'files_read', 'files_not_read')
                       if not isinstance(data.get(k), list)]
        errors += [f'{k} must be an array' for k in ('coverage', 'sources', 'missing_context')
                   if k in data and not isinstance(data[k], list)]
        for entry in data.get('coverage', []) if isinstance(data.get('coverage'), list) else []:
            if not isinstance(entry, dict) or not all(isinstance(entry.get(field), str) and entry[field].strip()
                                                     for field in ('check', 'reason')) or entry.get('status') not in (
                    'pass', 'finding', 'not-applicable', 'not-checked'):
                errors.append(f"invalid coverage entry {json.dumps(entry, default=str)[:120]}")
        for entry in data.get('sources', []) if isinstance(data.get('sources'), list) else []:
            if not isinstance(entry, dict) or not all(isinstance(entry.get(k), str) and entry[k] for k in ('path', 'revision', 'role', 'reason')):
                errors.append(f"invalid source entry {json.dumps(entry, default=str)[:120]}")
            elif UNSPECIFIC_PATH.search(entry['path']):
                errors.append(f"source path {entry['path'][:80]!r} must be one exact file path (one entry per file)")
        for entry in data.get('files_not_read', []) if isinstance(data.get('files_not_read'), list) else []:
            if not isinstance(entry, dict) or not all(isinstance(entry.get(k), str) and entry[k].strip() for k in ('path', 'reason')):
                errors.append(f"files_not_read entry {json.dumps(entry, default=str)[:120]} needs path and reason")
        for k in ('not_checked', 'missing_context', 'files_read'):
            if isinstance(data.get(k), list) and any(not isinstance(v, str) for v in data[k]):
                errors.append(f'{k} entries must be strings')
    if key == 'verdicts':
        for v in data[key]:
            if v.get('verdict') not in VERDICTS or not v.get('id') or not v.get('reason'):
                errors.append(f"verdict {v.get('id') or '?'}: needs id, reason and verdict in {', '.join(sorted(VERDICTS))}")
            if v.get('how_verified') == 'ran-test':
                errors.append(f"verdict {v.get('id') or '?'}: static review cannot claim to have executed tests")
    if key == 'groups':
        grouped = [fid for g in data[key] for fid in (g.get('findings') if isinstance(g.get('findings'), list) else [])]
        for g in data[key]:
            ids = g.get('findings')
            if not (isinstance(ids, list) and len(ids) > 1 and all(isinstance(fid, str) for fid in ids)
                    and isinstance(g.get('reason'), str) and g['reason'].strip()):
                errors.append(f"group {g.get('id') or '?'}: needs a reason and findings, an array of two or more finding IDs")
        errors += [f"finding {fid} is listed more than once" for fid in dict.fromkeys(map(str, grouped))
                   if list(map(str, grouped)).count(fid) > 1]
    if key == 'responses':
        errors += [f"response {v.get('id') or '?'}: action must be add-evidence or withdraw"
                   for v in data[key] if v.get('action') not in ('add-evidence', 'withdraw')]
    return errors


def decision_errors(decision) -> list[str]:
    """A decision finding must say what to decide: one plain question, its realistic answers and a recommendation."""
    if not isinstance(decision, dict):
        return ["decision must be an object with question, options, recommended and reason"]
    errors = []
    question, options, recommended = decision.get('question'), decision.get('options'), decision.get('recommended')
    if not (isinstance(question, str) and question.strip().endswith('?')):
        errors.append("decision.question must be one plain question ending with '?'")
    if not (isinstance(options, list) and 2 <= len(options) <= 3 and all(valid_option(o) for o in options)):
        errors.append("decision.options must list 2-3 answers, each an object with non-empty option, pros and cons")
    elif recommended is not None and not (isinstance(recommended, int) and 1 <= recommended <= len(options)):
        errors.append("decision.recommended must be the 1-based number of an option, or null")
    if not (isinstance(decision.get('reason'), str) and decision['reason'].strip()):
        errors.append("decision.reason must say why the recommended option wins, or why the evidence favors none")
    return errors


def valid_option(option) -> bool:
    return isinstance(option, dict) and all(isinstance(option.get(k), str) and option[k].strip()
                                            for k in ('option', 'pros', 'cons'))


ERROR_LINE = re.compile(r"^[^a-z]*(?:api )?(?:error|fatal|failed)\b", re.I)  # also after a timestamp or bracket


def final_error(text: str) -> str:
    """The line that says why a CLI stopped: the last error among the closing lines, else the last line.

    Codex logs its whole run, so everything before the end may be reviewed code that mentions timeouts or quotas.
    """
    closing = [line.strip() for line in text.splitlines() if line.strip()][-5:]
    return next((line for line in reversed(closing) if ERROR_LINE.match(line)), closing[-1] if closing else "")


def is_temporary(message: str) -> bool:
    """Whether a failure may go away by itself in a few minutes. An unknown failure is not repeated."""
    return bool(TEMPORARY.search(message)) and not PERMANENT.search(message)


def failure_reason(stderr: str, out: Path) -> str:
    """Why a CLI failed. Some print the cause, such as a rejected sign-in, as their answer and nothing on stderr."""
    lines = [final_error(stderr or "")]
    for path in (out, out.with_name(out.name + ".log")):  # Codex writes its messages to the .log file
        if path.is_file():
            lines.append(final_error(path.read_text(encoding="utf-8", errors="replace")))
    lines = [line for line in lines if line]
    # A line that names an error, before a mere warning.
    named = [line for line in lines if ERROR_LINE.match(line) or PERMANENT.search(line) or TEMPORARY.search(line)]
    return redact((named or lines or ["without a message"])[0])[:300]  # cut last: half a URL would keep its password


def first_error_line(text: str) -> str:
    """The first line of a non-answer that looks like an error, so the status shows the actual cause."""
    line = next((l.strip() for l in text.splitlines() if re.search(
        r'\berror\b|denied|not permitted|read-only|\bblocked\b|execution policy', l, re.I)), '')
    return redact(line)[:200]


def validate_result(data: dict | None, key: str, stage: str) -> str | None:
    errors = validation_errors(data, key, stage)
    return '; '.join(errors[:3]) + (f' (+{len(errors) - 3} more)' if len(errors) > 3 else '') if errors else None


def normalize_finding(raw: dict, stage: str, agent: str, index: int) -> dict:
    def pick(field, allowed, default):
        value = str(raw.get(field, default)).lower()
        return value if value in allowed else default
    f = dict(raw)
    f.update(uid=f"{stage}:{raw.get('id') or index}", stage=stage, agent=agent,
             type=pick("type", TYPES, "question"), impact=pick("impact", IMPACTS, "low"),
             origin=pick("origin", ORIGINS, "introduced"), needs_decision=bool(raw.get("needs_decision")),
             source=raw.get("source") or {}, status="unjudged", history=[])
    return f


def blind(f: dict, new_id: str, **extra) -> dict:
    """The view of a finding another stage gets: no reviewer identity, a fresh ID."""
    return {"id": new_id, **{k: f.get(k) for k in PUBLIC_FIELDS}, **extra}


def shuffled(findings: list[dict], seed: str) -> list[dict]:
    """An order that says nothing about who wrote a finding, and that is the same each time for the same change."""
    return sorted(findings, key=lambda f: hashlib.sha256(f"{seed} {f['uid']}".encode()).hexdigest())


def judge(runner: Runner, agent: str, findings: list[dict], round_no: int, batch: int, prefix: str = "") -> None:
    """Shuffle, blind and batch findings; one fresh judge per batch; record verdicts."""
    label = "intent gate" if prefix else f"judge round {round_no}"
    prefix = prefix or f"judge-r{round_no}"
    order = shuffled(findings, runner.ws.head_sha + prefix)
    mappings, jobs = {}, []
    for b, start in enumerate(range(0, len(order), batch), 1):
        stage = f"{prefix}-b{b}"
        mappings[stage] = {f"J{n}": f for n, f in enumerate(order[start:start + batch], 1)}
        jobs.append((agent, stage, [blind(f, jid) for jid, f in mappings[stage].items()]))

    for stage, data in runner.fan_out("judge.md", "verdicts", jobs).items():
        mapping = mappings[stage]
        verdicts = {str(v.get("id")): v for v in (data or {}).get("verdicts", []) if isinstance(v, dict)}
        if set(verdicts) != set(mapping):
            runner.stages[stage] = 'failed'
        for jid, f in mapping.items():
            v = verdicts.get(jid)
            if v is None:
                f["status"] = "uncertain"
                f["judge_failed"] = True
                runner.stages[stage] = 'failed'
                f["judge_reason"] = f"Not verified: {stage} failed." if data is None else "The judge returned no verdict."
                f["history"].append(f"{label}: no verdict")
                continue
            f["judge_failed"] = False
            f["status"] = str(v.get("verdict")).lower() if str(v.get("verdict")).lower() in VERDICTS else "uncertain"
            f.update(judge_reason=v.get("reason"), how_verified=v.get("how_verified"), missing_evidence=v.get("missing_evidence"))
            for field, allowed in (("impact", IMPACTS), ("origin", ORIGINS)):
                value = str(v.get(field, "")).lower()
                if value in allowed and value != f[field]:
                    f["history"].append(f"{field} {f[field]} -> {value} ({label})")
                    f[field] = value
            f["history"].append(f"{label}: {f['status']}")


def rebuttal(runner: Runner, agents: dict[str, str], findings: list[dict]) -> list[dict]:
    """One chance per reviewer to add the evidence the judge asked for, or withdraw. Returns findings to re-judge."""
    groups: dict[str, list[dict]] = {}
    for f in findings:
        if f["status"] == "uncertain" and not f.get("judge_failed") and f["stage"] in agents:
            groups.setdefault(f["stage"], []).append(f)
    mappings, jobs = {}, []
    for reviewer, group in groups.items():
        stage = f"rebuttal-{reviewer}"
        mappings[stage] = {f"R{n}": f for n, f in enumerate(group, 1)}
        jobs.append((agents[reviewer], stage, [blind(f, rid, judge_reason=f.get("judge_reason"),
                                                      missing_evidence=f.get("missing_evidence"))
                                                for rid, f in mappings[stage].items()]))
    again = []
    for stage, data in runner.fan_out("rebuttal.md", "responses", jobs).items():
        if data is not None and {str(r.get('id')) for r in data['responses']} != set(mappings[stage]):
            runner.stages[stage] = 'failed'
        for r in (data or {}).get("responses", []):
            f = mappings[stage].get(str(r.get("id")))
            if not f:
                continue
            if str(r.get("action")).lower() == "withdraw":
                f.update(status="withdrawn", withdraw_reason=r.get("evidence"))
                f["history"].append("rebuttal: withdrawn")
            elif r.get("evidence"):
                f["evidence"] = f"{f.get('evidence', '')}\n\nAdditional evidence (rebuttal): {r['evidence']}"
                f["history"].append("rebuttal: evidence added")
                again.append(f)
    return again


# --------------------------------------------------------------------------- synthesis

def disposition(f: dict) -> str | None:
    """The merge policy: derived from verification, type, origin and impact, never judged by a model."""
    if f["status"] in ("refuted", "withdrawn"):
        return None
    if f["status"] != "confirmed":
        return "noted"
    if f["needs_decision"] or f["type"] in DECISION_TYPES:
        return "decision-needed"
    if f["origin"] == "pre-existing":
        return "noted"
    return {"critical": "blocking", "high": "blocking", "medium": "should-fix"}.get(f["impact"], "optional")


# Only findings that the change should not exist in this form. A decision violation is excluded: it may
# be resolved by amending the decision and keeping the code, so code defects still matter (in a benchmark
# case, stopping on violations lost a high-impact code defect).
GATE_TYPES = {"scope", "broken-premise"}


def wrong_change(f: dict) -> bool:
    """Intent-first gate: an introduced, high-impact finding that the change itself is wrong."""
    return f["stage"] == "intent" and f["type"] in GATE_TYPES and f["impact"] in ("high", "critical") \
        and f["origin"] == "introduced"


STOPWORDS = {"the", "a", "an", "is", "are", "of", "to", "in", "on", "for", "and", "or", "this", "that", "it", "be", "by", "with"}


def words(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9_]+", str(text).lower()) if w not in STOPWORDS}


def duplicates(a: dict, b: dict) -> bool:
    """Same file, overlapping lines, same type and similar claim. Location alone is not enough."""
    if not a.get("file") or a.get("file") != b.get("file") or a["type"] != b["type"]:
        return False
    try:
        a1, b1 = int(a["line_start"]), int(b["line_start"])
        a2, b2 = int(a.get("line_end") or a1), int(b.get("line_end") or b1)
    except (KeyError, TypeError, ValueError):
        return False
    wa, wb = words(a.get("claim", "")), words(b.get("claim", ""))
    return a1 <= b2 and b1 <= a2 and bool(wa and wb) and len(wa & wb) / len(wa | wb) >= 0.5


def report_order(f: dict) -> tuple:
    return list(DISPOSITIONS).index(f["disposition"]), -IMPACTS.index(f["impact"]), f["status"] != "confirmed"


def absorbs(kept: dict, f: dict) -> bool:
    """Whether dropping f as a duplicate of kept, which ranks at least as high, loses nothing the author must act on."""
    if f["status"] != "confirmed" and f["impact"] in ("high", "critical"):
        # An unverified serious concern holds approval on its own: only a blocker or an equal concern covers it.
        return kept["disposition"] == "blocking" or (
            kept["status"] != "confirmed" and IMPACTS.index(kept["impact"]) >= IMPACTS.index(f["impact"]))
    if f["status"] == "confirmed" and kept["status"] != "confirmed":
        return False
    if kept["disposition"] == "decision-needed":
        return f["disposition"] in ("decision-needed", "noted")  # a decision does not replace a confirmed defect
    return True


def reviewer(f: dict) -> tuple:
    """Who wrote a finding: a stage, or one part of a divided code review."""
    return f["stage"], f.get("part")


def deduplicate(findings: list[dict]) -> list[dict]:
    """Collapse duplicates into the one that weighs most in the report, never into a mere note.

    Findings in one `same_problem` group are worded differently, so only an agent's comparison says that they are
    the same. Such a group takes one finding from each reviewer: a reviewer that listed two problems meant two.
    """
    similar: list[list[dict]] = []  # each: the finding that stays, then what it covers
    for f in sorted(findings, key=report_order):
        same = next((s for s in similar if duplicates(s[0], f) and absorbs(s[0], f)), None)
        if same:
            same.append(f)
        else:
            similar.append([f])
    kept: list[list[dict]] = []
    for s in similar:  # still in report order; s moves as a whole, so what it covers does not reappear
        f = s[0]
        same = next((k for k in kept if f.get("same_problem") and k[0].get("same_problem") == f["same_problem"]
                     and all(absorbs(k[0], x) for x in s) and not {*map(reviewer, k)} & {*map(reviewer, s)}), None)
        if same:
            same += s
            same[0].setdefault("also_reported_as", []).append(
                {"uid": f["uid"], "location": location(f), "claim": f.get("claim"),
                 "note": "".join(f" ({label})" for label, applies in (("unverified", f["status"] != "confirmed"),
                                                                      ("pre-existing", f["origin"] == "pre-existing")) if applies)})
        else:
            kept.append(s)
    for f, *covered in kept:
        if covered:
            f["also_reported_by"] = [x["uid"] for x in covered]
    return [k[0] for k in kept]


def match_problems(runner: Runner, agent: str, findings: list[dict]) -> None:
    """Ask a fresh agent which findings of different reviewers are one problem in different words.

    It only marks groups; deduplicate() decides what may be collapsed. Without an answer the report is complete,
    but may list a problem twice.
    """
    for f in findings:
        f["disposition"] = disposition(f)
    left = deduplicate([dict(f) for f in findings if f["disposition"]])  # copies: this is not the final result
    if not any(reviewer(a) != reviewer(b) and absorbs(a, b) for a, b in itertools.combinations(left, 2)):
        return
    stage = "judge-duplicates"  # agents.py gives judge* stages the judge's model
    left = shuffled(left, runner.ws.head_sha + stage)
    by_uid = {f["uid"]: f for f in findings}
    ids = {f"D{n}": by_uid[f["uid"]] for n, f in enumerate(left, 1)}
    data = runner.fan_out("duplicates.md", "groups", [(agent, stage, [blind(f, fid) for fid, f in ids.items()])])[stage]
    if data is None:
        runner.stages[stage] = "skipped"
        runner.ws.warnings.append("The reviewers' findings could not be compared; the same problem may be listed twice.")
        return
    for number, group in enumerate(data["groups"], 1):
        for fid in group["findings"]:
            if fid in ids:
                ids[fid].update(same_problem=number, same_problem_reason=group["reason"])


def file_coverage(changed: list[str], data: dict) -> dict:
    """Which changed files a reviewer says it read, left unread with a reason, or did not mention at all.

    This is the reviewer's own account. It exposes a file that was passed over, not one that was read badly.
    """
    known = set(changed)

    def name(path: str) -> str:
        """The changed file meant, also when written as a workspace path such as head/src/app.py."""
        if path in known:
            return path
        path = path.strip().replace("\\", "/")
        path = path[2:] if path.startswith("./") else path
        short = re.sub(r"^(head|before)/", "", path)
        return short if short in known else path

    unread = {name(entry["path"]): entry["reason"] for entry in data.get("files_not_read") or []}
    read = {name(path) for path in data.get("files_read") or []} - set(unread)
    return {"read": [p for p in changed if p in read],
            "not_read": [{"path": p, "reason": unread[p]} for p in changed if p in unread],
            "unaccounted": [p for p in changed if p not in read and p not in unread]}


def code_span(text: str) -> str:
    """Markdown code that the text cannot break out of; the PR author chooses the file names."""
    text = " ".join(text.splitlines())
    if "`" not in text:
        return f"`{text}`"
    fence = "`" * (max(map(len, re.findall("`+", text))) + 1)
    return f"{fence} {text} {fence}"


def some(paths: list[str], limit: int = 10) -> str:
    return ", ".join(code_span(p) for p in paths[:limit]) + (f" and {len(paths) - limit} more" if len(paths) > limit else "")


def location(f: dict) -> str:
    if not f.get("file"):
        return "general"
    start, end = f.get("line_start"), f.get("line_end")
    return f["file"] + (f":{start}" if start else "") + (f"-{end}" if start and end and end != start else "")


def also_reported(f: dict) -> list[str]:
    """What was collapsed into this finding on an agent's word, so that the author can see it."""
    lines = [f"Also reported as: {code_span(other['location'])}{other['note']}: {' '.join(str(other['claim'] or '').split())}"
             for other in f.get("also_reported_as", [])]
    return [part for line in lines for part in (line, '')]


def source_line(f: dict) -> list[str]:
    src = f['source']
    if not src.get("path"):
        return []
    return [f"Source: `{src['path']}`" + (f" § {src['section']}" if src.get('section') else '')
            + f" ({src.get('status', 'unknown')}).", '']


def render_decision(f: dict, labels: list[str]) -> str:
    """Lead with the question a human answers and its options; the supporting detail is folded away."""
    decision = f.get('decision') if isinstance(f.get('decision'), dict) else {}
    claim = str(f.get('claim', '')).strip()
    question = str(decision.get('question') or claim).strip()
    options = [o if isinstance(o, dict) else {'option': o} for o in decision.get('options') or []]
    options = [o for o in options if str(o.get('option') or '').strip()]
    recommended = decision.get('recommended')
    reason = str(decision.get('reason') or '').strip()
    lines = [f"### Decide: {question}", '', f"{code_span(location(f))} ({', '.join(labels)})", '']
    if claim and claim != question:
        lines += [claim, '']
    if options:
        for n, o in enumerate(options, 1):
            lines.append(f"{n}. {str(o['option']).strip()}" + (' (recommended)' if n == recommended else ''))
            lines += [f"   - {label}: {str(o[key]).strip()}" for key, label in (('pros', 'Pros'), ('cons', 'Cons'))
                      if str(o.get(key) or '').strip()]
        lines.append('')
        if reason:
            lines += [('Recommendation: ' if recommended else 'No recommendation: ') + reason, '']
    elif f.get('resolution'):
        lines += [str(f['resolution']).strip(), '']
    detail = [str(f.get('evidence') or '').strip(), ''] + source_line(f)
    if any(line for line in detail):
        lines += ['<details><summary>Why this needs a decision</summary>', ''] + detail + ['</details>', '']
    lines += also_reported(f)
    return "\n".join(lines).rstrip() + "\n"


def render_finding(f: dict) -> str:
    labels = [f['impact']]
    if f['status'] != 'confirmed':
        labels.append('unverified')
    if f['origin'] == 'pre-existing':
        labels.append('pre-existing')
    if f.get('disposition') == 'decision-needed':
        return render_decision(f, labels + [f['type'].replace('-', ' ')])
    claim = str(f.get('claim', '')).strip()
    lines = [f"### [{', '.join(labels)}] {code_span(location(f))}: {claim}", '']
    # Keep actionable evidence intact; remove repeated fields rather than truncate prose.
    seen = {claim}
    for field in ('evidence', 'resolution'):
        value = str(f.get(field) or '').strip()
        if value and value not in seen:
            lines += [value, '']
            seen.add(value)
    lines += source_line(f) + also_reported(f)
    if f['status'] == 'uncertain' and f.get('missing_evidence'):
        lines += [f"To verify: {str(f['missing_evidence']).strip()}", '']
    return "\n".join(lines).rstrip() + "\n"


def approval_recommendation(groups: dict[str, list[dict]], incomplete: list[str], only: str | None = None,
                            limitations: list[str] = ()) -> str:
    """The one headline, shared by report.md and final.json.

    An approval reached despite gaps the reviewers judged around says so, so the gaps cannot be missed.
    """
    headline = _recommendation(groups, incomplete, only)
    if incomplete and not headline.startswith('Review incomplete'):
        headline = 'Review incomplete. ' + headline
    elif limitations and headline.startswith('Can be approved'):
        headline += ' Limitations apply; see below.'
    return headline


def _recommendation(groups: dict[str, list[dict]], incomplete: list[str], only: str | None) -> str:
    if groups['blocking']:
        also = ' and resolve the decisions' if groups['decision-needed'] else ''
        return f'Changes requested: fix the blockers{also} before approval.'
    if groups['decision-needed']:
        return 'Approval pending: a human decision is needed before merge.'
    if incomplete:
        return 'Review incomplete: approval pending.'
    if any(f['status'] != 'confirmed' and f['impact'] in ('high', 'critical') for f in groups['noted']):
        return 'Approval pending: verify the serious concerns before approval.'
    if only:
        return f'Approval pending: only the {only} review was selected.'
    if groups['should-fix']:
        return 'Can be approved with nonblocking issues.'
    if groups['optional']:
        return 'Can be approved: only optional nits.'
    return 'Can be approved: no blocking issues found.'


def render_report(title: str, head: str, groups: dict[str, list[dict]], incomplete: list[str],
                  limitations: list[str], only: str | None = None, context: list[str] = (),
                  files_read: str = '') -> str:
    counts = {d: len(items) for d, items in groups.items()}
    total = sum(counts.values())
    labels = {'blocking': ('blocker', 'blockers'), 'decision-needed': ('decision needed', 'decisions needed'),
              'should-fix': ('recommended fix', 'recommended fixes'), 'optional': ('nit', 'nits'), 'noted': ('note', 'notes')}
    breakdown = ', '.join(f'{counts[d]} {labels[d][counts[d] != 1]}' for d in labels if counts[d])
    headline = approval_recommendation(groups, incomplete, only, limitations)
    out = [f'# Review: {title}', '', f'**{headline}**', '',
           f"{total} {'finding' if total == 1 else 'findings'}" + (f': {breakdown}.' if breakdown else '.'), '']
    titles = {'decision-needed': 'Decision needed before merge', 'blocking': 'Must fix',
              'should-fix': 'Should fix (nonblocking)', 'optional': 'Nits (optional, nonblocking)',
              'noted': 'Notes (unverified or pre-existing)'}
    for d, items in groups.items():
        if not items:
            continue
        shown = items[:MAX_OPTIONAL] if d == 'optional' else items
        out += [f'## {titles[d]}', ''] + [render_finding(f) for f in shown]
        if len(shown) < len(items):
            out += [f'{len(items) - len(shown)} further nits retained in final.json.', '']
    if limitations:
        out += ['## Limitations', ''] + [f'- {item}' for item in dict.fromkeys(limitations)] + ['']
    if context:
        out += ['## Review context', ''] + [f'- {item}' for item in dict.fromkeys(context)] + ['']
    if files_read:
        out += [files_read, '']
    out += [f'Static review; tests were not run. Reviewed head: `{head}`. Recommendation only.', '']
    return '\n'.join(out)


def synthesize(runner: Runner, args: argparse.Namespace, agents: dict[str, str],
               results: dict[str, dict | None], findings: list[dict]) -> Path:
    ws = runner.ws
    for f in findings:
        f["disposition"] = disposition(f)
    surviving = deduplicate([f for f in findings if f["disposition"]])
    surviving.sort(key=report_order)
    groups = {d: [f for f in surviving if f["disposition"] == d] for d in DISPOSITIONS}
    for stage, status in runner.stages.items():
        if status not in ('complete', 'skipped'):
            ws.incomplete.append(stage + ' failed')
    unjudged = sum(1 for f in findings if f.get("judge_failed"))
    if unjudged:
        ws.incomplete.append(f"{unjudged} of {len(findings)} findings were not judged because a judge stage failed; "
                             "they are shown as unverified")
    # Gaps a reviewer judged around, as a human reviewer would. A gap that could hide a serious
    # problem is raised as a high-impact question finding, which holds approval on its own.
    gaps: list[str] = list(ws.context_gaps)
    for stage, data in results.items():
        if data is None:
            ws.incomplete.append(stage + ' reviewer unavailable')
        else:
            gaps.extend(f'{stage}: {item}' for item in data.get('missing_context', []))
    for stage in ('intent', 'code'):
        data = results.get(stage)
        if data is not None:
            covered = {entry['check'] for entry in data.get('coverage', [])}
            for check in ws.context.get('checks', []) + ['cross-artifact']:
                if check not in covered:
                    ws.incomplete.append(stage + ': No coverage result for ' + check)
    for stage, data in results.items():
        for entry in (data or {}).get('coverage', []):
            if entry['status'] == 'not-checked':
                gaps.append(f"{stage}: {entry['check']}: {entry['reason']}")
    files = {stage: file_coverage(ws.changed_files, results[stage]) for stage in ('intent', 'code') if results.get(stage)}
    for stage, seen in files.items():
        if stage == 'code' and ws.files_unstated and seen['unaccounted']:
            # A built-in reviewer has no such list to fill in, so its silence does not mean that it skipped a file.
            gaps.append(f"code: {ws.code_mode} did not state that it read {len(seen['unaccounted'])} of "
                        f"{len(ws.changed_files)} changed files")
        elif seen['unaccounted']:
            ws.incomplete.append(f"{stage}: {len(seen['unaccounted'])} of {len(ws.changed_files)} changed files not "
                                 f"accounted for: {some(seen['unaccounted'])}")
        reasons: dict[str, list[str]] = {}
        for entry in seen['not_read']:
            reasons.setdefault(' '.join(entry['reason'].split()), []).append(entry['path'])
        gaps.extend(f"{stage}: not read: {some(paths)}: {reason}" for reason, paths in reasons.items())
    files_read = ', '.join(f"{stage} {len(seen['read'])} of {len(ws.changed_files)}" for stage, seen in files.items())
    files_read = f'Changed files read, as stated by each reviewer: {files_read}.' if files_read else ''
    for data in results.values():
        for source in (data or {}).get('sources', []):
            roots = {'base': ws.dir / 'base', 'head': ws.dir / 'head', 'before': ws.dir / 'before',
                     **{s['name']: ws.dir / s['snapshot'] for s in ws.context_sources}}
            path = source['path'].split('#', 1)[0]
            root = roots.get(source['revision'])
            source_path = (root / path).resolve() if root else None
            if root and source_path.is_relative_to(root.resolve()) and source_path.is_file():
                continue
            pipeline_input = (ws.dir / path).resolve()
            if pipeline_input.is_relative_to(ws.dir) and pipeline_input.is_file() and \
                    not any(pipeline_input.is_relative_to(r.resolve()) for r in roots.values()):
                continue  # A pipeline input such as meta/checks.txt: not a governing source, nothing is missing.
            ws.incomplete.append(f"Cited governing source unavailable: {source['path']} ({source['revision']})")

    settings = agent_settings(agents)
    # Audit exclusions and successful repairs stay in final.json. Unavailable required
    # checks and governing context already enter ws.incomplete above.
    limitations = list(ws.incomplete) + gaps
    context = [w for w in ws.warnings if not w.startswith('Merged PR:') and 'answer broke the output format' not in w]
    only = getattr(args, 'only', None)
    report = write(ws.dir / 'report.md', render_report(ws.title, ws.head_sha, groups, ws.incomplete, limitations,
                                                       only, context, files_read))
    write(ws.dir / "final.json", json.dumps({
        "base_tree": getattr(ws, "base_tree", None),
        "head_tree": getattr(ws, "head_tree", None),
        "stage_settings": getattr(args, "stage_settings", {}),
        "target": ws.title, "base": ws.base_ref, "base_sha": ws.base_sha, "head": ws.head_sha, "merge_base": ws.merge_base,
        "complete": not ws.incomplete, "incomplete_reasons": ws.incomplete, "limitations": gaps,
        "stages": runner.stages, "retries": runner.retried,
        "context_sources": ws.context_sources, "context_errors": ws.context_errors,
        "artifact_checks": ws.context.get('checks', []),
        "changed_files": ws.changed_files, "generated_files": ws.generated_files, "file_coverage": files,
        "parts": ws.parts,
        "freshness": ws.freshness, "skill_digest": ws.skill_version or skill_digest(),
        "elapsed_seconds": ws.elapsed_seconds,
        "configured_models": {a: v['model'] for a, v in settings.items()},
        "configured_effort": {a: v['effort'] for a, v in settings.items()},
        "observed_models": observed_models(ws),
        "cost": None,
        "report_sha256": hashlib.sha256(report.read_bytes()).hexdigest(),
        "pr": ws.pr,
        "mode": ("single reviewer" if getattr(args, "only", None) else
                 "parallel" if getattr(args, "parallel", False) else "intent-first"),
        "intent_gate": [f["uid"] for f in findings if f.get("gated")],
        "agents": agents, "code_review": ws.code_mode, "cli_versions": ws.versions, "rounds": args.rounds,
        "approval_recommendation": approval_recommendation(groups, ws.incomplete, only, limitations),
        "finding_counts": {d: len(items) for d, items in groups.items()},
        "warnings": ws.warnings, "events": runner.events, "results": results, "findings": findings,
    }, indent=2, default=str))
    return report


def post(ws: Workspace, report: Path) -> None:
    body = report.read_text(encoding="utf-8")
    if len(body) > 60000:
        raise SystemExit('Report exceeds GitHub comment limit; prepare a shorter report for approval.')
    run(["gh", "pr", "review", str(ws.pr["number"]), "--comment", "--body-file", str(report)], cwd=ws.repo)


def skill_digest() -> str:
    names = sorted(name for name in (p.relative_to(SKILL_DIR).as_posix() for p in SKILL_DIR.rglob('*') if p.is_file())
                   if name.endswith(('.md', '.py', '.mts', '.json')) and not {'__pycache__', 'tests'} & set(name.split('/')))
    digest = hashlib.sha256()
    for name in names:
        digest.update(name.encode() + b'\0' + (SKILL_DIR / name).read_bytes())
    return digest.hexdigest()


def agent_settings(agents: dict[str, str]) -> dict[str, dict[str, str]]:
    """The model and effort each CLI gets, so runs on different CLIs can be compared."""
    settings = {}
    for agent in sorted(a for a in set(agents.values()) if a != 'mock'):
        model, effort = clis.tuning(clis.load(agent))
        settings[agent] = {'model': model or 'CLI default', 'effort': effort or 'CLI default'}
    return settings


def observed_models(ws: Workspace) -> dict[str, str]:
    models = {}
    for path in (ws.dir / 'out').glob('*.log'):
        match = re.search(r'^model:\s+([\w.:-]+)', path.read_text(errors='replace'), re.M)
        if match:
            models[path.name] = match[1]
    return models


# --------------------------------------------------------------------------- main

def parse_args() -> argparse.Namespace:
    env = os.environ.get
    p = argparse.ArgumentParser(description="Intent-aware review with independent reviewers and a blinded judge, "
                                            "each in a fresh agent process. See README.md.")
    p.add_argument("target", nargs="?", help="PR number, #number or URL. Omit to review local changes.")
    p.add_argument("--base", help="Base branch or ref. Default: the PR's base, or the remote's default branch.")
    p.add_argument("--review-model", help="Model for intent, code and rebuttal calls.")
    p.add_argument("--judge-model", help="Model for judge calls.")
    p.add_argument("--effort", choices=["low", "medium", "high", "xhigh", "max"], help="Effort for all stages.")
    p.add_argument("--head", help="Review this local branch or ref (commits only) instead of the current checkout.")
    p.add_argument("--committed-only", action="store_true", help="Ignore uncommitted changes in the current checkout.")
    p.add_argument("--remote", default="origin", help="Git remote. Default: origin.")
    p.add_argument("--agent", default=env("PR_REVIEW_AGENT", "auto"),
                   help="CLI for all stages: claude, codex, copilot, one you configured (see README.md), mock, or auto (the "
                        "first of those three found on PATH). Default: auto.")
    p.add_argument("--intent-agent", help="CLI for the intent reviewer. Default: --agent.")
    p.add_argument("--code-agent", help="CLI for the code reviewer. Default: --agent.")
    p.add_argument("--judge-agent", help="CLI for the judge. Default: --agent. A different model is recommended.")
    p.add_argument("--check-agent", metavar="NAME", help="Test whether an agent can do its part in a review, and what it is "
                                                          "kept from. Makes one short call to it.")
    p.add_argument("--code-review", choices=["auto", "builtin", "own"], default=env("PR_REVIEW_CODE_REVIEW", "auto"),
                   help="auto: the agent's own code reviewer where that is its default (Claude's /code-review), else the "
                        "pipeline's. builtin: the agent's own whenever it has one (also codex exec review). own: always the "
                        "pipeline's. A failed one is replaced by the pipeline's. Default: auto.")
    p.add_argument("--only", choices=["intent", "code"], help="Run only one reviewer.")
    p.add_argument("--parallel", action="store_true", default=env("PR_REVIEW_PARALLEL", "") not in ("", "0", "false"),
                   help="Start the intent and code reviewers together: faster, but always pays for the code review. "
                        "Default: intent first, and the code review is skipped when a confirmed, high-impact scope "
                        "or broken-premise finding shows the change itself is wrong.")
    p.add_argument("--external", help="A file with another review to normalize and judge as well.")
    p.add_argument("--rounds", type=int, choices=[1, 2], default=2,
                   help="1: judge once. 2: one rebuttal and re-judge round for uncertain findings. Default: 2.")
    p.add_argument("--judge-batch", type=int, default=int(env("PR_REVIEW_JUDGE_BATCH", "6")), help="Findings per judge process. Default: 6.")
    p.add_argument("--description", help="A description file you wrote, for local changes. Treated as the author's claims.")
    p.add_argument("--timeout", type=int, default=int(env("PR_REVIEW_TIMEOUT", "1800")), help="Seconds per agent call. Default: 1800.")
    p.add_argument("--retries", type=int, default=int(env("PR_REVIEW_RETRIES", "2")),
                   help="New attempts for an agent call that fails temporarily, such as on a rate limit or a "
                        "network error. 0 turns this off. Default: 2.")
    p.add_argument("--max-parts", type=int, default=int(env("PR_REVIEW_MAX_PARTS", "8")),
                   help="Most code reviewers a large change is divided between; each one costs a full code review. "
                        "1 turns this off. Default: 8.")
    p.add_argument("--include-generated", action="store_true",
                   help="Also review lockfiles and files that the target branch marks linguist-generated.")
    p.add_argument("--workdir", help="Where review workspaces are created. Default: $PR_REVIEW_WORKDIR or the temp directory.")
    p.add_argument("--keep-snapshots", action="store_true",
                   help="Keep the base/, before/ and head/ checkouts in the work directory after the run.")
    p.add_argument("--prepare-only", action="store_true", help="Prepare snapshots and context without starting agents.")
    p.add_argument("--context-source", action="append", default=[], metavar="NAME=PATH@REF",
                   help="Add an external documentation repository at an explicit revision; repeatable.")
    p.add_argument("--no-auto-context", action="store_true",
                   help="Do not add the repositories that the change's description, commits or documents name: "
                        "neither checkouts beside the reviewed repository (or under $PR_REVIEW_CONTEXT_ROOTS) nor "
                        "temporary clones of same-owner GitHub repositories.")
    p.add_argument("--post-report", type=Path, help="Post a previously presented, explicitly approved report; no new review.")
    p.add_argument("--approved-head", help="Exact reviewed head approved for posting with --post-report.")
    p.add_argument("--allow-incomplete", action="store_true",
                   help="With --post-report: post an incomplete report, with its incomplete headline, when that was approved.")
    return p.parse_args()


def agent_notes(agent: str) -> list[str]:
    """What this machine keeps the agent from doing, or what the pipeline cannot promise about it."""
    return clis.notes(agent)


def cli_versions(agents: set[str]) -> dict[str, str]:
    """Built-in reviewers change between CLI versions, so record them for comparing runs."""
    return {agent: clis.version(agent)[:80] for agent in sorted(agents) if agent != "mock" and clis.installed(agent)}


def review(ws: Workspace, args: argparse.Namespace) -> int:
    started = time.monotonic()
    runner = Runner(ws, args.timeout, max(0, args.retries))
    reported = len(ws.warnings)
    for w in ws.warnings:
        runner.status(f"warning: {w}")

    default = resolve_agent(args.agent)
    agents = {stage: getattr(args, f"{stage}_agent") or default
              for stage in ("intent", "code") if args.only in (None, stage)}
    agents["judge"] = args.judge_agent or default
    ws.versions = cli_versions(set(agents.values()))
    for agent in sorted(set(agents.values())):
        ws.warnings += agent_notes(agent)
    for w in ws.warnings[reported:]:
        runner.status(f"warning: {w}")

    def collect(stage: str, data: dict | None) -> list[dict]:
        return [normalize_finding(raw, stage, agents.get(stage, default), i)
                for i, raw in enumerate((data or {}).get("findings") or [], 1) if isinstance(raw, dict)]

    batch = max(1, args.judge_batch)
    results: dict[str, dict | None] = {}
    findings: list[dict] = []
    gate: list[dict] = []
    intent_first = not args.parallel and "intent" in agents and "code" in agents
    if intent_first:
        # Intent first (the default, to save tokens): judge only the findings that say the change itself
        # is wrong. A confirmed one stops the review before the code review; an unverified claim never does.
        results["intent"] = runner.call(agents["intent"], "intent", runner.prompt(agents["intent"], "intent-reviewer.md", "intent"), "findings")
        findings = collect("intent", results["intent"])
        candidates = [f for f in findings if wrong_change(f)]
        if candidates:
            runner.status(f"intent first: judging {len(candidates)} finding(s) that may mean the change is wrong")
            judge(runner, agents["judge"], candidates, 1, batch, prefix="judge-gate")
            gate = [f for f in candidates if f["status"] == "confirmed" and wrong_change(f)]
        if gate:
            for f in gate:
                f["gated"] = True
            ids = ', '.join(f["id"] for f in gate)
            runner.status(f"intent first: confirmed intent problem ({ids}); code review skipped")
            ws.incomplete.append(f"Code review skipped: resolve the confirmed intent finding(s) {ids} first, then review "
                                 "again (or use --parallel to always run the code review)")
            if args.external:
                ws.incomplete.append(f"External review not judged: {args.external} was skipped together with the code review")
            agents.pop("code", None)

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        futures = {}
        if "intent" in agents and "intent" not in results:
            futures["intent"] = pool.submit(runner.call, agents["intent"], "intent", runner.prompt(agents["intent"], "intent-reviewer.md", "intent"), "findings")
        if "code" in agents:
            futures["code"] = pool.submit(code_stage, runner, agents["code"], args.code_review)
        if args.external and not gate:
            ext = write(ws.dir / "meta" / "external-review.txt", Path(args.external).read_text(encoding="utf-8"))
            futures["external"] = pool.submit(runner.call, default, "external", runner.prompt(default, "normalize.md", "external", ext), "findings")
        for stage, fut in futures.items():
            results[stage] = fut.result()
            findings += collect(stage, results[stage])
    runner.status(f"collected {len(findings)} candidate finding(s)")

    judge(runner, agents["judge"], [f for f in findings if f["status"] == "unjudged"], 1, batch)
    if args.rounds == 2:
        again = rebuttal(runner, {s: a for s, a in agents.items() if s != "judge"}, findings)
        if again:
            judge(runner, agents["judge"], again, 2, batch)
    match_problems(runner, agents["judge"], findings)

    refresh_head(ws)
    ws.elapsed_seconds = round(time.monotonic() - started, 2)
    report = synthesize(runner, args, agents, results, findings)
    runner.status("report written")
    print(f"REPORT {report}", flush=True)
    if not any(data is not None for data in results.values()):
        return 1  # nothing was reviewed: a failed run, not a partial review
    return 2 if ws.incomplete else 0


def check_agents(args: argparse.Namespace) -> None:
    """Report a wrong or missing agent now, not after minutes of preparation and review."""
    args.agent = resolve_agent(args.agent)
    if args.only == "intent":  # an agent that is not used need not be there
        args.code_agent = None
    elif args.only == "code":
        args.intent_agent = None
    for name in {args.agent, args.intent_agent, args.code_agent, args.judge_agent} - {None}:
        resolve_agent(name)
        clis.tuning(clis.load(name), "review")
        clis.program(clis.load(name)["command"].replace("{python}", sys.executable))


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")  # redirected output is not UTF-8 on Windows
    stop_on_signals()
    args = parse_args()
    args.stage_settings = {}
    for role in ("review", "judge"):
        model = getattr(args, role + "_model")
        args.stage_settings[role] = {"model": model, "effort": args.effort}
        if model:
            os.environ["PR_REVIEW_" + role.upper() + "_MODEL"] = model
    if args.effort:
        os.environ["PR_REVIEW_EFFORT"] = args.effort
    ws = Workspace()
    status = "FAILED"
    try:
        if args.post_report:
            report = args.post_report.resolve()
            data = json.loads(report.with_name('final.json').read_text(encoding='utf-8'))
            if not args.approved_head or data['head'] != args.approved_head or not data.get('pr'):
                raise SystemExit('Posting needs a PR report and --approved-head matching the approved report.')
            if hashlib.sha256(report.read_bytes()).hexdigest() != data['report_sha256']:
                raise SystemExit('Report changed since review; present and approve the revised report first.')
            if not data.get('complete') and not args.allow_incomplete:
                raise SystemExit('Review is incomplete. Rerun it, or post it with its incomplete headline using '
                                 '--allow-incomplete if the user approved posting an incomplete report.')
            ws.repo = Path(git(Path.cwd(), 'rev-parse', '--show-toplevel').strip())
            ws.pr, ws.head_sha = data['pr'], data['head']
            actual = json.loads(run(['gh', 'pr', 'view', str(ws.pr['number']), '--json', 'url'], cwd=ws.repo))
            if actual['url'] != ws.pr['url']:
                raise SystemExit('Report belongs to another repository.')
            refresh_head(ws)
            if ws.incomplete:
                raise SystemExit('; '.join(ws.incomplete))
            post(ws, report)
            return 0
        if args.check_agent:
            from check_agent import check
            status = "PREPARED"
            return check(args.check_agent)
        if not args.prepare_only:
            check_agents(args)
        prepare(ws, args)
        if args.prepare_only:
            status = 'PREPARED'
            return 0
        code = review(ws, args)
        status = {0: "FINISHED", 1: "FAILED: no reviewer gave a result; the lines above say why"}.get(
            code, "INCOMPLETE: see report.md")
        return code
    except clis.AgentError as exc:
        status = f"FAILED: {exc}"
        raise SystemExit(str(exc))
    except Exception as exc:
        status = f"FAILED: {exc}".splitlines()[0]
        raise
    finally:
        left = ws.cleanup() if status != 'PREPARED' and not args.keep_snapshots else []
        if ws.dir and ws.dir.exists():
            with (ws.dir / "status.txt").open("a", encoding="utf-8") as fh:
                for copy in left:
                    log(f"warning: could not delete snapshot {copy}; delete it yourself")
                    fh.write(f"warning: could not delete snapshot {copy}; delete it yourself\n")
                fh.write(status + "\n")


if __name__ == "__main__":
    sys.exit(main())
