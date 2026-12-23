"""How each agent CLI is started. An agent is a JSON file; README.md describes its fields.

The files in agent-configs/ come with the skill. A user adds agents, or replaces one, in ~/.config/pr-review/agents/
(or $PR_REVIEW_AGENTS_DIR). They name programs to run, so they are never read from the reviewed repository.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

from git_ro import on_path
from processes import run_tree

SKILL_DIR = Path(__file__).resolve().parent.parent
BUNDLED = SKILL_DIR / "agent-configs"
AUTO = ("claude", "codex", "copilot")  # what --agent auto looks for, in this order
LISTS = ("run", "permissions", "windows_permissions", "stage_permissions", "model", "effort")
FIELDS = {**dict.fromkeys(LISTS, list), "extends": str, "command": str, "default_model": str, "default_effort": str,
          "answer": str, "git": str, "linux_sandbox": str, "keep_github_token": bool, "env": dict, "code_review": dict}
REVIEW_FIELDS = {"label": str, "skill": str, "arguments": str, "run": list, "permissions": list, "default": bool}
CHOICES = {"answer": ("stdout", "file"), "git": ("python", "script"), "linux_sandbox": ("claude",)}
# Fields that a user's own agent may change in a bundled one without changing what the agent is allowed to do.
HARMLESS = {"extends", "default_model", "default_effort"}
GITHUB_TOKENS = ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN")


class AgentError(Exception):
    """An agent that is unknown, not installed, or described wrongly."""


# --------------------------------------------------------------------------- configuration

def user_dir() -> Path:
    given = os.environ.get("PR_REVIEW_AGENTS_DIR")
    if not given:
        return Path.home() / ".config" / "pr-review" / "agents"
    if not os.path.isabs(given):  # a relative one could lie in the reviewed repository
        raise AgentError("PR_REVIEW_AGENTS_DIR must be an absolute path")
    return Path(given)


def names() -> list[str]:
    found = {p.stem for folder in (BUNDLED, user_dir()) if folder.is_dir() for p in folder.glob("*.json")}
    return sorted(found - {"mock"})


def _check(fields: dict, known: dict, where: str) -> None:
    for key, value in fields.items():
        if key not in known:
            raise AgentError(f"{where}: unknown field '{key}'; known are {', '.join(sorted(known))}")
        if not isinstance(value, known[key]):
            raise AgentError(f"{where}: '{key}' must be a {known[key].__name__}")
        items = value if isinstance(value, list) else value.values() if key == "env" else ()
        if not all(isinstance(item, str) for item in items):
            raise AgentError(f"{where}: '{key}' may hold only text")
        if key in CHOICES and value not in CHOICES[key]:
            raise AgentError(f"{where}: '{key}' must be one of {', '.join(CHOICES[key])}")


def load(name: str, bundled_only: bool = False, seen: tuple[str, ...] = ()) -> dict:
    """An agent's fields, on top of those of the agent it extends."""
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name):
        raise AgentError(f"'{name}' is not a valid agent name")
    own = user_dir() / f"{name}.json"
    path = BUNDLED / f"{name}.json" if bundled_only or not own.is_file() else own
    if not path.is_file():
        raise AgentError(f"Unknown agent '{name}'. Known agents: {', '.join(names())}. Add one as {own}")
    try:
        fields = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise AgentError(f"{path}: {error}")
    if not isinstance(fields, dict):
        raise AgentError(f"{path}: must be a JSON object")
    _check(fields, FIELDS, str(path))
    _check(fields.get("code_review", {}), REVIEW_FIELDS, f"{path}: code_review")
    spec = {}
    if "extends" in fields:
        parent = fields["extends"]
        if parent in seen:
            raise AgentError(f"{path}: 'extends' goes in a circle")
        # An agent that extends its own name builds on the bundled one.
        spec = load(parent, bundled_only=parent == name, seen=(*seen, name))
    review = fields.get("code_review")
    spec = {**spec, **fields, "name": name,
            "unchecked": path.parent != BUNDLED and (bool(set(fields) - HARMLESS) or spec.get("unchecked", False))}
    for key in ("command", "run"):
        if not spec.get(key):
            raise AgentError(f"{path}: '{key}' is missing")
    if review and not ("skill" in review) ^ ("run" in review):
        raise AgentError(f"{path}: code_review needs either 'skill' or 'run'")
    if review and "label" not in review:
        raise AgentError(f"{path}: code_review needs a 'label', which the report shows")
    if spec.get("answer") == "file" and "{answer_file}" not in " ".join(spec["run"]):
        raise AgentError(f"{path}: 'answer' is 'file', but 'run' does not contain {{answer_file}}")
    if not re.search(r"\{(instruction|prompt_file|prompt)\}", " ".join(spec["run"])):
        raise AgentError(f"{path}: 'run' must contain {{instruction}}, {{prompt_file}} or {{prompt}}")
    return spec


