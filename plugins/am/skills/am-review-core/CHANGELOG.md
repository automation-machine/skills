# Changelog of the am review skills

What each version changes for those who use the skill. The first number goes up when something you have set up may stop working.

## 2.5.0 (2026-12-26)

- What each reviewer looks for is now a list of checks, one row with an ID each: `checks/intent.md` (17 checks, `I101` to `I403`) and `checks/code.md` (12 checks, `C101` to `C306`). The reviewers' prompts are built from these tables, so editing or deleting a row changes the review.
- `--skip-check ID` (repeatable) and `PR_REVIEW_SKIP_CHECKS` leave checks out of one review. An unknown ID is an error.
- A finding names the check that led to it. The report shows it beside the impact, as in `[medium, I402 drift]`, and `final.json` has it as `check`, with the active and skipped checks under `checks`.
- The wording of the checks is that of the earlier prompts, divided into rows. The maintainability checks moved from `reference/maintainability.md` into the code review's table.
- `--no-judge` is refused together with `--external`: a review given to be checked needs the judge.
- am-judge takes the review file out of the arguments, so `/am-judge 123 report.md` works as the README shows.
- With `--external`, `final.json` names the agent that converted that review, under `agents`.

## 2.4.0 (2026-12-26)

- The program moved to a skill of its own, am-review-core, which the review skills need installed beside them. am-pr-review is now a few lines that start it, and does what it did. Install am-review-core too (`npx skills add automation-machine/skills -g --skill '*'` installs everything); a workflow must use the path `plugins/am/skills/am-review-core`.
- am-intent-review and am-code-review no longer need am-pr-review, and run without a judge: the report lists the findings as not verified and gives no answer. `--no-judge` is the option behind it.
- New skill am-judge: checks the findings of a review that already exists, such as the report of one of those two, or another tool's review. `--only external --external FILE` is the option behind it.
- Fixed in the README: the row about limitations is part of the headline table again, and the workflow instructions name the first version that has the script at the path the example uses.

## 2.3.0 (2026-12-26)

- The skill is now named am-pr-review, in the plugin `am` (Automation Machine): invoke `/am-pr-review` or `$am-pr-review`. Remove an installed pr-review and install am-pr-review; a workflow must use the path `plugins/am/skills/am-pr-review`. The script, its options, the `PR_REVIEW_*` variables and `~/.config/pr-review` are unchanged.
- Two new skills run one review on its own, with the judge and the settle stage: am-intent-review and am-code-review. They start am-pr-review with `--only`, so it must be installed beside them.
- With `--only`, the headline answers for that review: "The intent review passed: yes" or "no", with the usual remark, and says that the other review was not run. Before, it was always "Can be approved: no. Only the intent review was run." `final.json` has the answer as `review_passed`; `approvable` stays false.

## 2.2.2 (2026-12-25)

- When a retry is not waited for because its wait would pass `--max-time`, the report no longer says that the limit stopped the stage; `status.txt` gives the stage's own failure.
- A stage that the review's time limit stops is reported as such also when the limit left it exactly as long as `--timeout`.
- Reviewers are no longer told that a serious question always holds the approval: a confirmed one does when the available information does not settle it.

## 2.2.1 (2026-12-25)

- An agent call gets 900 seconds and all calls together 1800, instead of 300 and 600. A review with DeepSeek at high effort could not finish within the earlier limits.
- A retry is not waited for when its wait would pass `--max-time`; before, a review could run a few minutes past the limit.
- A failure in the last second before the limit keeps its own reason in the report.

## 2.2.0 (2026-12-25)

- The headline answers "Can be approved: yes" or "Can be approved: no", followed by a remark. `final.json` has the answer alone as `approvable`.
- A confirmed question or decision is first investigated by a fresh agent. What the available information settles becomes an ordinary finding, or is listed as settled when nothing has to change. Only the rest goes to the author, with the missing information named.
- The code review is also skipped when the intent review confirms a serious breach of an accepted decision or rule, and when the intent review or its judge fails. `--parallel` still runs both.
- An agent call gets 300 seconds instead of 1800, and all calls together get 600 seconds. For slow models, high effort or large changes, raise `--timeout` and `--max-time` (or `PR_REVIEW_TIMEOUT` and `PR_REVIEW_MAX_TIME`); `--max-time 0` removes the overall limit.

## 2.1.1 (2026-12-25)

- The skill tells your agent that findings can be wrong, also confirmed ones, and to check each one against the code before fixing it.

## 2.1.0 (2026-12-25)

- OpenCode 2 works without setup: `--agent opencode`. Name a model with `PR_REVIEW_OPENCODE_MODEL`, for example `openrouter/z-ai/glm-5.3#high`; otherwise OpenCode uses its own default. If you had an agent file of your own named `opencode.json`, it still takes precedence.
- `--agent auto` also finds OpenCode, after Claude Code, Codex and Copilot.
- The report says so when an agent has no option for the effort you chose.

## 2.0.2 (2026-12-24)

- On Linux, a review with Claude no longer leaves empty files such as `~/.bash_profile` in your home directory. Bash skips `~/.profile` when that file is there, so programs in `~/.local/bin` could disappear from `PATH`. If you ran an earlier version on Linux and have an empty `~/.bash_profile` that you did not make, delete it.

## 2.0.1 (2026-12-24)

- State everything the skill needs, in `SKILL.md` and in the READMEs. `bubblewrap` and `socat` on Linux, and an up-to-date agent CLI, were easy to miss.

## 2.0.0 (2026-12-24)

Runs on Node.js instead of Python. Prompts, options and the report format are the same.

To upgrade:

- Install Node.js 24.12 or newer. Python is no longer needed.
- Replace `python3 …/pr_review.py` with `node …/pr_review.mts` in your own scripts and workflows. See the [workflow example](README.md#run-in-github-actions).
- Write option names in full; abbreviations such as `--par` are no longer accepted.
- In your own agent files, replace `{python}` with `{node}` and leave out `"git": "python"`.

Also changed:

- On Windows, a background process that an agent leaves behind may keep running after the review.
- Uncommitted changes can be reviewed also when your Git settings change how `git diff` looks.
- A wrong path for `--external` is reported before the review starts.

## 1.13.1 (2026-12-24)

- A malformed link in a document no longer stops the review.
- On Windows, `status.txt` keeps every line when stages run in parallel.

## 1.13.0 (2026-12-23)

- Agents are described in JSON files, so you can add your own. Test one with `--check-agent`.
- Claude reviews code with its own `/code-review`. Choose with `--code-review`.
- The pipeline needs no Bash, and runs from PowerShell too.

## 1.12.0 (2026-12-23)

- Findings that describe the same problem in different words are shown as one.

## 1.11.0 (2026-12-23)

- Claude reviewers are isolated from your settings and from files outside the review.
- Reviewers can use only Git options that are known to be harmless.

## 1.10.0 (2026-12-23)

- Lockfiles and generated files are left out, unless you add `--include-generated`.
- The code review of a large change is divided between several reviewers (`--max-parts`).

## 1.9.0 (2026-12-22)

- Agent calls that fail temporarily are tried again (`--retries`).

## 1.8.0 (2026-12-22)

- Reviewers must account for every changed file, and the report says which were not read.

## 1.7.2 to 1.7.4 (2026-12-22)

- Fix duplicate findings, agents that kept running after a timeout, and other defects.
- Say why an agent failed. A run in which nothing was reviewed fails.
- Add a guide to running reviews in GitHub Actions.
