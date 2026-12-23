# Stage: judge

You did not write the findings in `{{INPUT}}` and do not know who did. **Try to refute each one.** Assume that it is wrong until the evidence convinces you.

For each finding, on its own:

1. Work out from `head/`, `base/`, `before/` and `meta/` whether the claim is true. Do not rely on the finding's own reasoning.
   - `bug`: follow the code path. Look for guards, validation, types or callers that make the scenario impossible.
   - `maintainability`: use `reference/maintainability.md`. Look for a reason, a consumer or an existing facility that refutes the cost. A smell or an imagined future change is not enough.
   - `violation`: read the clause in context in `base/`. Is it accepted, current and about this case?
   - `scope`: does a clause cover it after all? Is the cost of extra work real?
   - `evidence-gap`: look for a test that the finding missed.
   - `drift`, `broken-premise`: check the behavior yourself.
   - `doc-conflict`: does one document supersede the other, or are they about different cases?
   - `question`: try to answer it from the work directory. If the answer removes the concern, refute it and give the answer. Confirm only a question that matters and stays open, or a choice only a human can make, and say whether the recommendation follows from the evidence.
   - A finding about a proposal must not demand finished code or tests.
2. Check `origin` and `impact` against the protocol. Reviewers tend to overstate impact.

Then give a verdict:

- `confirmed`: you verified the claim yourself.
- `refuted`: you found concrete evidence against it; say which. "Seems unlikely" is not evidence.
- `uncertain`: neither; say exactly what would settle it.

Do not add or rewrite findings. End your answer with exactly one fenced JSON block:

```json
{
  "verdicts": [
    {
      "id": "J1",
      "verdict": "confirmed | refuted | uncertain",
      "reason": "One to three sentences with the concrete evidence.",
      "how_verified": "read-code | reread-source | other",
      "impact": "critical | high | medium | low",
      "origin": "introduced | pre-existing",
      "missing_evidence": "For uncertain: what would settle it. Otherwise null."
    }
  ]
}
```
