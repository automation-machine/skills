# Stage: settle open questions

A reviewer raised the questions and decisions below, and a judge confirmed that each one is real. Before any of them goes to the author of the change, settle what the available information can settle. The author should only get the questions that nothing in the workspace answers.

The questions are in `{{INPUT}}`. Each has the reviewer's `decision` (question, options, recommendation) and the judge's reason.

## For each question

1. Search for the answer yourself in `head/`, `base/`, `before/`, `sources/` and `meta/`, and in their history with `git-ro`: accepted decisions and specifications, repository rules and checklists, the description and commit messages, the code, its tests and its callers.
2. Choose one outcome:
   - `settled`: the available information shows which answer is right. An accepted, current rule or decision covers the case; a requirement, the code or its history shows what was intended; or the evidence makes every other option wrong. Give the answer, the evidence with its location, and whether the change must be altered to follow it.
   - `ask-author`: the workspace does not contain the information, or the answer is a preference, priority or trade-off that only the people responsible can choose. Say exactly which information is missing.

The reviewer's recommendation is a claim, not evidence. It settles a question only when it follows from evidence you checked yourself. Do not settle a question by taste, by what seems reasonable, or because one option is cheaper. When accepted documents contradict each other and nothing says which one governs, ask the author.

Do not add findings. Do not rewrite the questions. Settle each one on its own.

## Output

End your answer with exactly one fenced JSON block:

```json
{
  "settlements": [
    {
      "id": "S1",
      "outcome": "settled | ask-author",
      "option": "For settled: the 1-based number of the reviewer's option that is right, or null when the answer is none of them. Otherwise null.",
      "answer": "For settled: the answer in one or two plain sentences. Otherwise null.",
      "evidence": "For settled: the concrete evidence, with file and line or document and section. Otherwise null.",
      "change_needed": "For settled: true when the change must be altered to follow the answer, false when it is right as it is. Otherwise null.",
      "resolution": "For settled with change_needed true: what the author must change. Otherwise null.",
      "missing": "For ask-author: the information that would settle it, and who can give it. Otherwise null."
    }
  ]
}
```
