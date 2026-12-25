# skills

Agent skills from Automation Machine, in the [Agent Skills](https://agentskills.io) format. This repository is also a plugin marketplace for Claude Code and Codex.

| Skill | What it does |
|---|---|
| [pr-review](plugins/pr-review/skills/pr-review/README.md) ([changelog](plugins/pr-review/skills/pr-review/CHANGELOG.md)) | Intent-aware review of a pull request or of local changes, in any Git repository |

## Requirements for pr-review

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
/plugin install pr-review@automation-machine
```

Update later with `claude plugin marketplace update automation-machine` and `claude plugin update pr-review@automation-machine`, then restart.

### Codex

```sh
codex plugin marketplace add automation-machine/skills
codex plugin add pr-review@automation-machine
```

Update the marketplace with `codex plugin marketplace upgrade automation-machine`.

### Copilot CLI, OpenCode and other agents

With the [skills CLI](https://github.com/vercel-labs/skills) (needs Node.js):

```sh
npx skills add automation-machine/skills --skill pr-review
```

Add `-g` to install for your user instead of the current project. For pr-review, prefer `-g`: a skill kept inside the repository under review can be changed by the pull request it reviews.

## Use

Start a new session in the repository you want to review, then invoke `/pr-review` (Claude Code, Copilot CLI, OpenCode) or `$pr-review` (Codex). A plugin install may list it under the plugin name, as `pr-review:pr-review`.

| To review | Invoke |
|---|---|
| Your local changes | `/pr-review` |
| A pull request | `/pr-review 123` |
| Against a specific base branch | `/pr-review --base develop` |

The base branch is detected from the remote's default branch, `main` or `master`. Pass `--base` when yours is named differently and there is no remote. All options are in the [pr-review README](plugins/pr-review/skills/pr-review/README.md).

## License

[MIT](LICENSE)
