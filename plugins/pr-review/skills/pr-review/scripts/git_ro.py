#!/usr/bin/env python3
"""Read-only git for review stages.

    git_ro.py [-C <snapshot>] <log|show|diff|blame|status|merge-base|rev-parse|ls-files|ls-tree|cat-file> [args]

Takes the same arguments as git, limited to commands that read history. It refuses options that write files
(--output), run programs (external diff, textconv, filters, pager) or read files outside the snapshot (--no-index and
similar). Agents with permission rules may run only this, never git itself.

<snapshot> is base, head, before or sources/<name> in the work directory (relative to it, or absolute). Without -C the
current directory must be one of them. Git never discovers a repository by itself: GIT_DIR points at the snapshot's own
.git, so a repository planted inside the PR's files (with an attacker-written config naming a textconv or gpg program)
is never used.

pr_review.py installs this file as <work directory>/runner/git_ro.py, so it stands alone.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

COMMANDS = ("log", "show", "diff", "blame", "status", "merge-base", "rev-parse", "ls-files", "ls-tree", "cat-file")

# Only options known to be harmless, spelled in full. A list of forbidden ones would miss spellings: git accepts
# shortened long options (--con for blame --contents) and bundled short ones (-wS<file>). Not allowed are, among
# others, options that write a file (--output), run a program (--ext-diff, --textconv, --filters) or read a file
# anywhere on the machine (--no-index, --contents, --ignore-revs-file, --pathspec-from-file, -O, blame -S, ls-files -X).
DIFF = """patch no-patch raw stat shortstat numstat dirstat summary compact-summary name-only name-status unified
    function-context inter-hunk-context minimal patience histogram diff-algorithm word-diff word-diff-regex color no-color
    color-words find-renames find-copies find-copies-harder no-renames diff-filter pickaxe-regex pickaxe-all
    ignore-all-space ignore-space-change ignore-space-at-eol ignore-blank-lines ignore-cr-at-eol text binary full-index
    abbrev relative no-relative no-prefix exit-code quiet cached staged merge-base no-ext-diff no-textconv"""
LOG = DIFF + """ oneline format pretty abbrev-commit no-abbrev-commit follow all branches tags remotes graph decorate
    no-decorate first-parent merges no-merges reverse max-count skip since after until before author committer grep
    all-match invert-grep regexp-ignore-case extended-regexp fixed-strings perl-regexp date topo-order date-order
    author-date-order full-history simplify-merges ancestry-path left-right cherry-pick cherry-mark boundary no-walk source
    parents children cc"""
DIFF_SHORT = r"[abcimpqrstuvwzEFPRW]+|[0-9]+|n[0-9]*|U[0-9]+|[MCB][0-9]*%?|[SG].*"
OPTIONS = {
    "diff": (DIFF, DIFF_SHORT),
    "log": (LOG, DIFF_SHORT + "|L.*"),
    "show": (LOG, DIFF_SHORT + "|L.*"),
    "blame": ("porcelain line-porcelain incremental show-email show-name show-number root reverse first-parent abbrev date",
              r"[bcefklnpstw]+|[MC][0-9]*|L.*"),
    "status": ("short branch porcelain long untracked-files ignored renames no-renames", r"[sbvz]+|u[a-z]*"),
    "merge-base": ("all octopus independent is-ancestor fork-point", "a"),
    "rev-parse": ("verify quiet short abbrev-ref symbolic symbolic-full-name show-toplevel show-prefix is-shallow-repository", "q"),
    "ls-files": ("cached deleted modified others stage unmerged killed ignored exclude-standard full-name error-unmatch eol",
                 "[cdmosuktviz]+"),
    "ls-tree": ("name-only name-status object-only long full-name full-tree format abbrev", "[drtlz]+"),
    "cat-file": ("batch batch-check batch-all-objects", "[tpse]"),
}
FIXED = {"diff": ["--no-ext-diff", "--no-textconv"], "log": ["--no-ext-diff", "--no-textconv"],
         "show": ["--no-ext-diff", "--no-textconv"], "blame": ["--no-textconv"]}


def refuse(message: str):
    print(f"git-ro: {message}", file=sys.stderr)
    raise SystemExit(2)


def snapshot(work: Path, name: str) -> Path:
    try:
        root = (work / name).resolve(strict=True)  # an absolute name replaces the work directory
        inside = root.relative_to(work).parts
    except (OSError, ValueError):
        inside = ()
    if not (inside in (("base",), ("head",), ("before",)) or len(inside) == 2 and inside[0] == "sources") \
            or not (root / ".git").is_dir():
        refuse(f"-C must name a review snapshot (base, head, before or sources/<name>), not {name}")
    return root


def check(command: str, args: list[str]) -> None:
    """Every argument is checked, also after "--": git may read that "--" as the value of the option before it."""
    long, short = OPTIONS[command]
    for arg in args:
        if arg.startswith("--"):
            allowed = arg == "--" or arg[2:].split("=", 1)[0] in long.split()
        else:
            allowed = not arg.startswith("-") or re.fullmatch(f"-(?:{short})", arg, re.S)
        if not allowed:
            refuse(f"option '{arg}' is not allowed in a review (write long options in full)")
        # git diff compares two plain files, without --no-index too, as soon as one of them is outside the snapshot.
        # Windows reads / and \ alike, also mixed in one path. It looks for paths in option values too, so those are not exempt.
        if command == "diff":
            path = arg.replace("\\", "/")
            if path.startswith("/") or re.match("[A-Za-z]:", path) or ".." in path.split("/"):
                refuse(f"name paths relative to the snapshot and inside it, not '{arg}'")


def on_path(command: str) -> str | None:
    """A program on PATH. Never one in the current directory, which may hold reviewed files (Windows looks there first)."""
    endings = [""]
    if os.name == "nt":  # before Python 3.12, shutil.which adds no ending to a name with a directory
        known = [e for e in os.environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD").lower().split(";") if e]
        endings = [""] if os.path.splitext(command)[1].lower() in known else known
    for directory in [""] if os.path.isabs(command) else os.environ.get("PATH", "").split(os.pathsep):
        if os.path.isabs(directory or command):
            for ending in endings:
                found = shutil.which(os.path.join(directory, command + ending))
                if found:
                    return found
    return None


def find_git() -> str:
    return on_path("git") or refuse("git is not on PATH")


def main(args: list[str]) -> int:
    work = Path(__file__).resolve().parent.parent
    name = os.getcwd()
    if len(args) >= 2 and args[0] == "-C":
        name, args = args[1], args[2:]
    if args[:1] == ["-C"]:
        refuse("use -C once")
    root = snapshot(work, name)
    command, args = (args[0], args[1:]) if args else ("", [])
    if command not in COMMANDS:
        refuse(f"'git {command}' is not allowed in a review")
    check(command, args)
    # No repository discovery, no pager, hooks or fsmonitor, no signature programs, and no opportunistic index writes
    # from git status. safe.bareRepository is a second guard on git 2.38 and later.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
    env.update(GIT_DIR=str(root / ".git"), GIT_WORK_TREE=str(root), GIT_OPTIONAL_LOCKS="0", GIT_PAGER="cat", PAGER="cat")
    return subprocess.run([find_git(), "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
                           "-c", "safe.bareRepository=explicit", "-c", "log.showSignature=false",
                           # --format=%G? checks a signature: let it start a program that does nothing.
                           *(x for name in ("gpg", "gpg.ssh", "gpg.x509") for x in ("-c", f"{name}.program=false")),
                           command, *FIXED.get(command, []), *args], cwd=root, env=env).returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
