# skills

Agent skills from Automation Machine, in the [Agent Skills](https://agentskills.io) format. This repository is also a plugin marketplace for Claude Code and Codex.

| Skill | What it does |
|---|---|
| [am-pr-review](plugins/am/skills/am-pr-review/README.md) ([changelog](plugins/am/skills/am-pr-review/CHANGELOG.md)) | Intent-aware review of a pull request or of local changes, in any Git repository |
| [am-intent-review](plugins/am/skills/am-intent-review/SKILL.md) | Only the intent review: does the change do what it claims, within its scope and the accepted decisions and rules? Needs am-pr-review |
| [am-code-review](plugins/am/skills/am-code-review/SKILL.md) | Only the code review. Needs am-pr-review |

Every skill name starts with `am-`, for Automation Machine, so that it cannot be mistaken for an agent's own skill of a similar name.

## Requirements

- Git and [Node.js](https://nodejs.org) 24.12 or newer
- At least one of Claude Code, Codex CLI, GitHub Copilot CLI or OpenCode 2, up to date and signed in (Claude Code is tested with 2.1.355 and newer)
- The [GitHub CLI](https://cli.github.com) (`gh`), only to review or post on a pull request
- On Windows, [Git for Windows](https://git-scm.com/downloads/win), for its Bash
- With Claude Code on Linux, `bubblewrap` and `socat` (`sudo apt-get install bubblewrap socat`). Without them the review still runs, but Claude cannot read Git history

Nothing here is installed for you. WSL counts as a machine of its own and needs all of it too. To check an agent before the first review, run this in the installed skill's directory; it makes one short call:

```sh
node scripts/pr_review.mts --check-agent claude
```

## Install

Pick one method. Installing the same skill twice makes it show up twice.

### Claude Code

```
/plugin marketplace add automation-machine/skills
/plugin install am@automation-machine
```

Update later with `claude plugin marketplace update automation-machine` and `claude plugin update am@automation-machine`, then restart.

### Codex

```sh
codex plugin marketplace add automation-machine/skills
codex plugin add am@automation-machine
```

Update the marketplace with `codex plugin marketplace upgrade automation-machine`.

### Any agent, with the skills CLI

The [skills CLI](https://github.com/vercel-labs/skills) (needs Node.js) installs one or more of the skills for Claude Code, Codex, Copilot CLI, OpenCode and other agents at once:

```sh
npx skills add automation-machine/skills -g                        # choose from a list
npx skills add automation-machine/skills -g --skill '*'            # all of them
npx skills add automation-machine/skills -g --skill am-pr-review  # one
```

`-g` installs for your user instead of the current project. Prefer it: a skill kept inside the repository under review can be changed by the pull request it reviews. am-intent-review and am-code-review work only with am-pr-review installed beside them. Update with `npx skills update -g`, and remove with `npx skills remove -g <name>`.

## Use

Start a new session in the repository you want to review, then invoke `/am-pr-review` (Claude Code, Copilot CLI, OpenCode) or `$am-pr-review` (Codex). A plugin install may list it under the plugin name, as `am:am-pr-review`.

| To review | Invoke |
|---|---|
| Your local changes | `/am-pr-review` |
| A pull request | `/am-pr-review 123` |
| Against a specific base branch | `/am-pr-review --base develop` |
| Only the intent, or only the code | `/am-intent-review 123` or `/am-code-review 123` |

The base branch is detected from the remote's default branch, `main` or `master`. Pass `--base` when yours is named differently and there is no remote. All options are in the [am-pr-review README](plugins/am/skills/am-pr-review/README.md).

## License

[MIT](LICENSE)
