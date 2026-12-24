# AGENTS.md

This repository is a plugin marketplace of agent skills.

- Each skill lives in `plugins/<name>/skills/<name>/` and follows the Agent Skills format.
- A new plugin needs `plugins/<name>/.claude-plugin/plugin.json` and an entry in both `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`.
- Do not name the marketplace `agent-skills`; Claude Code reserves that name.
- pr-review is TypeScript that Node.js 24.12+ runs without a build. Use only syntax that Node can strip (no enums, namespaces or parameter properties), and no npm packages.
- Test it in `plugins/pr-review/skills/pr-review/` with `node --test "tests/*.test.mts"`.
- Its types are checked in `.github/workflows/test.yml`.
- Validate the marketplace with `claude plugin validate .`.
- Add an entry to `plugins/pr-review/skills/pr-review/CHANGELOG.md` with every new version of pr-review.
