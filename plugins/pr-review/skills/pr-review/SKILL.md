---
name: pr-review
metadata:
  version: "1.13.0"
  category: Coding
description: Intent-aware review of a pull request or of local changes, with independent reviewers and a blinded judge, each in a fresh agent process. Checks intent, architecture, evidence and documentation alongside correctness, security and maintainability. Use when the user explicitly asks for /pr-review or $pr-review. With a PR number or URL it reviews that PR; without one it reviews the local working tree, including uncommitted changes, against the default branch.
---

# /pr-review

This skill starts a review pipeline in which every stage is a new agent process: an intent reviewer, a code reviewer, a judge that tries to refute every finding, and one rebuttal round. Intent review assesses wanted functionality, scope, decisions, evidence and documentation; code review assesses correctness, security and maintainability. The deterministic disposition rule uses model judgments as inputs; a human decides what to merge. The pipeline reviews documentation, proposals, infrastructure, implementation and mixed changes. `README.md` next to this file explains the design and every option.

## Keep the review independent

This session may be the one that wrote the code. It only starts the pipeline and presents the result:

- Do not review the change yourself, and do not describe it to the pipeline.
- Pass nothing from this conversation except the user's arguments. Do not write a description, summary or list of concerns, and do not create a `--description` file. Intent belongs in the repository (specs, acceptance criteria, commit messages) or in a description file the user wrote and names.
- Do not add findings to the result, change dispositions, or soften or strengthen the report. If you notice something the pipeline missed, say so separately as your own observation.

## Run it

Arguments: `$ARGUMENTS`. If that appears literally as `$ARGUMENTS`, take them from the user's message. Pass them through unchanged, and add `--agent <this CLI>` (`claude`, `codex` or `copilot`) unless the user chose an agent. An agent the user configured (see "Add an agent" in `README.md`) works the same way. Common requests:

| The user asks for | Arguments |
|---|---|
| Review my changes | none: the current branch plus staged, unstaged and untracked changes, against the default branch |
| Only what I committed | `--committed-only` |
| Another local branch | `--head <branch>` |
| A GitHub pull request | `<number>` or the PR URL |
| A different judge model | `--judge-agent codex` (or `claude`, `copilot`) |
| Check another review's findings (a `/review`, another review tool or a colleague) | `--external <file with that review>` |
| A very large change, with fewer or more code reviewers | `--max-parts <n>` (default 8; each one uses the tokens of a full code review) |
| Lockfiles and generated files too | `--include-generated` |
| The pipeline's own code reviewer instead of Claude's `/code-review` | `--code-review own` |
| Test an agent before using it | `--check-agent <name>`: prints the result and starts no review |
| A faster review that always runs the code review too (uses more tokens) | `--parallel` |

Run the review without posting. Posting submits the whole `report.md` as one review comment, so present that report as the proposed comment and obtain approval before any GitHub submission, following the host workspace's coordination rules. After approval, post the same report without rerunning reviewers:

```bash
python3 "<skill-dir>/scripts/pr_review.py" --post-report "<workdir>/report.md" --approved-head "<reviewed SHA>"
```

The posting command verifies the report hash, repository and live PR head. It refuses an incomplete report; add `--allow-incomplete` only when the user approved posting it with its incomplete headline (for example a confirmed intent problem that stopped the review). If the user approves only selected findings, present that exact subset separately and use the host's GitHub tools; never post the full report on subset approval.

On Windows, run the commands below in Git Bash (or start the same script in the background from PowerShell) and use `python` instead of `python3`: there `python3` is often only a Microsoft Store shortcut that prints a message and exits.

The review takes several minutes. Start it in the background from the repository root, with the absolute path of the directory containing this file:

```bash
log=$(mktemp -t pr-review.XXXXXX); echo "$log"
nohup python3 "<skill-dir>/scripts/pr_review.py" <arguments> > "$log" 2>&1 &
```

1. After a few seconds, read the log and find the line `WORKDIR <path>`. Lines starting with `[pr-review]` are progress and may come before it: a pull request is fetched first, so wait and read again while there is no error. If the command ended without a `WORKDIR` line, report the error in the log and stop.
2. Every 30 to 60 seconds, read the last lines of `<path>/status.txt` and tell the user briefly which stage is running. A line with `temporary failure` means that the stage waits and tries again by itself; do not restart the review. Preparing snapshots and referenced repositories can take a few minutes before the first reviewer starts. The last line becomes `FINISHED`, `INCOMPLETE` or `FAILED`. `--prepare-only` ends with `PREPARED` and starts no agents.
3. On `FINISHED` or `INCOMPLETE`, read `<path>/report.md`. Lead with incomplete status when present. On `FAILED`, report the reason and the log. If a `warning: could not delete snapshot` line comes before the last line, tell the user which directory is left.

Repositories that the change's description, commits or documents name are added as context automatically, as temporary snapshots in the work directory: a checkout beside the reviewed repository is snapshotted at its remote default branch, fetched into the snapshot without changing the checkout, and a repository of the same GitHub owner that is not checked out is cloned shallow into the snapshot. Both are deleted after the run. The report's "Review context" lists what was used, and marks a source more restricted than the reviewed repository (for example a private one); point that out before the report is posted. A public reviewed repository reads only public sources automatically when GitHub can be asked; otherwise local checkouts are read, the report says their visibility is unknown, and you check quotes before posting. When the report still names a missing governing source, tell the user; it can be supplied as `--context-source NAME=/absolute/repository@REF`, with a store supplied under its store name. Do not guess its contents.

## Present the result

Present `report.md` as the author-facing review: approval recommendation, finding counts, then what to fix and why, grouped by decisions needed, blockers, nonblocking issues and optional nits. Keep incomplete status, serious unverified concerns and limitations visible. Nits never block approval, and missing context alone does not make a review incomplete: reviewers judge with the evidence they have and raise a high-impact question when a gap could hide a serious problem. An approval with limitations says "Limitations apply"; present those limitations with it. Present each decision as the report does: the question to answer, why it matters in one sentence, and the numbered options with their pros and cons, and the recommendation with its reason. Leave the folded "Why this needs a decision" detail out unless the user asks. The recommendation is advisory; posting an approval is a separate action requiring the host workspace's approval workflow.

The report already contains the concise result. Present it once, without adding stage summaries, artifact-check tables or an audit narrative. Full coverage, sources, AC assessments and rejected findings stay in `final.json`. Give the paths to both files for local use; local artifact paths are not part of the proposed GitHub comment. Static review does not execute tests, builds or infrastructure. Missing specs alone is not a finding.

## If it cannot run

- **Sandbox or network errors**: report the failing stage and log. Preserve the read-only review boundary; use the host environment's approval mechanism only when an actual execution restriction requires it.
- **Headless or sandboxed host**: starting the pipeline needs `python3` from this directory, network access for `gh`, `git fetch` and `git clone` (referenced repositories; `--no-auto-context` turns this off), and write access to the work directory and the repository's `.git`. When a step is denied, report which one and point to "Headless and sandboxed hosts" in `README.md`. Do not work around the restriction.
- **No `gh`**: needed for PR review and posting. Local review can use `--head <existing-ref>` without switching the user's checkout.
- **Testing the setup**: `--agent mock` runs the whole pipeline with canned answers and no tokens.

Do not fall back to reviewing the code yourself unless the user asks, and then say clearly that it is not the pipeline's review.
