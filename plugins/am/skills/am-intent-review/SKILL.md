---
name: am-intent-review
metadata:
  version: "2.4.0"
  category: Coding
compatibility: Requires the am-review-core skill installed beside this one, and everything that skill requires.
description: Intent review of a pull request or of local changes on its own, in a fresh agent process. Checks whether the change does what it claims, stays within its scope and keeps to the accepted decisions, specifications and rules. No judge checks the findings and no code review runs. Use when the user explicitly asks for /am-intent-review or $am-intent-review. With a PR number or URL it reviews that PR; without one it reviews the local working tree, including uncommitted changes, against the default branch.
---

# /am-intent-review

The intent review on its own: is this the right change? It checks intent, architecture, evidence and documentation in a new agent process. No judge runs, and no code review.

This skill has no program of its own. The program, and how to run it and present its result, are in the am-review-core skill, which must be installed beside this one.

1. Find `../am-review-core/run.md`, relative to the directory containing this file. If it is not there, tell the user to install am-review-core the same way as this skill (`npx skills add automation-machine/skills --skill am-review-core`, with `-g` for a user install), and stop.
2. Read that file and follow all of it.
3. Add `--only intent --no-judge` to the arguments. If the user asks for the findings to be verified too, leave out `--no-judge`.

The findings of this review are not verified, and the report says so. am-judge checks such a report afterwards, and am-pr-review runs both reviews with the judge.

Do not do the review yourself when am-review-core is missing or cannot run, unless the user asks; then say clearly that it is not this skill's review.
