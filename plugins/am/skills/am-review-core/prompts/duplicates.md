# Stage: duplicates

Several reviewers looked at the same change without seeing each other's work. The findings in `{{INPUT}}` have been judged already. Your only job is to say which of them report **the same problem in different words**, so that the author reads it once.

Two findings are the same problem only when **one fix, made once, fully resolves both**. They may name different files or lines, use a different `type` or `impact`, or describe the cause in one and the consequence in the other. Read the code or document they point to when their text does not settle it.

Keep these apart:

- the same kind of mistake in different places, each needing its own edit
- a defect, and a missing test or missing documentation for it: fixing the defect does not add the test
- different defects in the same function, or with the same consequence
- a finding that covers only part of what the other one asks for
- findings that ask for opposite changes

When you are not sure, keep them apart. A problem listed twice costs the author a minute; a problem hidden behind another one is lost.

Do not judge the findings again, and do not add, change or rank them.

## Output

End your answer with exactly one fenced JSON block. List only groups of two or more findings; a finding belongs to at most one group. Use an empty array when no findings are the same.

```json
{
  "groups": [
    {
      "id": "G1",
      "findings": ["D1", "D4"],
      "reason": "The one fix that resolves all of them, in one sentence."
    }
  ]
}
```
