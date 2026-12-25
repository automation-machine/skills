## Output contract

The pipeline checks the JSON block against these rules and rejects an answer that breaks them. It reads nothing else, so do not use a findings or review tool.

{{FINDING_FORMAT}}

**Answer questions before asking them.** Look for the answer in `head/`, `base/`, `before/`, `sources/` and their history. Ask only about a fact that the work directory cannot settle, or a choice that only a human can make: intent, priorities, accepting a risk, or accepted sources that conflict.

**Coverage.** One entry for each of these checks, with exactly this ID: {{CHECKS}}, and one for `cross-artifact`. You may add checks from the repository's own checklists.

- `pass` or `finding`: you checked it.
- `not-applicable`: nothing to check for your part, also when the check belongs to the other reviewer.
- `not-checked`: it matters for this change, but you could not establish it; say what.

**Files.** Account for every path in `{{FILES}}` in exactly one list, spelled as it is there. `files_read` means that you read the file's whole change, not just its name or a search hit; read a long diff in parts, so that nothing is cut off. Otherwise use `files_not_read` with the reason. An honest reason is better than a wrong claim.

**Sources.** The documents you relied on, one exact repository path per entry. Files of the pipeline (`meta/`, `context.md`, `protocol.md`, `reference/`) are not sources.

**Missing context.** Documents that govern this change and that you needed but could not find, also not in `sources/`: name each one and what it would settle. Approvals, discussions and runtime state do not belong here. Judge the change on what you have. Only when a gap could hide a high or critical problem, also report a `question` with that impact, the concrete risk and what would settle it: when it is confirmed and the available information does not settle it, it holds the approval.
