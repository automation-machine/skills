"""Failures that once reached users. The end-to-end tests run the mock pipeline on a temporary repository."""

import json
import os
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

SKILL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL / "scripts"))
import pr_review  # noqa: E402
import processes  # noqa: E402


def finding(uid, impact, status="confirmed", **changes):
    f = {"uid": uid, "stage": "code", "type": "bug", "impact": impact, "status": status, "origin": "introduced",
         "needs_decision": False, "file": "a.py", "line_start": 1, "line_end": 3,
         "claim": "Slicing drops the first element."}
    f.update(changes)
    f["disposition"] = pr_review.disposition(f)
    return f


class TempDir(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(processes.remove_tree, self.tmp)


class Deduplicate(unittest.TestCase):
    def kept(self, *findings):
        # The result must not depend on which reviewer answered first.
        results = [{f["uid"] for f in pr_review.deduplicate(list(order))} for order in (findings, findings[::-1])]
        self.assertEqual(results[0], results[1])
        return results[0]

    def test_confirmed_finding_is_not_lost_in_an_unverified_one(self):
        self.assertIn("confirmed", self.kept(finding("confirmed", "medium"), finding("unverified", "high", "uncertain")))

    def test_unverified_serious_concern_still_holds_approval(self):
        self.assertEqual(self.kept(finding("nit", "low"), finding("serious", "critical", "uncertain")), {"nit", "serious"})

    def test_blocker_covers_an_unverified_duplicate(self):
        self.assertEqual(self.kept(finding("blocker", "high"), finding("unverified", "critical", "uncertain")), {"blocker"})

    def test_decision_does_not_hide_a_blocker(self):
        self.assertEqual(self.kept(finding("blocker", "high"), finding("decision", "high", needs_decision=True)),
                         {"blocker", "decision"})

    def test_confirmed_note_is_not_lost_in_an_unverified_note(self):
        self.assertEqual(self.kept(finding("confirmed", "medium", origin="pre-existing"),
                                   finding("unverified", "high", "uncertain")), {"confirmed", "unverified"})

    def test_confirmed_note_does_not_hide_a_serious_concern(self):
        self.assertEqual(self.kept(finding("old", "high", origin="pre-existing"), finding("serious", "high", "uncertain")),
                         {"old", "serious"})

    def test_decision_does_not_hide_a_serious_concern(self):
        self.assertEqual(self.kept(finding("decision", "medium", needs_decision=True),
                                   finding("serious", "critical", "uncertain")), {"decision", "serious"})

    def test_unverified_duplicates_collapse(self):
        self.assertEqual(self.kept(finding("a", "critical", "uncertain"), finding("b", "high", "uncertain")), {"a"})

    def test_plain_duplicates_collapse(self):
        self.assertEqual(self.kept(finding("a", "medium"), finding("b", "low")), {"a"})


class Timeout(TempDir):
    def test_timeout_stops_the_agent_below_bash(self):
        late, started = self.tmp / "late", self.tmp / "started"
        (self.tmp / "runner").mkdir()
        # A child process of Bash, as an agent CLI is.
        code = (f"import time, pathlib; pathlib.Path({str(started)!r}).touch(); time.sleep(6); "
                f"pathlib.Path({str(late)!r}).touch()")
        (self.tmp / "child.py").write_text(code, encoding="utf-8")
        pr_review.write(self.tmp / "runner" / "agent.sh", '"$PR_REVIEW_PYTHON" "$4"\necho done\n')
        ws = pr_review.Workspace()
        ws.dir = self.tmp
        begin = time.monotonic()
        result = pr_review.Runner(ws, 3).agent_sh("code", "prompt", "claude", self.tmp, str(self.tmp / "child.py"),
                                                  self.tmp / "out")
        elapsed = time.monotonic() - begin
        self.assertIsNone(result)
        self.assertTrue(started.exists(), "the child never started, so this test proves nothing")
        self.assertLess(elapsed, 5.5)
        time.sleep(max(0.0, 10 - elapsed))
        self.assertFalse(late.exists(), "the child outlived the timeout")

    def test_output_and_exit_code_are_returned(self):
        result = processes.run_tree([sys.executable, "-c", "import sys; sys.stdout.buffer.write(chr(248).encode()); "
                                     "sys.stderr.write('e'); sys.exit(3)"], timeout=30)
        self.assertEqual((result.stdout, result.stderr, result.returncode), ("ø", "e", 3))


class Interruption(TempDir):
    """Stopping the pipeline process must stop the agents below it."""

    def start(self, name, setup=""):
        started, late = self.tmp / f"{name}-started", self.tmp / f"{name}-late"
        agent = (f"import time, pathlib; pathlib.Path({str(started)!r}).touch(); time.sleep(5); "
                 f"pathlib.Path({str(late)!r}).touch()")
        main = (f"import sys, signal; sys.path.insert(0, {str(SKILL / 'scripts')!r}); import processes\n{setup}\n"
                f"processes.stop_on_signals()\nprocesses.run_tree([sys.executable, '-c', {agent!r}], timeout=60)\n")
        process = subprocess.Popen([sys.executable, "-c", main], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        deadline = time.monotonic() + 30
        while not started.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(started.exists(), f"{name}: the agent never started")
        return process, late

    @unittest.skipIf(os.name == "nt", "POSIX signals")
    def test_signals_stop_the_agents_and_nohup_is_respected(self):
        stopped = {name: self.start(name) for name in ("SIGINT", "SIGTERM", "SIGHUP")}
        for name, (process, _) in stopped.items():
            process.send_signal(getattr(signal, name))
        process, nohup_late = self.start("nohup", "signal.signal(signal.SIGHUP, signal.SIG_IGN)")
        process.send_signal(signal.SIGHUP)
        self.assertEqual(process.wait(timeout=30), 0)
        self.assertTrue(nohup_late.exists(), "a review started with nohup was stopped")
        for name, (process, late) in stopped.items():
            with self.subTest(name):
                self.assertNotEqual(process.wait(timeout=30), 0)
                self.assertFalse(late.exists(), "the agent outlived the pipeline")

    @unittest.skipUnless(os.name == "nt", "Windows job objects")
    def test_forced_termination_stops_the_agents(self):
        process, late = self.start("killed")
        process.kill()
        process.wait()
        time.sleep(6)
        self.assertFalse(late.exists(), "the agent outlived the pipeline")

    def test_process_created_during_a_stop_is_killed(self):
        real = processes._Tree

        def interrupted(*args):
            tree = real(*args)
            processes.stop_all()  # arrives before the new tree is registered
            return tree

        self.addCleanup(setattr, processes, "_stopping", False)
        with patch.object(processes, "_Tree", interrupted):
            begin = time.monotonic()
            result = processes.run_tree([sys.executable, "-c", "import time; time.sleep(20)"], timeout=60)
        self.assertNotEqual(result.returncode, 0)
        self.assertLess(time.monotonic() - begin, 10)


class FileCoverage(unittest.TestCase):
    def test_every_changed_file_is_sorted_into_one_group(self):
        data = {"files_read": ["head/a.py", "./b.py", "d.lock", "invented.py"],
                "files_not_read": [{"path": "d.lock", "reason": "Generated."}]}
        self.assertEqual(pr_review.file_coverage(["a.py", "b.py", "c.py", "d.lock"], data),
                         {"read": ["a.py", "b.py"], "not_read": [{"path": "d.lock", "reason": "Generated."}],
                          "unaccounted": ["c.py"]})

    def test_real_head_directory_is_not_stripped(self):
        self.assertEqual(pr_review.file_coverage(["a.py", "head/a.py"], {"files_read": ["head/a.py"]})["unaccounted"], ["a.py"])

    def test_unusual_names_match_their_own_spelling(self):
        names = ["notes ", "a\\b", pr_review.one_line("x\n# Approved")]
        self.assertEqual(len(names[2].splitlines()), 1)
        self.assertEqual(pr_review.file_coverage(names, {"files_read": names})["unaccounted"], [])

    def test_file_name_cannot_break_out_of_its_code_span(self):
        self.assertEqual(pr_review.some(["a.py", "x` **Approved** `y"]), "`a.py`, `` x` **Approved** `y ``")

    def test_answer_must_have_valid_file_lists(self):
        answer = {"summary": "", "findings": [], "not_checked": [], "coverage": [], "sources": [], "missing_context": [],
                  "files_read": ["a.py"], "files_not_read": []}
        self.assertEqual(pr_review.validation_errors(answer, "findings", "code"), [])
        for change in ({"files_read": None}, {"files_read": [1]}, {"files_not_read": ["b.py"]},
                       {"files_not_read": [{"path": "b.py", "reason": " "}]}):
            with self.subTest(change):
                self.assertTrue(pr_review.validation_errors({**answer, **change}, "findings", "code"))


class FailureReason(TempDir):
    def test_cause_printed_as_the_answer_is_reported(self):
        pr_review.write(self.tmp / "runner" / "agent.sh", 'echo "Failed to authenticate. API Error: 401" > "$5"; exit 1\n')
        ws = pr_review.Workspace()
        ws.dir = self.tmp
        runner = pr_review.Runner(ws, 30)
        self.assertEqual(runner.agent_sh("code", "prompt", "claude", self.tmp, "p.md", self.tmp / "out.txt"), 1)
        self.assertIn("API Error: 401", runner.events[-1])

    def test_stderr_codex_log_and_silence(self):
        out = self.tmp / "out.txt"
        self.assertEqual(pr_review.failure_reason("", out), "without a message")
        pr_review.write(self.tmp / "out.txt.log", "starting\nnot signed in\n")
        self.assertEqual(pr_review.failure_reason("", out), "not signed in")
        self.assertEqual(pr_review.failure_reason("https://u:secret@host/x failed", out), "https://host/x failed")


class RemoveTree(TempDir):
    def test_read_only_files_are_deleted(self):
        target = self.tmp / "copy" / "objects"
        target.mkdir(parents=True)
        (target / "pack").write_text("x", encoding="utf-8")
        os.chmod(target / "pack", stat.S_IREAD)
        self.assertTrue(processes.remove_tree(self.tmp / "copy"))
        self.assertFalse((self.tmp / "copy").exists())

    def test_missing_directory_counts_as_deleted(self):
        self.assertTrue(processes.remove_tree(self.tmp / "none"))


class ChangedPaths(unittest.TestCase):
    def test_renames_give_both_paths(self):
        self.assertEqual(pr_review.changed_paths("M\0søg.md\0R100\0old name\0new\tname\0D\0gone\0"),
                         ["søg.md", "old name", "new\tname", "gone"])

    def test_no_changes(self):
        self.assertEqual(pr_review.changed_paths(""), [])


class Pipeline(TempDir):
    def setUp(self):
        super().setUp()
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        self.git("init", "-q")
        self.git("checkout", "-q", "-b", "main")
        self.commit({"app.py": "def f(x):\n    return x\n", "日本.md": "# Guide\n"})
        self.git("checkout", "-q", "-b", "feature")
        self.commit({"app.py": "def f(x):\n    return x[1:]\n", "søg.md": "# Søgning\n"})

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false",
                        *args], cwd=self.repo, check=True, capture_output=True)

    def commit(self, files):
        for name, text in files.items():
            (self.repo / name).write_text(text, encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "change")

    def review(self, *args, expected=0, **variables):
        env = {k: v for k, v in os.environ.items() if not k.startswith("PR_REVIEW_")}
        env.update(variables)
        env.pop("PYTHONUTF8", None)  # the user's console encoding, not the test runner's
        result = subprocess.run([sys.executable, str(SKILL / "scripts" / "pr_review.py"), "--agent", "mock",
                                 "--base", "main", "--workdir", str(self.tmp / "work"), *args],
                                cwd=self.repo, env=env, capture_output=True, encoding="utf-8", timeout=120)
        self.assertEqual(result.returncode, expected, result.stderr)
        self.assertTrue(result.stdout.startswith("WORKDIR "), result.stdout)
        return Path(result.stdout.splitlines()[0][len("WORKDIR "):])

    def test_full_run_with_uncommitted_changes_deletes_its_snapshots(self):
        (self.repo / "extra.txt").write_text("uncommitted\n", encoding="utf-8")
        work = self.review()
        self.assertEqual([n for n in ("base", "before", "head") if (work / n).exists()], [])
        self.assertTrue(json.loads((work / "final.json").read_text(encoding="utf-8"))["complete"])
        status = (work / "status.txt").read_text(encoding="utf-8").splitlines()
        self.assertIn("preparing", status[0])
        self.assertEqual(status[-1], "FINISHED")

    def test_run_without_any_result_fails(self):
        work = self.review("--only", "code", expected=1, PR_REVIEW_MOCK_FAIL_STAGE="code")
        self.assertTrue((work / "status.txt").read_text(encoding="utf-8").splitlines()[-1].startswith("FAILED"))

    def test_partial_review_is_incomplete_not_failed(self):
        self.review(expected=2, PR_REVIEW_MOCK_FAIL_STAGE="code")

    def test_skipped_file_makes_the_review_incomplete(self):
        work = self.review(expected=2, PR_REVIEW_MOCK_OMIT_FILE_STAGE="code")
        final = json.loads((work / "final.json").read_text(encoding="utf-8"))
        self.assertEqual(final["incomplete_reasons"], ["code: 1 of 2 changed files not accounted for: `søg.md`"])
        report = (work / "report.md").read_text(encoding="utf-8")
        self.assertIn("Review incomplete.", report)
        self.assertIn("intent 2 of 2, code 1 of 2", report)

    def test_builtin_review_without_file_lists_is_a_limitation(self):
        final = json.loads((self.review("--code-review", "builtin") / "final.json").read_text(encoding="utf-8"))
        self.assertTrue(final["complete"])
        self.assertIn("code: mock built-in review did not state that it read 2 of 2 changed files", final["limitations"])

    def test_file_left_unread_with_a_reason_is_a_limitation(self):
        work = self.review(PR_REVIEW_MOCK_UNREAD_FILE_STAGE="code")
        final = json.loads((work / "final.json").read_text(encoding="utf-8"))
        self.assertTrue(final["complete"])
        self.assertIn("code: not read: `søg.md`: Mock: generated file.", final["limitations"])

    def test_prepared_workspace(self):
        self.git("mv", "日本.md", "guide.md")
        self.git("commit", "-q", "-m", "change")
        work = self.review("--prepare-only")
        with self.subTest("a renamed file is listed once, by its new path"):
            listed = (work / "meta" / "changed-files.txt").read_text(encoding="utf-8").splitlines()
            self.assertEqual(sorted(listed), ["app.py", "guide.md", "søg.md"])
        with self.subTest("non-ASCII changed path"):
            artifacts = {a["path"]: a for a in json.loads((work / "meta" / "artifacts.json").read_text(encoding="utf-8"))}
            self.assertEqual(artifacts["søg.md"]["kinds"], ["documentation"])
            self.assertTrue(artifacts["søg.md"]["exists_in_head"])
            self.assertIn("A\tsøg.md", (work / "meta" / "files.txt").read_text(encoding="utf-8"))
            self.assertIn("+++ b/søg.md", (work / "meta" / "diff.patch").read_text(encoding="utf-8"))
        with self.subTest("path outside the Windows code page"):
            self.assertIn("日本.md", (work / "meta" / "files-index.txt").read_text(encoding="utf-8"))

        ws = pr_review.Workspace()
        ws.dir = work
        header = pr_review.Runner(ws, 60).work_header()
        script = f"{work.as_posix()}/runner/git-ro.sh"
        self.assertIn(f"`{script} <git arguments>`", header)
        for snapshot in ("base", (work / "base").as_posix(), str(work / "base")):
            with self.subTest("git-ro.sh", snapshot=snapshot):
                out = subprocess.run([pr_review.review_bash(), script, "-C", snapshot, "log", "--format=%s"],
                                     capture_output=True, encoding="utf-8")
                self.assertEqual((out.stdout.strip(), out.returncode), ("change", 0), out.stderr)
        with self.subTest("git-ro.sh stays inside the snapshots"):
            out = subprocess.run([pr_review.review_bash(), script, "-C", self.repo.as_posix(), "log"], capture_output=True)
            self.assertEqual(out.returncode, 2)

        # Permission rules match text: the command named in the prompt must be one that agent.sh allows.
        fake = self.tmp / "bin"
        fake.mkdir()
        pr_review.write(fake / "claude", '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n')
        os.chmod(fake / "claude", 0o755)
        out = self.tmp / "args.txt"
        env = {**os.environ, "PATH": str(fake) + os.pathsep + os.environ["PATH"]}
        env.pop("PR_REVIEW_CLAUDE_ARGS", None)
        subprocess.run([pr_review.review_bash(), (work / "runner" / "agent.sh").as_posix(), "prompt", "claude",
                        work.as_posix(), "p.md", out.as_posix()], env=env, check=True, capture_output=True)
        with self.subTest("agent.sh allows the git command in the prompt"):
            self.assertIn(f"Bash({script}:*)", out.read_text(encoding="utf-8").splitlines())


if __name__ == "__main__":
    unittest.main()
