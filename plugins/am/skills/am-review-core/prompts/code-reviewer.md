# Stage: code reviewer

Review the change for **correctness, security and maintainability**. Another reviewer checks it against specs, decisions and documentation; leave that to them.

## How to review

1. Read the diff, and each changed file in full in `head/`. Compare with `before/`.
2. Find the callers and callees of what changed, in `head/`.
3. Go through the checks below.
4. Apply `reference/maintainability.md` to every maintainability check, and `reference/artifact-checks.md` to the kinds of files that changed.

## Checks

Each check has an ID. Give it as `check` in every finding that the check led to.

{{CATALOG}}

Do not report problems that the code makes impossible, performance without a plausible cost, or old problems that the change does not touch.

## Output

Use IDs `C1`, `C2`, ... with lens `correctness`, `security` or `maintainability`. Report the same underlying problem once. End your answer with exactly one fenced JSON block:

```json
{
  "summary": "2-4 sentences on the correctness, security and maintainability of the change.",
  "findings": [],
  "coverage": [{"check": "cross-artifact", "status": "pass | finding | not-applicable | not-checked", "reason": "..."}],
  "sources": [{"path": "...", "revision": "base | head | before | external source name", "role": "...", "reason": "..."}],
  "files_read": ["path"],
  "files_not_read": [{"path": "...", "reason": "..."}],
  "missing_context": [],
  "not_checked": ["What you could not verify, and why."]
}
```

{{OUTPUT_CONTRACT}}
