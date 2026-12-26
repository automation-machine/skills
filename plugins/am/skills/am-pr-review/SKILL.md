---
name: am-pr-review
metadata:
  version: "2.4.0"
  category: Coding
compatibility: Requires the am-review-core skill installed beside this one, and everything that skill requires.
description: Intent-aware review of a pull request or of local changes, with independent reviewers and a blinded judge, each in a fresh agent process. Checks intent, architecture, evidence and documentation alongside correctness, security and maintainability, and answers whether the change can be approved. Use when the user explicitly asks for /am-pr-review or $am-pr-review. With a PR number or URL it reviews that PR; without one it reviews the local working tree, including uncommitted changes, against the default branch.
---

# /am-pr-review

The full review: an intent reviewer, a code reviewer, a judge that tries to refute every finding, one rebuttal round, and a stage that settles open questions from the available information before any goes to the author. Every stage is a new agent process. Fixed rules turn the result into a report that answers whether the change can be approved, and a human decides what to merge.

This skill has no program of its own. The program, and how to run it and present its result, are in the am-review-core skill, which must be installed beside this one.

1. Find `../am-review-core/run.md`, relative to the directory containing this file. If it is not there, tell the user to install am-review-core the same way as this skill (`npx skills add automation-machine/skills --skill am-review-core`, with `-g` for a user install), and stop.
2. Read that file and follow all of it.
3. Add no arguments of your own: the full review is what the program does by default.

Do not do the review yourself when am-review-core is missing or cannot run, unless the user asks; then say clearly that it is not this skill's review.
