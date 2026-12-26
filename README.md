# skills

Agent skills from Automation Machine, in the [Agent Skills](https://agentskills.io) format. This repository is also a plugin marketplace for Claude Code and Codex.

| Skill | What it does |
|---|---|
| am-pr-review | The full review of a pull request or of local changes: intent review, code review and a judge that checks every finding. Answers whether the change can be approved |
| am-intent-review | Only the intent review: does the change do what it claims, within its scope and the accepted decisions and rules? Findings are not verified |
| am-code-review | Only the code review: correctness, security and maintainability. Findings are not verified |
| am-judge | Checks the findings of a review that already exists, from one of the two above or from another tool |
| am-review-core | The program that the four skills above start. A library: install it with them, and do not use it on its own |

Every skill name starts with `am-`, for Automation Machine, so that it cannot be mistaken for an agent's own skill of a similar name. The design and every option are in the [am-review-core README](plugins/am/skills/am-review-core/README.md) ([changelog](plugins/am/skills/am-review-core/CHANGELOG.md)).

## Requirements

- Git and [Node.js](https://nodejs.org) 24.12 or newer
- At least one of Claude Code, Codex CLI, GitHub Copilot CLI or OpenCode 2, up to date and signed in (Claude Code is tested with 2.1.355 and newer)
- The [GitHub CLI](https://cli.github.com) (`gh`), only to review or post on a pull request
- On Windows, [Git for Windows](https://git-scm.com/downloads/win), for its Bash
- With Claude Code on Linux, `bubblewrap` and `socat` (`sudo apt-get install bubblewrap socat`). Without them the review still runs, but Claude cannot read Git history

Nothing here is installed for you. WSL counts as a machine of its own and needs all of it too. To check an agent before the first review, run this in the installed am-review-core directory; it makes one short call:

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
npx skills add automation-machine/skills -g --skill '*'                                # all of them
npx skills add automation-machine/skills -g --skill am-intent-review am-review-core   # one, with the program
```

`-g` installs for your user instead of the current project. Prefer it: a skill kept inside the repository under review can be changed by the pull request it reviews. Every review skill needs am-review-core installed beside it. The skills format has no dependencies, so the installer does not add it for you; a skill that misses it says so. Update with `npx skills update -g`, and remove with `npx skills remove -g <name>`.

## Use

Start a new session in the repository you want to review, then invoke `/am-pr-review` (Claude Code, Copilot CLI, OpenCode) or `$am-pr-review` (Codex). A plugin install may list it under the plugin name, as `am:am-pr-review`.

| To review | Invoke |
|---|---|
| Your local changes | `/am-pr-review` |
| A pull request | `/am-pr-review 123` |
| Against a specific base branch | `/am-pr-review --base develop` |
| Only the intent, or only the code, without a judge | `/am-intent-review 123` or `/am-code-review 123` |
| Check a review you already have | `/am-judge 123 report.md` |

The base branch is detected from the remote's default branch, `main` or `master`. Pass `--base` when yours is named differently and there is no remote. All options are in the [am-review-core README](plugins/am/skills/am-review-core/README.md).

## License

[MIT](LICENSE)
