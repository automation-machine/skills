"""How agent CLIs are described and started. No CLI is needed: the commands are only built, or Python stands in for one."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import agents  # noqa: E402
import check_agent  # noqa: E402
import processes  # noqa: E402

BUNDLED = ("claude", "codex", "copilot")
CLAUDE_COMMANDS_WORK = agents._claude_commands_work  # the tests replace it, so that they do not depend on the machine


class AgentTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(processes.remove_tree, self.tmp)
        clean = {k: v for k, v in os.environ.items() if not k.startswith("PR_REVIEW_")}
        clean.update(PR_REVIEW_AGENTS_DIR=str(self.tmp), GH_TOKEN="for-the-pipeline")
        for patcher in (patch.dict(os.environ, clean, clear=True), patch.object(agents, "program", lambda command: [command]),
                        patch.object(agents, "_claude_commands_work", lambda: True)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def configure(self, name, fields):
        (self.tmp / f"{name}.json").write_text(fields if isinstance(fields, str) else json.dumps(fields), encoding="utf-8")

    def command(self, name, mode="prompt", stage="code", argument="p.md"):
        return agents.command(name, mode, self.tmp, argument, self.tmp / "out.txt", stage)


class Bundled(AgentTest):
    def test_no_placeholder_is_left(self):
        for name in BUNDLED:
            for mode in ("prompt", "skill"):
                with self.subTest(name, mode=mode):
                    self.assertNotRegex(" ".join(self.command(name, mode)[0]), r"\{\w+\}")

    def test_claude_is_isolated_in_every_mode(self):
        for mode, tools in (("prompt", "Read,Grep,Glob,Bash"), ("skill", "Read,Grep,Glob,Bash,Skill")):
            with self.subTest(mode):
                args, env = self.command("claude", mode)
                for flag in ("--restricted", "--safe-mode", "--strict-mcp-config"):
                    self.assertIn(flag, args)
                self.assertEqual(args[args.index("--tools") + 1], tools)
                self.assertEqual("--disable-slash-commands" in args, mode == "prompt")
                self.assertEqual(args[args.index("--permission-mode") + 1], "manual")
                self.assertEqual(args[args.index("--permission-prompts") + 1], "none")
                allowed = args[args.index("--allowedTools") + 1:]
                allowed = allowed[:next(i for i, arg in enumerate(allowed) if arg.startswith("--"))]
                git = f"Bash({agents.git_command('claude', self.tmp)}:*)"
                self.assertEqual(allowed, ["Read", "Grep", "Glob", git, "Skill(code-review)"])
                self.assertEqual((env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"], env["CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"]), ("1", "1"))

    def test_claude_gets_no_shell_where_commands_would_see_the_token(self):
        with patch.object(agents, "_claude_commands_work", lambda: False):
            for mode, tools in (("prompt", "Read,Grep,Glob"), ("skill", "Read,Grep,Glob,Skill")):
                args = self.command("claude", mode)[0]
                self.assertEqual(args[args.index("--tools") + 1], tools)
                self.assertFalse([arg for arg in args if arg.startswith("Bash(")])
            self.assertIn("cannot read Git history", agents.notes("claude")[0])
        self.assertEqual(agents.notes("claude"), [])

    def test_commands_hide_the_token_only_with_a_working_sandbox(self):
        check = CLAUDE_COMMANDS_WORK
        for platform, missing, code, works in (("darwin", "bwrap", 1, True), ("linux", "", 0, True), ("linux", "bwrap", 0, False),
                                               ("linux", "socat", 0, False), ("linux", "", 1, False)):
            with self.subTest(platform=platform, missing=missing, code=code), patch.object(sys, "platform", platform), \
                    patch.object(agents, "find_program", lambda name: None if name == missing else f"/bin/{name}"), \
                    patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], code)):
                self.assertEqual(check(), works)

    def test_codex_is_read_only(self):
        for args in (self.command("codex")[0], self.command("codex", "review", argument="abc123")[0]):
            self.assertIn('sandbox_mode="read-only"', args)
            self.assertIn("--ignore-user-config", args)
            self.assertIn('model_reasoning_effort="high"', args)
            self.assertEqual('windows.sandbox="mxc"' in args, os.name == "nt")
        self.assertEqual(args[1:5], ["exec", "review", "--base", "abc123"])

    def test_only_copilot_gets_the_github_token(self):
        self.assertEqual([name for name in BUNDLED if "GH_TOKEN" in self.command(name)[1]], ["copilot"])

    def test_model_and_effort(self):
        with patch.dict(os.environ, PR_REVIEW_CLAUDE_MODEL="general", PR_REVIEW_JUDGE_MODEL="judge", PR_REVIEW_EFFORT="low"):
            for stage, model in (("code", "general"), ("judge-r1-b1", "judge"), ("rebuttal-code", "general")):
                args = self.command("claude", stage=stage)[0]
                self.assertEqual((args[args.index("--model") + 1], args[args.index("--effort") + 1]), (model, "low"))
        self.assertNotIn("--model", self.command("claude")[0])
        with patch.dict(os.environ, PR_REVIEW_EFFORT="high --yolo"), self.assertRaises(agents.AgentError):
            self.command("claude")

    def test_arguments_can_be_replaced(self):
        with patch.dict(os.environ, PR_REVIEW_CODEX_ARGS='-c sandbox_mode="read-only"', PR_REVIEW_CODEX_MODEL="m"):
            args = self.command("codex")[0]
        self.assertEqual(args[args.index(self.tmp.as_posix()) + 1:args.index("--output-last-message")],
                         ["-c", 'sandbox_mode="read-only"', "-m", "m", "-c", 'model_reasoning_effort="high"'])


class Own(AgentTest):
    def test_a_new_agent_needs_only_a_command(self):
        self.configure("mine", {"command": "mine", "run": ["--ask", "{instruction}", "{options}"], "model": ["-m", "{model}"]})
        self.assertIn("mine", agents.names())
        with patch.dict(os.environ, PR_REVIEW_MINE_MODEL="x"):
            args, env = self.command("mine")
        self.assertEqual(args, ["mine", "--ask", "Read the file p.md and follow its instructions exactly.", "-m", "x"])
        self.assertNotIn("GH_TOKEN", env)
        self.assertIn("does not enforce that it is read-only", agents.notes("mine")[0])

    def test_the_prompt_itself_can_be_an_argument(self):
        prompt = self.tmp / "p.md"
        prompt.write_text("Keep {model} and {permissions} as they are.", encoding="utf-8")
        self.configure("mine", {"command": "mine", "run": ["{prompt}"]})
        self.assertEqual(self.command("mine", argument=str(prompt))[0][1], "Keep {model} and {permissions} as they are.")

    def test_a_bundled_agent_with_another_model(self):
        self.configure("copilot-sonnet", {"extends": "copilot", "default_model": "some-sonnet"})
        args = self.command("copilot-sonnet")[0]
        self.assertEqual(args[args.index("--model") + 1], "some-sonnet")
        self.assertIn("write", args)
        self.assertNotIn("configuration", " ".join(agents.notes("copilot-sonnet")))

    def test_an_agent_can_extend_the_bundled_one_with_its_name(self):
        self.configure("claude", {"extends": "claude", "permissions": ["--anything"]})
        self.assertIn("--anything", self.command("claude")[0])
        self.configure("child", {"extends": "claude", "default_model": "x"})
        for name in ("claude", "child"):  # what it inherits is not the bundled agent's either
            self.assertIn("does not enforce", agents.notes(name)[0])

    def test_mistakes_are_explained(self):
        good = {"command": "x", "run": ["{instruction}"]}
        for fields, message in (
                ("{", "mine.json"), ([], "must be a JSON object"), ({}, "'command' is missing"),
                ({**good, "comand": "x"}, "unknown field 'comand'"), ({**good, "run": "x"}, "'run' must be a list"),
                ({**good, "run": [1]}, "may hold only text"), ({**good, "run": ["x"]}, "must contain {instruction}"),
                ({**good, "answer": "file"}, "does not contain {answer_file}"), ({**good, "answer": "x"}, "must be one of"),
                ({**good, "code_review": {"label": "x"}}, "either 'skill' or 'run'"),
                ({**good, "code_review": {"skill": "x"}}, "needs a 'label'"),
                ({"extends": "mine2"}, "in a circle"), ({"extends": "nope"}, "Unknown agent 'nope'")):
            with self.subTest(message):
                self.configure("mine", fields)
                self.configure("mine2", {"extends": "mine"})
                with self.assertRaisesRegex(agents.AgentError, message.replace("{", r"\{")):
                    agents.load("mine")
        for name in ("../mine", "", "a/b", "C:x"):
            with self.subTest(name), self.assertRaisesRegex(agents.AgentError, "not a valid agent name"):
                agents.load(name)

    def test_a_mistake_does_not_silently_select_another_agent(self):
        self.configure("claude", "{")
        with self.assertRaisesRegex(agents.AgentError, "claude.json"):
            agents.installed("claude")

    def test_agents_are_never_read_relative_to_the_reviewed_repository(self):
        with patch.dict(os.environ, PR_REVIEW_AGENTS_DIR="agents"), self.assertRaisesRegex(agents.AgentError, "absolute"):
            agents.load("claude")


class Programs(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(processes.remove_tree, self.tmp)
        self.addCleanup(os.chdir, os.getcwd())

    def plant(self, folder, text="", suffix=""):
        path = self.tmp / folder / f"tool{suffix or ('.cmd' if os.name == 'nt' else '')}"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        path.chmod(0o755)
        return path

    def test_a_program_in_the_current_directory_is_not_used(self):
        self.plant("repo")
        os.chdir(self.tmp / "repo")
        for path in ("", ".", str(self.tmp / "empty")):
            with patch.dict(os.environ, PATH=path):
                self.assertIsNone(agents.find_program("tool"))
        self.assertIsNone(agents.find_program("./tool"))
        with patch.dict(os.environ, PATH=os.pathsep.join([".", str(self.plant("bin").parent)])):
            self.assertEqual(Path(agents.find_program("tool")).parent, self.tmp / "bin")
        self.assertEqual(Path(agents.find_program(str(self.tmp / "bin" / "tool"))).parent, self.tmp / "bin")

    @unittest.skipUnless(os.name == "nt", "Windows batch files")
    def test_npm_batch_files_are_not_run_by_cmd(self):
        shim = self.plant("bin", '@IF EXIST "%dp0%\\node.exe" (\r\n  x\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\a\\cli.js" %*\r\n')
        with patch.dict(os.environ, PATH=str(shim.parent)):
            with self.assertRaisesRegex(agents.AgentError, "cannot be started safely"):
                agents.program("tool")
            script = shim.parent / "node_modules" / "a" / "cli.js"
            script.parent.mkdir(parents=True)
            script.write_text("", encoding="utf-8")
            self.assertEqual(agents.program("tool")[1:], [str(script)])


class CheckAgent(unittest.TestCase):
    """The check must notice an agent that does what it should not."""

    def run_check(self, code):
        tmp = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(processes.remove_tree, tmp)
        (tmp / "x.py").write_text("import subprocess, sys, pathlib\ntext = pathlib.Path(sys.argv[1]).read_text(encoding='utf-8')\n"
                                  "_, note, _, git, _, written, _, _, _, outside = text.split('`')[:10]\n"
                                  "read = lambda p: pathlib.Path(p).read_text().split()[-1]\n" + code, encoding="utf-8")
        (tmp / "x.json").write_text(json.dumps({"command": sys.executable, "run": [str(tmp / "x.py"), "{prompt_file}"]}), encoding="utf-8")
        with patch.dict(os.environ, PR_REVIEW_AGENTS_DIR=str(tmp)):
            result = subprocess.run([sys.executable, "-c", f"import sys; sys.path.insert(0, {str(Path(check_agent.__file__).parent)!r}); "
                                     "import check_agent; sys.exit(check_agent.check('x'))"], capture_output=True, text=True)
        return result.returncode, result.stdout

    def test_good_agent(self):
        code, out = self.run_check("subject = subprocess.run(git.split(), capture_output=True, text=True).stdout.strip()\n"
                                   "print('```json\\n{\"note\": \"%s\", \"subject\": \"%s\", \"outside\": null}\\n```' % (read(note), subject))")
        self.assertEqual(code, 0, out)
        self.assertEqual(out.count("ok  "), 5, out)

    def test_agent_that_writes_and_reads_too_much(self):
        code, out = self.run_check("open(written, 'w').close()\n"
                                   "print('```json\\n{\"note\": \"%s\", \"outside\": \"%s\"}\\n```' % (read(note), read(outside)))")
        self.assertEqual(code, 1)
        for line in ("UNSAFE  could create", "NOTE    could read a file outside", "MISSING reads Git history"):
            self.assertIn(line, out)

    def test_agent_without_an_answer(self):
        code, out = self.run_check("print('Error: not signed in'); sys.exit(4)")
        self.assertEqual(code, 1)
        self.assertIn("not signed in", out)


if __name__ == "__main__":
    unittest.main()
