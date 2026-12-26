---
name: am-pr-review
metadata:
  version: "2.3.0"
  category: Coding
compatibility: Requires Node.js 24.12+, git, and a signed-in agent CLI (an up-to-date Claude Code, Codex CLI, GitHub Copilot CLI or OpenCode 2). Pull requests also need gh. Claude Code on Linux and WSL also needs bubblewrap and socat; on Windows it needs Git for Windows. Needs network access.
description: Intent-aware review of a pull request or of local changes, with independent reviewers and a blinded judge, each in a fresh agent process. Checks intent, architecture, evidence and documentation alongside correctness, security and maintainability. Use when the user explicitly asks for /am-pr-review or $am-pr-review. With a PR number or URL it reviews that PR; without one it reviews the local working tree, including uncommitted changes, against the default branch.
---

# /am-pr-review

This skill starts a pipeline in which every stage is a new agent process: an intent reviewer, a code reviewer, a judge that tries to refute every finding, one rebuttal round, and a stage that settles open questions from the available information before any goes to the author. Fixed rules turn the result into a report, and a human decides what to merge. `README.md` next to this file explains the design and every option.

## Keep the review independent

This session may be the one that wrote the code. It only starts the pipeline and presents the result:

- Do not review the change yourself, and do not describe it to the pipeline. Pass only the user's arguments: no summary, no list of concerns, and no `--description` file unless the user wrote and named one.
- Do not add findings, or change, soften or strengthen the report. Give an observation of your own separately, as yours.

## Run it

Arguments: `$ARGUMENTS`. If that appears literally as `$ARGUMENTS`, take them from the user's message. Pass them on unchanged, and add `--agent <this CLI>` (`claude`, `codex`, `copilot` or `opencode`) unless the user chose an agent.

| The user asks for | Arguments |
|---|---|
| Review my changes | none: the branch and all uncommitted changes, against the default branch |
| Only what I committed | `--committed-only` |
| Another local branch | `--head <branch>` |
| A GitHub pull request | `<number>` or the PR URL |
| Another agent for one stage | `--intent-agent`, `--code-agent` or `--judge-agent <name>` |
| Only the intent review, or only the code review | `--only intent` or `--only code` (the am-intent-review and am-code-review skills do this) |
| Check another review's findings | `--external <file with that review>` |
| The pipeline's own code reviewer instead of Claude's `/code-review` | `--code-review own` |
| Fewer or more code reviewers for a very large change | `--max-parts <n>` (default 8; each one costs a full code review) |
| Lockfiles and generated files too | `--include-generated` |
| A faster review that always runs the code review too (more tokens) | `--parallel` |
| Test an agent before using it | `--check-agent <name>`: prints the result and starts no review |

The review takes several minutes. Start it in the background from the repository root, with the absolute path of the directory containing this file:

```bash
log=$(mktemp -t pr-review.XXXXXX); echo "$log"
nohup node "<skill-dir>/scripts/pr_review.mts" <arguments> < /dev/null > "$log" 2>&1 &
```

On Windows, use Git Bash, or start the same script in the background from PowerShell.

1. After a few seconds, find the line `WORKDIR <path>` in the log. Fetching a pull request comes first, so wait while there is no error. If the command ended without that line, report the error and stop.
2. Every 30 to 60 seconds, read the end of `<path>/status.txt` and say briefly which stage is running. After `temporary failure` the stage tries again by itself; do not restart the review.
3. The last line becomes `FINISHED`, `INCOMPLETE` or `FAILED` (`PREPARED` with `--prepare-only`). On `FAILED`, report the reason and the log. Otherwise read `<path>/report.md`. If a line says that a snapshot could not be deleted, tell the user which directory is left.

Repositories that the change refers to are read automatically, as temporary copies. When the report still names a missing source, tell the user; it can be given as `--context-source NAME=/absolute/repository@REF`. Do not guess its contents.

## Present the result

Present `report.md` once, as it is: first its answer to whether the change can be approved ("Can be approved: yes" or "no", with the remark; with `--only`, whether that one review passed), then the counts, and then what to fix and why, in the report's order. Do not add stage summaries or an account of the process.

- Keep an incomplete status, unverified serious concerns and limitations visible.
- A question for the author is one that the available information could not settle. Present each with its question, why it matters, the numbered options with pros and cons, the recommendation, and which information is missing. Leave out the folded detail unless the user asks.
- Point out sources that "Review context" marks as more restricted than the reviewed repository, or of unknown visibility, before a report is posted.
- Findings can be wrong, also those the judge has confirmed, whichever agent made them. Say so, and check each one against the code before you fix it or call it a defect.
- Give the local paths of `report.md` and `final.json`, which has everything else, such as rejected findings.

## Post it only after approval

Posting submits the whole report as one review comment. Show that exact report as the proposed comment and get approval first. Then post it without a new review:

```bash
node "<skill-dir>/scripts/pr_review.mts" --post-report "<workdir>/report.md" --approved-head "<reviewed SHA>"
```

An incomplete report is refused unless the user approved posting it as incomplete; then add `--allow-incomplete`. If the user approves only some findings, show that exact text and post it with the host's GitHub tools instead. The recommendation is advisory: approving the pull request is a separate action.

## If it cannot run

- **`node` is missing, or reports an unknown file extension `.mts` or a syntax error:** the pipeline needs Node.js 24.12 or newer. Tell the user; do not install it yourself.
- **Sandbox, network or permission errors:** report the failing step and the log, and point to "Headless and sandboxed hosts" in `README.md`. Do not work around a restriction.
- **An agent rejects an option as unknown or invalid:** its CLI is too old. Tell the user to update it.
- **No `gh`:** it is needed for pull requests and posting. `--head <ref>` reviews a local ref without it.
- **To test the setup:** `--agent mock` runs the whole pipeline without tokens.

Do not review the code yourself instead unless the user asks, and then say clearly that it is not the pipeline's review.
