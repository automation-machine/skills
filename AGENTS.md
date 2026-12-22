# AGENTS.md

This repository is a plugin marketplace of agent skills.

- Each skill lives in `plugins/<name>/skills/<name>/` and follows the Agent Skills format.
- A new plugin needs `plugins/<name>/.claude-plugin/plugin.json` and an entry in both `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`.
- Do not name the marketplace `agent-skills`; Claude Code reserves that name.
- Test pr-review with `python <file>` for each file in `plugins/pr-review/skills/pr-review/tests/`.
- Validate the marketplace with `claude plugin validate .`.
