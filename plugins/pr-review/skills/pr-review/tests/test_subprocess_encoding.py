"""Subprocess output stays predictable on Windows and Unix."""

import subprocess
import sys
import unittest
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import pr_review  # noqa: E402


class SubprocessEncoding(unittest.TestCase):
    def test_run_text_requests_utf8_explicitly(self):
        completed = subprocess.CompletedProcess(["dummy"], 0, stdout="✓", stderr="")
        with patch.object(pr_review.subprocess, "run", return_value=completed) as called:
            result = pr_review.run_text(["dummy"], timeout=3)
            self.assertEqual(result.stdout, "✓")

        called.assert_called_once_with(
            ["dummy"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=3
        )

    def test_run_decodes_utf8_output(self):
        output = pr_review.run([sys.executable, "-c", "import sys; sys.stdout.buffer.write(chr(248).encode('utf-8'))"])
        self.assertEqual(output, "ø")

    def test_run_replaces_invalid_utf8_output(self):
        output = pr_review.run([sys.executable, "-c", "import sys; sys.stdout.buffer.write(bytes([255]))"])
        self.assertEqual(output, "\ufffd")

    def test_run_handles_missing_stdout(self):
        completed = subprocess.CompletedProcess(["dummy"], 0, stdout=None, stderr=None)
        with patch.object(pr_review, "run_text", return_value=completed):
            self.assertEqual(pr_review.run(["dummy"]), "")


if __name__ == "__main__":
    unittest.main()
