## Output contract

The pipeline validates your JSON block against these rules. An entry that breaks them makes the stage fail, so follow them exactly. Report findings only in that JSON block at the end of your answer, never through a findings or review tool: the pipeline reads nothing else.

**Answer questions before asking them.** Before you raise a `question` or a decision, try to answer it yourself: read the relevant files in `head/`, `base/`, `before/` and `sources/`, and their history through `runner/git-ro.sh`. When the workspace answers it, do not ask: report what the answer shows, as a finding of the matching type if it reveals a problem, or nothing if it does not. Ask only:

- about a fact the workspace cannot settle, for example code in a repository with no snapshot. Say in `evidence` where you looked and what would settle it; the options are what to do about the uncertainty.
- for a choice only a human can make: intent, priorities, accepting a risk, or accepted sources that conflict.

{{FINDING_FORMAT}}

**Coverage.** Give one entry for each activated artifact check, using these IDs exactly: {{CHECKS}}. Add one `cross-artifact` entry. You may add repository check IDs as extra entries. Use these statuses:

- `pass` or `finding`: you checked it.
- `not-applicable`: there is nothing to check for your lens. This includes a check that belongs to the other reviewer's lens; say so in `reason`.
- `not-checked`: only when the check falls within your lens, matters for this change, and you could not establish it. Say what you could not establish; it is reported as a limitation.

**Files.** Account for every path in `meta/changed-files.txt`, one path per line, exactly once and spelled as it is there (a name with control characters is written as a quoted JSON string).

- `files_read`: you read the file's whole change in this review. Do not infer it from the file name, the diffstat or a search hit. For a deleted, binary or purely renamed file, what the diff shows is enough.
- `files_not_read`: you did not read all of it. Give the reason, for example that it is a generated lockfile. It is reported as a limitation.

Read the diff in parts when it is long, so that no file is cut off. A path in neither list makes the review incomplete. An honest `files_not_read` entry is better than a wrong `files_read` entry.

**Sources.** List the governing documents you relied on, one entry per file. `path` is one exact repository-relative file path, with no globs, lists or `...`. `revision` is `base`, `head`, `before`, or the name of an external source from `meta/sources.json`. Pipeline files in the work directory (`meta/`, `context.md`, `protocol.md`, `reference/`) are inputs, not sources; do not list them.

**Missing context.** First look in `sources/`: `meta/sources.json` lists the other repositories already snapshotted for this review, including ones the change references. List governing documents that are still unavailable and that you needed for a specific check or finding, such as a linked repository with no snapshot. Name the document and what it would settle. Do not list:

- approval or sign-off status
- ticket or chat discussions
- runtime state

Missing context is reported as a limitation; it does not stop the review. Judge the change on the evidence you have, as an experienced reviewer would: most gaps leave your conclusions intact. When a gap could hide a high or critical problem in this change, also report a `question` finding with that impact, stating the concrete risk, where you looked and what would settle it. That finding holds approval until someone checks it, so do not raise one for low or medium risks.

Where approval matters, record it as an uncertainty in a finding (`question`, or `needs_decision: true`). Record unverified runtime behavior in `not_checked`.
