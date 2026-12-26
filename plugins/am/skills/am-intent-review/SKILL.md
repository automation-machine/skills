---
name: am-intent-review
metadata:
  version: "2.3.0"
  category: Coding
compatibility: Requires the am-pr-review skill installed beside this one, and everything that skill requires.
description: Intent review of a pull request or of local changes on its own. Checks whether the change does what it claims, stays within its scope and keeps to the accepted decisions, specifications and rules. A blinded judge checks every finding. Runs no code review. Use when the user explicitly asks for /am-intent-review or $am-intent-review. With a PR number or URL it reviews that PR; without one it reviews the local working tree, including uncommitted changes, against the default branch.
---

# /am-intent-review

This skill is the intent review of am-pr-review, run on its own: whether the change does what it claims, stays within its scope and keeps to the accepted decisions, specifications and rules. The judge, the rebuttal round and the stage that settles open questions run as in a full review. The code review does not run.

It has no program of its own. It starts the one in the am-pr-review skill, which must be installed beside this one.

1. Find `../am-pr-review/SKILL.md`, relative to the directory containing this file. If it is not there, tell the user to install am-pr-review the same way as this skill (`npx skills add automation-machine/skills --skill am-pr-review`, with `-g` for a user install), and stop.
2. Read that file and follow all of it: keeping the review independent, running it, presenting the result and posting. Its `<skill-dir>` is the am-pr-review directory, not this one.
3. Add `--only intent` to the arguments. Leave out arguments that belong to the code review.

## What is different in the result

- The headline answers for this review alone: "The intent review passed: yes" or "no", with the remark. It says that the code review was not run. Present it like that, and do not turn it into an answer to whether the change can be approved.
- `final.json` has `review_passed` for this review. Its `approvable` is always false, because one review alone does not approve a change.

Do not do the intent review yourself when am-pr-review is missing or cannot run, unless the user asks; then say clearly that it is not the pipeline's review.
