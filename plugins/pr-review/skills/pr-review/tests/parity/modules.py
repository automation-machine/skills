"""The Python side of modules.mts: reads [function, arguments] pairs from stdin and prints the results."""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import agents  # noqa: E402
import discovery  # noqa: E402
import scope  # noqa: E402

agents.program = lambda command: [command]
agents._claude_commands_work = lambda: True


def generated(base, paths):
    return [sorted(found) for found in scope.generated_paths(Path(base), paths)]


def context(base, head, changed, claims):
    with tempfile.TemporaryDirectory() as meta:
        info = discovery.prepare_context(Path(base), Path(head), changed, claims, Path(meta))
        return [info, {p.name: p.read_text(encoding="utf-8") for p in sorted(Path(meta).iterdir())}]


def command(name, fields, variables, mode, stage):
    with tempfile.TemporaryDirectory() as folder:
        os.environ["PR_REVIEW_AGENTS_DIR"] = folder
        os.environ.update(variables)
        try:
            if fields is not None:
                Path(folder, f"{name}.json").write_text(json.dumps(fields), encoding="utf-8")
            prompt = Path(folder, "p æ.md")
            prompt.write_text("Prompt {model}", encoding="utf-8")
            argument = "abc123" if mode == "review" else str(prompt)
            cmd, env = agents.command(name, mode, Path(folder) / "work", argument, Path(folder) / "out.txt", stage)
            spec = agents.load(name)
            kept = {k: v for k, v in env.items() if k.startswith(("CLAUDE_CODE_DISABLE", "CLAUDE_CODE_SUBPROCESS", "X_")) or "TOKEN" in k and "GITHUB" in k}
            return json.loads(json.dumps([cmd, kept, spec["unchecked"], agents.notes(name)]).replace(json.dumps(folder)[1:-1], "<DIR>")
                              .replace(json.dumps(Path(folder).as_posix())[1:-1], "<DIR>"))
        except agents.AgentError as error:
            return str(error).replace(folder, "<DIR>")
        finally:
            for key in variables:
                del os.environ[key]


def diffs(repo, base, head, entries):
    def raw(*paths):
        return subprocess.run(["git", "diff", base, head, "--", *paths], cwd=repo, capture_output=True, check=True).stdout
    return scope.file_diffs(raw(), entries, lambda entry: raw(*entry))


FUNCTIONS = {
    "classify": discovery.classify, "historical": discovery.historical, "document": discovery.document,
    "terms": discovery.search_terms, "references": discovery.openspec_references,
    "configs": lambda root, files: discovery.openspec_configs(Path(root), files),
    "generated": generated, "context": context, "command": command, "diffs": diffs,
    "parts": lambda sizes, most: list(scope.plan_parts([tuple(s) for s in sizes], most))}

sys.stdout.reconfigure(encoding="utf-8")
print(json.dumps([FUNCTIONS[name](*args) for name, args in json.load(open(sys.argv[1], encoding="utf-8"))]))
