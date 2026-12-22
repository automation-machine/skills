"""The README's Mermaid flows must match the code: python3 -m unittest discover -s <skill-dir>/tests -v

When one of these fails, update the diagram or the code so that they agree again.
"""

from __future__ import annotations

import itertools
import re
import sys
import unittest
from pathlib import Path

SKILL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL / "scripts"))
import pr_review  # noqa: E402

README = (SKILL / "README.md").read_text(encoding="utf-8")
SOURCE = (SKILL / "scripts" / "pr_review.py").read_text(encoding="utf-8")
PROMPTS = SKILL / "prompts"
BLOCKS = re.findall(r"```mermaid\n(.*?)```", README, re.S)

NODE = r'(\w+)(?:\["(.*?)"\]|\{"(.*?)"\}|\(\("(.*?)"\)\))?'
EDGE = re.compile(rf'^\s*{NODE}\s*(?:-->|-\.->)\s*(?:\|"?(.*?)"?\|\s*)?{NODE}\s*$')


def flow(marker: str) -> tuple[dict[str, str], dict[str, list[tuple[str, str]]]]:
    """Node labels and outgoing (edge label, target) of the Mermaid block containing `marker`."""
    block = next(b for b in BLOCKS if marker in b)
    labels, edges = {}, {}
    for line in block.splitlines()[1:]:
        m = EDGE.match(line.replace(" & ", " "))
        if not m:
            continue
        src, edge_label, dst = m.group(1), m.group(5), m.group(6)
        for node, label in ((src, next((l for l in m.group(2, 3, 4) if l), None)),
                            (dst, next((l for l in m.group(7, 8, 9) if l), None))):
            if label is not None:
                labels[node] = label
        edges.setdefault(src, []).append((edge_label or "", dst))
    return labels, edges


def words(text: str, vocabulary) -> set[str]:
    return {w for w in re.findall(r"[a-z_-]+", text) if w in vocabulary}


def alternatives(edge_label: str) -> set[str]:
    return {part.strip() for part in re.split(r",|\bor\b", edge_label) if part.strip()}


class DispositionFlow(unittest.TestCase):
    """Walk the disposition diagram for every finding shape and compare with disposition()."""

    labels, edges = flow('F["Judged finding"]')
    RESULTS = {"Kept in final.json": None, "Noted": "noted", "Noted as unverified": "noted",
               "Needs a human decision": "decision-needed", "Blocking": "blocking",
               "Should fix": "should-fix", "Optional": "optional"}

    def walk(self, f: dict) -> str | None:
        node = next(dst for _, dst in self.edges["F"])
        while node in self.edges:
            label = self.labels[node]
            if label == "Status":
                key = f["status"]
            elif label == "Origin":
                key = f["origin"]
            elif label == "Impact":
                key = f["impact"]
            else:  # the decision question
                asks = f["needs_decision"] or f["type"] in words(label, pr_review.TYPES)
                key = "yes" if asks else "no"
            node = next(dst for edge, dst in self.edges[node] if key in alternatives(edge))
        return self.RESULTS[self.labels[node].split("<br/>")[0]]

    def test_every_finding_shape(self):
        statuses = ["confirmed", "refuted", "uncertain", "withdrawn"]
        for status, ftype, needs, origin, impact in itertools.product(
                statuses, sorted(pr_review.TYPES), (False, True), sorted(pr_review.ORIGINS), pr_review.IMPACTS):
            f = {"status": status, "type": ftype, "needs_decision": needs, "origin": origin, "impact": impact}
            with self.subTest(**f):
                self.assertEqual(self.walk(f), pr_review.disposition(f))

    def test_decision_types_listed_exactly(self):
        node = next(n for n, l in self.labels.items() if "needs_decision" in l)
        self.assertEqual(words(self.labels[node], pr_review.TYPES), pr_review.DECISION_TYPES)


class MainFlow(unittest.TestCase):
    labels, edges = flow('I["Intent reviewer')

    def test_gate_condition_matches_wrong_change(self):
        gate = self.labels["G"]
        self.assertEqual(words(gate, pr_review.TYPES), pr_review.GATE_TYPES)
        stops = {impact for impact in pr_review.IMPACTS if pr_review.wrong_change(
            {"stage": "intent", "type": "scope", "impact": impact, "origin": "introduced"})}
        self.assertEqual(words(gate, pr_review.IMPACTS), stops)
        self.assertIn("introduced", gate)
        self.assertFalse(pr_review.wrong_change(
            {"stage": "intent", "type": "scope", "impact": "critical", "origin": "pre-existing"}))
        self.assertFalse(pr_review.wrong_change(
            {"stage": "code", "type": "scope", "impact": "critical", "origin": "introduced"}))

    def test_rebuttal_default_rounds(self):
        self.assertIn("--rounds 2 (default)", README)
        self.assertRegex(SOURCE, r'"--rounds", type=int, choices=\[1, 2\], default=2')

    def test_intent_findings_reach_the_judge(self):
        self.assertIn("J1", [dst for _, dst in self.edges["I"]])


class QuestionFlow(unittest.TestCase):
    labels, edges = flow('Search the workspace first')

    def test_decision_kinds_listed_exactly(self):
        node = next(n for n, l in self.labels.items() if l.startswith("Decision finding"))
        self.assertEqual(words(self.labels[node], pr_review.TYPES), pr_review.DECISION_TYPES)
        self.assertIn("needs_decision", self.labels[node])

    def test_answer_first_rule_is_for_reviewers_only(self):
        rule = "Answer questions before asking them."
        self.assertIn(rule, (PROMPTS / "reviewer-output.md").read_text(encoding="utf-8"))
        self.assertNotIn(rule, (PROMPTS / "finding-format.md").read_text(encoding="utf-8"))

    def test_conversion_and_repair_keep_questions(self):
        self.assertIn("Not stated in the external review.", (PROMPTS / "normalize.md").read_text(encoding="utf-8"))
        self.assertIn("Not stated in the external review.", README)
        self.assertIn("Never drop a question or decision", (PROMPTS / "repair.md").read_text(encoding="utf-8"))

    def test_report_layout(self):
        d = {"question": "Keep it?", "options": [{"option": "Yes.", "pros": "P.", "cons": "C."},
                                                 {"option": "No.", "pros": "P.", "cons": "C."}],
             "recommended": 1, "reason": "R."}
        text = pr_review.render_decision({"claim": "Why.", "evidence": "E.", "decision": d, "file": "a.py",
                                          "line_start": 1, "line_end": 1, "source": {}}, ["medium"])
        report_node = next(l for l in self.labels.values() if l.startswith("report.md"))
        for phrase in ("Decide:", "Recommendation:", "Why this needs a decision"):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, report_node)
                self.assertIn(phrase, text)


class Flags(unittest.TestCase):
    def test_every_flag_in_a_flow_exists(self):
        flags = set(re.findall(r"--[a-z][a-z-]+", "\n".join(BLOCKS)))
        self.assertTrue(flags)
        for flag in sorted(flags):
            with self.subTest(flag=flag):
                self.assertRegex(SOURCE, rf'add_argument\("{flag}"')
        self.assertRegex(SOURCE, r'"--code-review", choices=\[[^\]]*"builtin"')


if __name__ == "__main__":
    unittest.main()
