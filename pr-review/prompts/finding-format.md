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

**Answer questions before asking them.** Before you raise a `question` or a decision, try to answer it yourself: read the relevant files in `head/`, `base/`, `before/` and `sources/`, and their history through `runner/git-ro.sh`. When the workspace answers it, do not ask: report what the answer shows, as a finding of the matching type if it reveals a problem, or nothing if it does not. Ask only:

- about a fact the workspace cannot settle, for example code in a repository with no snapshot. Say in `evidence` where you looked and what would settle it; the options are what to do about the uncertainty.
- for a choice only a human can make: intent, priorities, accepting a risk, or accepted sources that conflict.

When `needs_decision` is true or `type` is `question`, `doc-conflict` or `broken-premise`, a human must choose, and `decision` says what to choose:

```json
"decision": {
  "question": "Should automatic repository context stay on by default?",
  "options": [
    {"option": "Keep it on; --no-auto-context opts out.",
     "pros": "Reviewers see linked repositories without extra arguments.",
     "cons": "Every review fetches from the network."},
    {"option": "Make it opt-in with a flag.",
     "pros": "No network access unless asked for.",
     "cons": "Reviews miss linked context unless the user remembers the flag."}
  ],
  "recommended": 1,
  "reason": "Missing context caused most incomplete reviews, and the flag already covers offline use."
}
```

- `question`: the one question the human answers, in plain words, ending with `?`. Someone who has not read the code must understand it. Name the behavior or choice, not functions, line numbers or internal IDs. About 20 words at most.
- `options`: two or three realistic answers. `option` is a short sentence that says what happens if chosen; `pros` and `cons` give its main benefit and cost in one sentence each; all three are required. Include "keep it as it is" when that is a real option.
- `recommended`: the 1-based number of the option you recommend. Recommend one whenever the evidence, the governing documents or the risk favor it; use `null` only when they do not.
- `reason`: one or two sentences on why the recommended option wins, or, with `null`, why the evidence favors none and what would decide it.
- For a decision, `claim` is one sentence on why it matters (the risk or conflict), and `evidence` the supporting detail. For any other finding, `decision` is `null`.

- `type`, `impact` and `origin` take exactly one of the listed values. Choose the closest type: a contradiction between documents is `doc-conflict`, and an open question is `question`. Put explanations in `evidence` and `resolution`, never in `impact`.
- `claim` and `evidence` are non-empty strings. Line numbers refer to the file in `head/`.
- Write for the PR author: `claim` names the problem, `evidence` gives the concrete trigger and consequence (or violated clause), and `resolution` says what to change; a decision goes in `decision`. Keep these complementary and concise, with enough detail to act. Each field appears once in the author-facing report; verification history stays in the judge output. Report only supported issues; optional nits are not a quota.
