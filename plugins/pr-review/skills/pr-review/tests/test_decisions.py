"""Decision validation and rendering: python3 -m unittest discover -s <skill-dir>/tests -v"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import pr_review  # noqa: E402


class StageDiagnostics(unittest.TestCase):
    def test_blocked_prompt_read_is_visible_and_still_fails(self):
        message = "The environment’s execution policy blocked every attempt to read prompts/intent.md."
        self.assertEqual(pr_review.first_error_line(message), message)
        self.assertIsNone(pr_review.extract_json(message, "findings"))


def option(text, pros="A benefit.", cons="A cost."):
    return {"option": text, "pros": pros, "cons": cons}


def decision(**changes):
    d = {"question": "Should the flag stay on?", "options": [option("Keep it on."), option("Make it opt-in.")],
         "recommended": 1, "reason": "Most reviews need the context."}
    d.update(changes)
    return d


def finding(d):
    return {"type": "question", "impact": "medium", "claim": "It decides network access.", "evidence": "Detail.",
            "decision": d, "file": "a.py", "line_start": 1, "line_end": 2,
            "source": {"path": None, "section": None, "kind": "none", "status": "none"}}


class DecisionErrors(unittest.TestCase):
    def test_complete_decision_is_valid(self):
        self.assertEqual(pr_review.decision_errors(decision()), [])

    def test_no_recommendation_is_valid_with_a_reason(self):
        self.assertEqual(pr_review.decision_errors(decision(recommended=None)), [])

    def test_not_an_object(self):
        self.assertEqual(len(pr_review.decision_errors(None)), 1)

    def test_question_must_end_with_a_question_mark(self):
        self.assertIn("decision.question", pr_review.decision_errors(decision(question="Keep it on"))[0])

    def test_plain_option_strings_are_rejected(self):
        errors = pr_review.decision_errors(decision(options=["Keep it on.", "Make it opt-in."]))
        self.assertEqual(len(errors), 1)
        self.assertIn("pros and cons", errors[0])

    def test_each_option_needs_option_pros_and_cons(self):
        for key in ("option", "pros", "cons"):
            with self.subTest(missing=key):
                broken = option("Keep it on.")
                broken[key] = " "
                errors = pr_review.decision_errors(decision(options=[broken, option("Make it opt-in.")]))
                self.assertEqual(len(errors), 1)
                self.assertIn("decision.options", errors[0])

    def test_two_or_three_options(self):
        for options in ([option("Only one.")], [option(str(n)) for n in range(4)]):
            with self.subTest(count=len(options)):
                self.assertIn("decision.options", pr_review.decision_errors(decision(options=options))[0])

    def test_recommended_must_name_an_option(self):
        for recommended in (0, 3, "1"):
            with self.subTest(recommended=recommended):
                errors = pr_review.decision_errors(decision(recommended=recommended))
                self.assertIn("decision.recommended", errors[0])

    def test_reason_is_required(self):
        for reason in (None, "", "  "):
            with self.subTest(reason=reason):
                errors = pr_review.decision_errors(decision(reason=reason))
                self.assertEqual(len(errors), 1)
                self.assertIn("decision.reason", errors[0])


class RenderDecision(unittest.TestCase):
    def test_options_with_pros_cons_and_recommendation(self):
        text = pr_review.render_decision(finding(decision()), ["medium", "question"])
        self.assertIn("### Decide: Should the flag stay on?", text)
        self.assertIn("1. Keep it on. (recommended)", text)
        self.assertIn("2. Make it opt-in.\n", text)
        self.assertIn("   - Pros: A benefit.", text)
        self.assertIn("   - Cons: A cost.", text)
        self.assertIn("Recommendation: Most reviews need the context.", text)
        self.assertIn("<summary>Why this needs a decision</summary>", text)

    def test_no_recommendation(self):
        text = pr_review.render_decision(finding(decision(recommended=None, reason="Nothing favors either.")), ["medium"])
        self.assertNotIn("(recommended)", text)
        self.assertIn("No recommendation: Nothing favors either.", text)

    def test_legacy_string_options_still_render(self):
        legacy = {"question": "Keep it?", "options": ["Yes.", "No."], "recommended": 2}
        text = pr_review.render_decision(finding(legacy), ["medium"])
        self.assertIn("1. Yes.\n", text)
        self.assertIn("2. No. (recommended)", text)
        self.assertNotIn("Pros:", text)
        self.assertNotIn("Recommendation:", text)


if __name__ == "__main__":
    unittest.main()
