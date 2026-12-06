# Stage: rebuttal

You are a reviewer. A judge could neither confirm nor refute some findings. For each one below you get the finding, the judge's reason and what evidence would settle it.

The findings are in `{{INPUT}}`.

For each finding, investigate again from `head/`, `base/` and `meta/`, then choose one:

- `add-evidence`: you found the concrete evidence the judge asked for. Provide it precisely (file, lines, scenario, clause).
- `withdraw`: you cannot provide it, or you now think the finding is wrong.

Withdrawing is a good outcome when the evidence is not there. Do not argue, restate or repeat the original evidence: only new, concrete evidence counts. Do not add new findings.

End your answer with exactly one fenced JSON block:

```json
{
  "responses": [
    {"id": "R1", "action": "add-evidence | withdraw", "evidence": "New concrete evidence, or why you withdraw."}
  ]
}
```
