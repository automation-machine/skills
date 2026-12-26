---
name: am-judge
metadata:
  version: "2.5.0"
  category: Coding
compatibility: Requires the am-review-core skill installed beside this one, and everything that skill requires.
description: Checks the findings of a review that already exists, of a pull request or of local changes. A judge in a fresh agent process tries to refute each finding against the code, without knowing who made it. Takes a file with the review, such as the report of am-intent-review or am-code-review, or another tool's review. Use when the user explicitly asks for /am-judge or $am-judge.
---

# /am-judge

The judge on its own: it takes a review that already exists and tries to refute each of its findings against the code, in new agent processes, without knowing who made them. No reviewer runs.

This skill has no program of its own. The program, and how to run it and present its result, are in the am-review-core skill, which must be installed beside this one.

1. Find `../am-review-core/run.md`, relative to the directory containing this file. If it is not there, tell the user to install am-review-core the same way as this skill (`npx skills add automation-machine/skills --skill am-review-core`, with `-g` for a user install), and stop.
2. Read that file and follow all of it.
3. Take the file that holds the review to check out of the user's arguments, and add `--only external --external <file>` with it. What is left of the arguments says which change the review is about, as for any review. The file is the `report.md` of am-intent-review or am-code-review, or a file with any other review. If the user gave the review as text, save it to a temporary file first and delete that file afterwards. If the user named no review, ask which one.

The change must be the one that the review is about: the same pull request, or the same local changes.

Do not do the review yourself when am-review-core is missing or cannot run, unless the user asks; then say clearly that it is not this skill's review.
