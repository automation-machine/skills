**Findings.** Each entry in `findings` is an object with these fields:

```json
{
  "id": "see the ID rule above",
  "lens": "see the lens rule above",
  "type": "bug | maintainability | violation | scope | evidence-gap | drift | broken-premise | doc-conflict | question",
  "impact": "critical | high | medium | low",
  "origin": "introduced | pre-existing",
  "file": "path/relative/to/repo or null",
  "line_start": 42,
  "line_end": 48,
  "claim": "One sentence: what is wrong.",
  "evidence": "The concrete scenario, clause or verification that supports the claim.",
  "source": {"path": "governing document or null", "section": "section or null",
             "kind": "normative | descriptive | premise | none", "status": "accepted | proposed | superseded | unknown | none"},
  "needs_decision": false,
  "resolution": "Suggested fix.",
  "decision": null
}
```

When `needs_decision` is true or `type` is `question`, `doc-conflict` or `broken-premise`, a human must choose, and `decision` says what to choose:

```json
"decision": {
  "question": "Should automatic repository context stay on by default?",
  "options": ["Keep it on; --no-auto-context opts out.", "Make it opt-in with a flag."],
  "recommended": 1
}
```

- `question`: the one question the human answers, in plain words, ending with `?`. Someone who has not read the code must understand it. Name the behavior or choice, not functions, line numbers or internal IDs. About 20 words at most.
- `options`: two or three realistic answers, each a short sentence that says what happens if chosen. Include "keep it as it is" when that is a real option.
- `recommended`: the 1-based number of the option you recommend, or `null` when the evidence does not favor one.
- For a decision, `claim` is one sentence on why it matters (the risk or conflict), and `evidence` the supporting detail. For any other finding, `decision` is `null`.

- `type`, `impact` and `origin` take exactly one of the listed values. Choose the closest type: a contradiction between documents is `doc-conflict`, and an open question is `question`. Put explanations in `evidence` and `resolution`, never in `impact`.
- `claim` and `evidence` are non-empty strings. Line numbers refer to the file in `head/`.
- Write for the PR author: `claim` names the problem, `evidence` gives the concrete trigger and consequence (or violated clause), and `resolution` says what to change; a decision goes in `decision`. Keep these complementary and concise, with enough detail to act. Each field appears once in the author-facing report; verification history stays in the judge output. Report only supported issues; optional nits are not a quota.
