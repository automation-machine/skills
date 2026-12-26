---
name: am-review-core
metadata:
  version: "2.4.0"
  category: Coding
compatibility: Requires Node.js 24.12+, git, and a signed-in agent CLI (an up-to-date Claude Code, Codex CLI, GitHub Copilot CLI or OpenCode 2). Pull requests also need gh. Claude Code on Linux and WSL also needs bubblewrap and socat; on Windows it needs Git for Windows. Needs network access.
description: The program behind the am review skills (am-pr-review, am-intent-review, am-code-review, am-judge). A library that those skills need installed beside them. Does nothing on its own, so do not use it for a review request; use one of those skills.
---

# am-review-core

This skill is the program that the am review skills start: am-pr-review (the full review, with a judge), am-intent-review, am-code-review and am-judge. Each of them is only a few lines that send the agent to `run.md` in this directory with its own arguments.

If you were asked to review something, use one of those skills. If none is installed, tell the user to install the one they want (`npx skills add automation-machine/skills` lists them).

- `run.md`: how to start a review, follow it and present its result.
- `README.md`: the design and every option.
- `scripts/pr_review.mts`: the program. `--help` lists its options.
