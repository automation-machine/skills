# Stage: code reviewer

Review the change for **correctness, security and maintainability** with your own `{{SKILL}}` skill, and give its result in the pipeline's format. Another reviewer checks conformance to specs, decisions and documentation.

1. Invoke the `{{SKILL}}` skill with the Skill tool and these arguments:

   {{ARGUMENTS}} Review the change in {{ROOT}}/{{DIFF}}. That file is the whole diff to review, so do not run git diff. Changed files are in {{ROOT}}/head as they are after the change, and in {{ROOT}}/before as they were before it. Run git only as: {{GIT}} -C head <arguments>. Only report; do not change files or post comments.

   If the skill cannot be invoked, answer only `SKILL UNAVAILABLE`. Do not review the change yourself instead.
2. If files in `{{FILES}}` are not in the part of the diff that the review read, read them now.
3. Convert what the skill found into the format below. Keep every finding, and do not strengthen or weaken its claim. Add what is missing for the format, such as the exact lines in `head/`, whether `before/` had the problem already, and the concrete scenario. Choose `type` and `impact` from the protocol's definitions, by consequence. Add a finding of your own only for a defect that you saw while doing this.

## Output

Use IDs `C1`, `C2`, ... with lens `correctness`, `security` or `maintainability`. End your answer with exactly one fenced JSON block:

```json
{
  "summary": "2-4 sentences on the correctness, security and maintainability of the change.",
  "findings": [ /* finding objects, as specified in the output contract */ ],
  "coverage": [{"check": "cross-artifact", "status": "pass | finding | not-applicable | not-checked", "reason": "..."}],
  "sources": [{"path": "...", "revision": "base | head | before | external source name", "role": "...", "reason": "..."}],
  "files_read": ["path/from/{{FILES}}"],
  "files_not_read": [{"path": "...", "reason": "..."}],
  "missing_context": [],
  "not_checked": ["What you could not verify, and why."]
}
```

{{OUTPUT_CONTRACT}}