# --------------------------------------------------------------------------- finding the program

def find_program(command: str) -> str | None:
    """A program on PATH or at an absolute path; never one relative to the current directory."""
    return on_path(command) if os.path.isabs(command) or not re.search(r"[/\\]", command) else None


def program(command: str) -> list[str]:
    """How to start a program without a shell in between."""
    path = find_program(command)
    if not path:
        raise AgentError(f"{command} CLI not found on PATH")
    if os.name != "nt" or Path(path).suffix.lower() not in (".cmd", ".bat"):
        return [path]
    # npm installs a batch file. Windows starts those through cmd.exe, which would interpret special characters in the
    # arguments, so start what it points at instead.
    # The last such path; one before it may be the node.exe that runs it.
    targets = re.findall(r'"%(?:~dp0|dp0%)\\?([^"%]+\.(?:js|cjs|mjs|exe))"', Path(path).read_text(encoding="utf-8", errors="replace"))
    script = Path(path).parent / targets[-1] if targets else None
    if not script or not script.is_file():
        raise AgentError(f"{path} is a batch file that cannot be started safely; name the program itself as 'command'")
    if script.suffix.lower() == ".exe":
        return [str(script)]
    node = Path(path).with_name("node.exe")
    return [str(node) if node.is_file() else find_program("node") or "node", str(script)]


def installed(name: str) -> bool:
    spec = load(name)  # a mistake in the configuration is reported, rather than hidden by using another agent
    try:
        program(_fill(spec["command"], {"python": sys.executable}))
        return True
    except AgentError:
        return False


# --------------------------------------------------------------------------- read-only git

def install_git_ro(runner: Path) -> None:
    """Put the read-only git in the work directory, with a script for agents whose permission rules name one program."""
    runner.mkdir(parents=True, exist_ok=True)
    tool = runner / "git_ro.py"
    shutil.copyfile(SKILL_DIR / "scripts" / "git_ro.py", tool)
    script = runner / "git-ro"
    script.write_bytes(f'#!/bin/sh\nexec {shlex.quote(Path(sys.executable).as_posix())} -I {shlex.quote(tool.as_posix())} "$@"\n'
                       .encode())
    script.chmod(0o755)  # reviewers run it by its path


def _shell_word(path: str) -> str:
    """A path as Bash, PowerShell and permission rules all read it: forward slashes, and no spaces where avoidable."""
    if " " in path and os.name == "nt":
        import ctypes
        buffer = ctypes.create_unicode_buffer(1024)
        if ctypes.windll.kernel32.GetShortPathNameW(path, buffer, 1024):
            path = buffer.value
    path = Path(path).as_posix()
    return path if re.fullmatch(r"[\w./:~+@-]+", path) else shlex.quote(path)


def git_command(name: str, workdir: Path) -> str:
    """The command that a reviewer types for git."""
    if load(name).get("git") == "script":
        return _shell_word(str(workdir / "runner" / "git-ro"))
    return f"{_shell_word(sys.executable)} -I {_shell_word(str(workdir / 'runner' / 'git_ro.py'))}"


# --------------------------------------------------------------------------- calls

def variable(name: str, suffix: str) -> str | None:
    """PR_REVIEW_<AGENT>_<SUFFIX>, such as PR_REVIEW_CLAUDE_MODEL."""
    return os.environ.get(f"PR_REVIEW_{re.sub('[^A-Z0-9]', '_', name.upper())}_{suffix}") or None


def tuning(spec: dict, stage: str = "") -> tuple[str | None, str | None]:
    """The model and effort of a stage. Judge stages have their own model; rebuttals use the reviewers'."""
    role = "JUDGE" if stage.startswith("judge") else "REVIEW"
    model = (os.environ.get(f"PR_REVIEW_{role}_MODEL") if stage else None) or variable(spec["name"], "MODEL") or spec.get("default_model")
    effort = (os.environ.get("PR_REVIEW_EFFORT") if stage else None) or variable(spec["name"], "EFFORT") or spec.get("default_effort")
    if effort and not re.fullmatch("[a-z]+", effort):
        raise AgentError(f"Invalid effort: {effort}")
    return model, effort


def _fill(text: str, values: dict[str, str]) -> str:
    return re.sub(r"\{(\w+)\}", lambda m: values.get(m[1], m[0]), text)


def _expand(items: list[str], values: dict, lists: dict[str, list[str]]) -> list[str]:
    """Fill in the {names}. "{permissions}" and "{options}" stand for several arguments, or none."""
    result: list[str] = []
    for item in items:
        whole = re.fullmatch(r"\{(\w+)\}", item)
        result += lists[whole[1]] if whole and whole[1] in lists else [_fill(item, values)]
    return result


