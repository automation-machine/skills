**Findings.** Each one is an object with these fields:

```json
{
  "id": "see the ID rule above",
  "lens": "see the lens rule above",
  "check": "the ID of the check that led to the finding: one from your list of checks, such as I102, or an artifact check, such as documentation; null when none did",
  "type": "bug | maintainability | violation | scope | evidence-gap | drift | broken-premise | doc-conflict | question",
  "impact": "critical | high | medium | low",
  "origin": "introduced | pre-existing",
  "file": "path/relative/to/repo or null",
  "line_start": 42,
  "line_end": 48,
  "claim": "One sentence: what is wrong.",
  "evidence": "What triggers it and what happens, or the clause it breaks.",
  "source": {"path": "governing document or null", "section": "section or null",
             "kind": "normative | descriptive | premise | none", "status": "accepted | proposed | superseded | unknown | none"},
  "needs_decision": false,
  "resolution": "What to change.",
  "decision": null
}
```

- `type`, `impact` and `origin` are exactly one of the listed values, as the protocol defines them.
- Lines are those in `head/`.
- Write `claim`, `evidence` and `resolution` for the author of the change: concise, enough to act on, and without repeating each other.

`decision` is needed when `needs_decision` is true or `type` is `question`, `doc-conflict` or `broken-premise`, and is otherwise `null`. Then `claim` says why it matters.

```json
"decision": {
  "question": "Should other repositories be read automatically?",
  "options": [
    {"option": "Yes, unless it is turned off.", "pros": "Reviewers see linked repositories.", "cons": "Every review uses the network."},
    {"option": "Only when asked for.", "pros": "No network use by surprise.", "cons": "Context is missed when it is forgotten."}
  ],
  "recommended": 1,
  "reason": "Missing context caused most incomplete reviews."
}
```

- `question`: about 20 plain words that end with `?`, understandable without having read the code.
- `options`: two or three realistic answers, each with all three fields in one sentence each. Include keeping it as it is when that is realistic.
- `recommended`: the number of the best option, or `null` when the evidence favors none.
- `reason`: why it is the best, or what would decide it.
