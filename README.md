# skills

Agent skills from Automation Machine, in the [Agent Skills](https://agentskills.io) format.

| Skill | What it does |
|---|---|
| [pr-review](plugins/pr-review/skills/pr-review/README.md) | Intent-aware review of pull requests and local changes |

## Install

Claude Code:

```
/plugin marketplace add automation-machine/skills
/plugin install pr-review@automation-machine
```

Codex:

```sh
codex plugin marketplace add automation-machine/skills
```

Then install `pr-review` from the plugin list.

Other agents, with the [skills CLI](https://github.com/vercel-labs/skills):

```sh
npx skills add automation-machine/skills
```
