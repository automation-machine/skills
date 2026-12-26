# Stage: normalize another review

The file `{{INPUT}}` contains a code review produced by another tool (for example Claude Code's `/code-review`, a Codex review, or a human). Convert it into the finding format below, so it can be judged together with the other findings.

Rules:

- Convert faithfully. Do not add findings, drop findings, or strengthen or weaken their claims.
- Keep the original evidence and reasoning in `evidence`. If the original gives no evidence, write "No evidence given in the external review."
- Choose `type` and `impact` from the protocol's definitions. When the original's severity scale differs, map by consequence, not by label.
- Use lens `correctness` or `security` for behavioral defects. Preserve concrete maintenance-cost concerns as type and lens `maintainability`; preserve intent, architecture, evidence and documentation concerns under their corresponding lenses. Normalize only what the original review assessed; this does not establish coverage of additional checks.
- Keep the original's questions and decisions as questions. Do not answer, drop or retype them: the judge checks whether the workspace answers them.
- Build a decision only from the original. Take `question` and the options from its wording; when it names no options, use the choices its question implies, such as making the change or keeping it as it is. Take `pros`, `cons` and `reason` from its reasoning, and write "Not stated in the external review." for any it does not give. Set `recommended` only when the original recommends an option; otherwise use `null`.
- List a file in `files_read` only when the original says it was read. A finding in a file does not show that the whole change to it was read. Leave both lists empty otherwise.
- Use IDs `X1`, `X2`, ...
- Look up file paths and line numbers in `head/` where the original is vague.

End your answer with exactly one fenced JSON block:

```json
{
  "summary": "One sentence describing the external review.",
  "findings": [ /* finding objects, as specified below */ ],
  "coverage": [{"check": "cross-artifact", "status": "pass | finding | not-applicable | not-checked", "reason": "..."}],
  "sources": [{"path": "...", "revision": "base | head | before | external source name", "role": "...", "reason": "..."}],
  "files_read": [],
  "files_not_read": [],
  "missing_context": [],
  "not_checked": []
}
```

{{FINDING_FORMAT}}