def _claude_commands_work() -> bool:
    """On Linux, Claude Code hides the token from commands with bubblewrap and socat, and runs none without them."""
    if not sys.platform.startswith("linux"):
        return True
    bwrap = find_program("bwrap")
    try:
        return bool(bwrap and find_program("socat")) and subprocess.run(
            [bwrap, "--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "true"], capture_output=True, timeout=20).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def command(name: str, mode: str, workdir: Path, argument: str, out: Path, stage: str = "") -> tuple[list[str], dict[str, str]]:
    """The command line and environment of one call.

    mode: "prompt" runs a prompt file; "skill" too, with the agent's own review skill available; "review" runs the
    agent's own review command against the commit in `argument`.
    """
    spec = load(name)
    model, effort = tuning(spec, stage)
    review = spec.get("code_review", {})
    values = {"python": sys.executable, "skill_dir": SKILL_DIR.as_posix(), "workdir": workdir.as_posix(),
              "answer_file": out.as_posix(), "model": model or "", "effort": effort or "", "base": argument}
    if mode != "review":
        prompt = Path(argument)
        values.update(prompt_file=prompt.as_posix(),
                      instruction=f"Read the file {prompt.as_posix()} and follow its instructions exactly.")
        if any("{prompt}" in item for item in spec["run"]):
            values["prompt"] = prompt.read_text(encoding="utf-8")
    override = variable(name, "ARGS")
    if override:
        permissions = override.split()
    else:
        values["git"] = git_command(name, workdir)
        permissions = list(spec.get("permissions", []))
        permissions += spec.get("windows_permissions", []) if os.name == "nt" else []
        permissions += review.get("permissions", []) if mode == "skill" else spec.get("stage_permissions", [])
        if spec.get("linux_sandbox") == "claude" and not _claude_commands_work():
            # Leave Bash out openly, rather than let commands see the token.
            permissions = [re.sub(r",Bash\b", "", p) for p in permissions if not p.startswith("Bash(")]
        permissions = [_fill(p, values) for p in permissions]
    options = [_fill(o, values) for o in (spec.get("model", []) if model else []) + (spec.get("effort", []) if effort else [])]
    args = _expand(review["run"] if mode == "review" else spec["run"], values, {"permissions": permissions, "options": options})
    env = {**os.environ, **{k: _fill(v, values) for k, v in spec.get("env", {}).items()}}
    if not spec.get("keep_github_token"):
        for token in GITHUB_TOKENS:  # it is for the pipeline, not for a reviewer
            env.pop(token, None)
    return [*program(_fill(spec["command"], values)), *args], env


def call(name: str, mode: str, workdir: Path, argument: str, out: Path, timeout: float, stage: str = "",
         cwd: Path | None = None) -> tuple[int, str]:
    """Run an agent in a new process, with its answer in `out`. Returns the exit code and the error output."""
    cmd, env = command(name, mode, workdir, argument, out, stage)
    # What is not the answer goes to a log: the progress of an agent that writes its answer to a file, the error output
    # of others, and all that was printed before a timeout.
    to_file = mode != "review" and load(name).get("answer") == "file"
    log = out.with_name(out.name + ".log")
    try:
        result = run_tree(cmd, timeout=timeout, env=env, cwd=cwd or workdir, log=log if to_file else None)
    except subprocess.TimeoutExpired as error:
        if not to_file:
            log.write_text(f"{error.output or ''}{error.stderr or ''}", encoding="utf-8")
        raise
    if to_file:
        if not out.is_file() or not out.stat().st_size:
            out.write_bytes(log.read_bytes())
    else:
        out.write_text(result.stdout, encoding="utf-8")
        if result.stderr:
            log.write_text(result.stderr, encoding="utf-8")
    if result.returncode == 0 and not out.stat().st_size:
        return 1, result.stderr or f"{name} produced no output"
    return result.returncode, result.stderr


def notes(name: str) -> list[str]:
    """What the report must say about an agent on this machine."""
    spec, found = load(name), []
    if spec.get("linux_sandbox") == "claude" and not variable(name, "ARGS") and not _claude_commands_work():
        found.append("Claude reviewers cannot read Git history on this machine: bubblewrap and socat are missing or not allowed to run.")
    if spec.get("git") == "script" and os.name == "nt":
        found.append(f"{name} reviewers may be unable to read Git history on Windows.")
    if spec["unchecked"]:
        found.append(f"Agent {name} comes from your own configuration; the pipeline does not enforce that it is read-only.")
    return found


def version(name: str) -> str:
    try:
        cmd = [*program(_fill(load(name)["command"], {"python": sys.executable})), "--version"]
        return run_tree(cmd, timeout=30).stdout.strip().splitlines()[0]
    except (AgentError, OSError, subprocess.SubprocessError, IndexError):
        return "unknown"
