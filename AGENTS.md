# AGENTS.md

This repository is a plugin marketplace of agent skills.

- Each skill lives in `plugins/am/skills/am-<name>/` and follows the Agent Skills format. `am` (Automation Machine) is the namespace: the plugin is named `am`, and every skill name starts with `am-`, because most agents have no plugin namespaces.
- A new plugin needs `plugins/<name>/.claude-plugin/plugin.json` and an entry in both `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`.
- Do not name the marketplace `agent-skills`; Claude Code reserves that name.
- The program is in am-review-core, a library skill. The review skills (am-pr-review, am-intent-review, am-code-review, am-judge) are only a `SKILL.md` that sends the agent to `am-review-core/run.md` with its own arguments. Keep code and prompts out of them, and give them the version of am-review-core.
- am-review-core is TypeScript that Node.js 24.12+ runs without a build. Use only syntax that Node can strip (no enums, namespaces or parameter properties), and no npm packages.
- Test it in `plugins/am/skills/am-review-core/` with `node --test "tests/*.test.mts"`.
- Its types are checked in `.github/workflows/test.yml`.
- Validate the marketplace with `claude plugin validate .`.
- Add an entry to `plugins/am/skills/am-review-core/CHANGELOG.md` with every new version.
