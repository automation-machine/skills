#!/usr/bin/env python3
"""Canned agent answers, so the pipeline can be tested without a CLI or tokens.

Use with: pr_review.py --agent mock
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

if sys.argv[1] == "--built-in-review":
    print("Built-in review (mock)\n\n- src/app.py:2 [P1] Slicing drops one element too many when the list is short.")
    sys.exit(0)
prompt_path = Path(sys.argv[1])
prompt = prompt_path.read_text(encoding="utf-8")
stage = prompt_path.stem
# A format repair re-answers the same stage; the mock then answers correctly unless told not to.
repairing = stage.endswith('.repair')
if repairing:
    if os.environ.get('PR_REVIEW_MOCK_REPAIR_FAILS'):
        print('Mock repair: still no valid JSON.')
        sys.exit(0)
    stage = stage.removesuffix('.repair')

if 'Invoke the `mock-review` skill' in prompt and os.environ.get('PR_REVIEW_MOCK_NO_SKILL'):
    print('SKILL UNAVAILABLE')
    sys.exit(0)
if stage == os.environ.get('PR_REVIEW_MOCK_ERROR_OUTPUT_STAGE'):
    print('WARNING: sandbox setup\nError: failed to initialize client: Read-only file system (os error 30)')
    sys.exit(0)
if stage == os.environ.get('PR_REVIEW_MOCK_OVERLOADED_ONCE_STAGE'):
    marker = prompt_path.with_name(stage + '.overloaded')
    if not marker.exists():
        marker.touch()
        print('API Error: 529 Overloaded')
        sys.exit(1)
if stage == os.environ.get('PR_REVIEW_MOCK_FAIL_STAGE'):
    sys.exit(1)
if stage == os.environ.get('PR_REVIEW_MOCK_MALFORMED_STAGE'):
    print('{"findings": "invalid"}')
    sys.exit(0)


def file_list() -> str:
    """The list this reviewer must account for: the whole change, or its part of a large one."""
    match = re.search(r"every path in `([^`]+)`", prompt)
    return match.group(1) if match else 'meta/changed-files.txt'


def reply(obj: dict) -> None:
    if 'findings' in obj:
        workdir = Path(re.search(r"Work directory: `([^`]+)`", prompt).group(1))
        kinds = json.loads((workdir / 'meta' / 'discovery.json').read_text(encoding='utf-8'))['checks']
        obj.update(coverage=[{'check': k, 'status': 'pass', 'reason': 'Mock only.'} for k in kinds + ['cross-artifact']],
                   sources=[], missing_context=[], files_not_read=[],
                   files_read=(workdir / file_list()).read_text(encoding='utf-8').splitlines())
        if '# Stage: normalize' in prompt:
            obj['files_read'] = []  # another tool's review does not say what it read
        if stage == os.environ.get('PR_REVIEW_MOCK_OMIT_FILE_STAGE'):
            obj['files_read'].pop()
        if stage == os.environ.get('PR_REVIEW_MOCK_UNREAD_FILE_STAGE'):
            obj['files_not_read'] = [{'path': obj['files_read'].pop(), 'reason': 'Mock: generated file.'}]
        if stage == os.environ.get('PR_REVIEW_MOCK_BAD_COVERAGE_STAGE'):
            obj['coverage'] = [{'check': ['implementation'], 'status': 'pass', 'reason': 'Malformed identifier.'}]
        if stage == os.environ.get('PR_REVIEW_MOCK_OMIT_COVERAGE_STAGE'):
            obj['coverage'] = []
        if stage == os.environ.get('PR_REVIEW_MOCK_NOT_CHECKED_STAGE'):
            obj['coverage'][0].update(status='not-checked', reason='Mock skipped this check.')
        if os.environ.get('PR_REVIEW_MOCK_EMPTY'):
            obj['findings'] = []
        if stage == 'code' and os.environ.get('PR_REVIEW_MOCK_MAINTAINABILITY'):
            obj['findings'] = [finding(
                'C1', 'maintainability', 'maintainability', os.environ['PR_REVIEW_MOCK_MAINTAINABILITY'],
                'A third copy of retry classification requires coordinated maintenance.',
                evidence='Mock: changing a supported error classification requires matching edits in three callers.',
                resolution='Share classification while preserving each caller\'s retry policy.')]
        if stage == os.environ.get('PR_REVIEW_MOCK_BAD_FORMAT_STAGE') and not repairing:
            obj['findings'][0].update(type='conflict', impact='Prose instead of a level.')
            del obj['findings'][1]['claim']
            # An old-style decision: plain option strings and no reason. The repair must complete it, not drop it.
            for f in obj['findings']:
                if f.get('decision'):
                    f['decision']['options'] = [o['option'] for o in f['decision']['options']]
                    del f['decision']['reason']
                    break
        if os.environ.get('PR_REVIEW_MOCK_SOURCES'):
            obj['sources'] = json.loads(os.environ['PR_REVIEW_MOCK_SOURCES'])
        if os.environ.get('PR_REVIEW_MOCK_MISSING_CONTEXT'):
            obj['missing_context'] = ['Governing external specification unavailable.']
    print("Mock agent answer.\n\n```json\n" + json.dumps(obj, indent=2) + "\n```")


def first_changed_file() -> str | None:
    workdir = re.search(r"Work directory: `([^`]+)`", prompt).group(1)
    return next(iter((Path(workdir) / file_list()).read_text(encoding='utf-8').splitlines()), None)


def input_items() -> list:
    m = re.search(r"in `([^`]+\.json)`", prompt)
    return json.loads(Path(m.group(1)).read_text(encoding='utf-8'))["findings"] if m else []


def finding(fid, lens, ftype, impact, claim, **extra):
    base = {"id": fid, "lens": lens, "type": ftype, "impact": impact, "origin": "introduced",
            "file": first_changed_file(), "line_start": 1, "line_end": 3, "claim": claim,
            "evidence": "Mock evidence.", "source": {"path": None, "section": None, "kind": "none", "status": "none"},
            "needs_decision": False, "resolution": "Mock resolution."}
    base.update(extra)
    if base["needs_decision"] or base["type"] in ("broken-premise", "doc-conflict", "question"):
        base.setdefault("decision", {"question": "Which source should the change follow?",
                                     "options": [{"option": "Follow the decision record.",
                                                  "pros": "No document changes.", "cons": "Mock cost."},
                                                 {"option": "Update the decision record.",
                                                  "pros": "Mock benefit.", "cons": "Document churn."}],
                                     "recommended": 1,
                                     "reason": "The decision record is accepted and its premises hold."})
    return base


if stage == "intent":
    reply({"summary": "Mock intent review.",
           "acceptance_criteria": [{"id": "AC-1", "status": "met", "evidence": "Mock."},
                                   {"id": "AC-2", "status": "not-verifiable", "evidence": "No test found."}],
           "findings": [
               finding("I1", "evidence", "evidence-gap", "medium", "AC-2 has no test that would fail if it broke."),
               finding("I2", "architecture", os.environ.get("PR_REVIEW_MOCK_I2_TYPE", "scope"), "high",
                       "Adds an event replay mode that decision 007 and the requirement do not ask for.",
                       source={"path": "docs/decisions/007.md", "section": "Decision", "kind": "normative", "status": "accepted"}),
               finding("I3", "documentation", "doc-conflict", "medium", "README and decision 007 disagree on transport.",
                       file=None, line_start=None, line_end=None,
                       decision={"question": "Which transport should the README describe?",
                                 "options": [{"option": "Describe the decision's transport.", "pros": "Matches the accepted decision.",
                                              "cons": "README examples change."},
                                             {"option": "Amend the decision to match the README.", "pros": "No README change.",
                                              "cons": "Reopens an accepted decision."}],
                                 "recommended": None,
                                 "reason": "Mock: neither source shows which transport is deployed."})],
           "not_checked": ["Mock: runtime behavior was not executed."]})
elif re.fullmatch(r"code(-p\d+)?", stage):
    reply({"summary": "Mock code review.",
           "findings": [
               finding("C1", "correctness", "bug", "high", "Off-by-one drops the last item."),
               finding("C2", "correctness", "bug", "high", "Off-by-one drops the last item of the list.", line_start=2, line_end=2),
               finding("C3", "security", "bug", "critical", "Unvalidated path allows traversal."),
               finding("C4", "correctness", "bug", "low", "Redundant null check.")],
           "not_checked": []})
elif stage == "external":
    reply({"summary": "Mock normalized external review.",
           "findings": [finding("X1", "correctness", "bug", "medium", "External: error is swallowed.")],
           "not_checked": []})
elif stage.startswith("judge-gate"):
    verdict = os.environ.get("PR_REVIEW_MOCK_GATE_VERDICT", "refuted")
    reply({"verdicts": [{"id": item["id"], "verdict": verdict, "reason": f"Mock gate {verdict}.",
                         "how_verified": "read-code", "impact": item["impact"], "origin": item["origin"],
                         "missing_evidence": None} for item in input_items()]})
elif stage.startswith("judge-r1"):
    cycle = ["confirmed"] if os.environ.get("PR_REVIEW_MOCK_CONFIRM_ALL") else ["confirmed", "refuted", "uncertain"]
    reply({"verdicts": [{"id": item["id"], "verdict": cycle[i % len(cycle)], "reason": f"Mock {cycle[i % len(cycle)]}.",
                         "how_verified": "read-code", "impact": item["impact"], "origin": item["origin"],
                         "missing_evidence": "A failing test." if cycle[i % len(cycle)] == "uncertain" else None}
                        for i, item in enumerate(input_items())]})
elif stage.startswith("judge-r2"):
    reply({"verdicts": [{"id": item["id"], "verdict": "confirmed", "reason": "Mock: new evidence holds.",
                         "how_verified": "read-code", "impact": item["impact"], "origin": item["origin"],
                         "missing_evidence": None} for item in input_items()]})
elif stage == "judge-duplicates":
    same = [text for text in os.environ.get("PR_REVIEW_MOCK_SAME", "").split("|") if text]
    ids = [item["id"] for item in input_items() if any(text in item["claim"] for text in same)]
    reply({"groups": [{"id": "G1", "findings": ids, "reason": "Mock: one fix."}] if len(ids) > 1 else []})
elif stage.startswith("rebuttal"):
    items = input_items()
    reply({"responses": [{"id": item["id"], "action": "add-evidence" if i == 0 else "withdraw",
                          "evidence": "Mock: test X fails on input Y." if i == 0 else "Mock: cannot show it."}
                         for i, item in enumerate(items)]})
else:
    print("Mock agent: unknown stage " + stage)
