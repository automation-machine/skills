# am-review-core

The program behind the am review skills: am-pr-review (the full review), am-intent-review, am-code-review and am-judge. Each of those is a few lines that send the agent to [`run.md`](run.md) here with its own arguments; this document describes the full review, and the others are parts of it.

Intent-aware, static review of pull requests and local changes. Works with Claude Code, Codex CLI, GitHub Copilot CLI, OpenCode 2 and [agents you add](#add-an-agent).

An intent reviewer and a code reviewer run independently in fresh processes. A blinded judge checks findings, with at most one rebuttal round, and open questions are settled from the available information before any goes to the author. A deterministic rule derives dispositions from model judgments; reports remain advisory.

## What code review checks

The code reviewer assesses correctness, security and maintainability. Alongside bugs and regressions, it checks whether the change makes affected artifacts harder to understand, change, diagnose or test. The [maintainability rubric](reference/maintainability.md) defines six concrete checks and the required evidence.

A `maintainability` finding must connect an introduced or worsened structure to a maintenance task grounded in current needs, demonstrate its cost and suggest a proportionate improvement. Code smells and metrics alone are insufficient. Maintenance cost alone is low impact (optional) or medium impact (should fix when confirmed and introduced); behavioral defects and accepted-rule violations retain their existing types and impact criteria. The judge independently challenges the maintenance scenario and cost. Coverage records the scenarios assessed under the applicable artifact checks.

Where an agent has a code reviewer of its own that is used instead (see [Review engines](#review-engines-and-controls)), that reviewer applies its own checks, and this rubric is not established.

## What intent review checks

Intent review asks whether the proposed change delivers the accepted requirements, fits the governing decisions, has effective evidence and leaves the documentation accurate. A change can be internally correct while solving the wrong problem, exceeding its agreed scope or relying on an assumption that no longer holds. The code reviewer separately examines correctness, security and maintainability; the intent reviewer follows those issues when they result directly from an intent problem.

The reviewer applies four lenses:

| Lens | Questions and outcomes |
|---|---|
| Intent | For each acceptance criterion, is it `met`, `partly-met`, `not-met` or `not-verifiable`, and what evidence supports that status? Does the description match the diff? Behavior outside the agreed requirements is a `scope` finding; materially ambiguous criteria raise a `question`. |
| Architecture | Does the change conform to relevant accepted decisions (`violation`)? Do their underlying assumptions still hold (`broken-premise`)? Do governing documents disagree (`doc-conflict`)? A significant choice about dependencies, persistence, public interfaces or coupling may raise a `question` when no decision records it. |
| Evidence | Does each applicable criterion have proof that would detect its failure? Check assertions, negative and boundary cases, and tests removed, weakened or skipped while their requirement remains. Proposals need feasible planned verification; implementations need effective evidence. Missing or ineffective proof is an `evidence-gap`. |
| Documentation | Do descriptive claims agree with code or verified evidence? Check changed documents and relied-on documents outside the diff. A change that makes a document false introduces `drift`; an already false claim is pre-existing drift. Changed decision records should explain context, decision, consequences, premises and supersession. |

For example, if a criterion requires tenant isolation, a test that only checks a successful response may still pass after removing the tenant filter. The reviewer should name that concrete fault and explain why the assertions would miss it. Test tags, traceability entries and coverage percentages alone do not establish effective proof. This is static reasoning: the pipeline does not execute the mutation or the tests.

Requirements and decisions also receive scrutiny. If a specification would cause harm, or a decision appears outgrown, the reviewer requests a human decision with `needs_decision` rather than automatically demanding conformance. Findings need a source clause, concrete consequence or scenario; personal preferences do not establish defects. Missing specifications alone are a limitation: the reviewer uses available intent and identifies material questions without inventing requirements.

The lenses apply together across documents, specs, implementation, tests and deployment contracts, including their rollout order. Accepted target-branch context governs the assessment; proposed amendments are assessed against lifecycle and approval evidence. Archived or superseded material provides history rather than current obligations.

The judge independently challenges individual findings against repository evidence, including their origin and impact. Acceptance-criteria assessments remain the intent reviewer's assessment and are **not judged**; they are retained in `final.json`. The detailed review instructions are in the [intent reviewer prompt](prompts/intent-reviewer.md), [artifact checks](reference/artifact-checks.md) and [judge prompt](prompts/judge.md).

## How it works

```mermaid
flowchart TD
    P["Prepare snapshots: base/ · before/ · head/<br/>diff, discovered docs and specs, --context-source"] --> I["Intent reviewer<br/>is this the right change?"]
    I --> G{"Any introduced, high or critical<br/>scope, broken-premise or violation finding?"}
    I -->|"stage failed"| X
    G -->|yes| JG["Judge those findings first"]
    JG -->|"confirmed, and still introduced,<br/>high or critical"| X["Stop: resolve intent first<br/>code review and --external skipped,<br/>report incomplete"]
    JG -->|"no verdict: judge stage failed"| X
    G -->|no| K((" "))
    JG -->|otherwise| K
    K --> C["Code reviewer<br/>correctness, security, maintainability<br/>a large change: one reviewer per part, up to --max-parts<br/>by the agent's own reviewer where it has one"]
    K -.->|"only with --external FILE"| E["Another review you supply<br/>e.g. a /review or review bot comment,<br/>converted to findings"]
    I -->|"its other findings, even after a stop"| J1
    C & E --> J1["Judge, round 1: every finding not judged yet<br/>blinded, shuffled, tries to refute"]
    J1 -->|"uncertain, with --rounds 2 (default)"| R["Rebuttal by the finding's reviewer<br/>add evidence or withdraw"]
    JG -.->|"uncertain, with --rounds 2"| R
    R -->|new evidence| J2["Judge, round 2"]
    J1 -->|"confirmed or refuted; uncertain with --rounds 1;<br/>no verdict: unverified, not rebutted"| Q["Settle open questions: a fresh agent looks for<br/>the answer in the available information"] --> S["Compare the findings of different reviewers:<br/>which are one problem in different words?"] --> Y["Synthesis, in code<br/>dispositions · dedupe · coverage check<br/>a failed stage or missing cited source:<br/>report incomplete"]
    R -->|"withdrawn, or no answer"| Q
    J2 --> Q
    X --> Q
    Y --> O["report.md and final.json<br/>complete, or incomplete with reasons"]
```

Every box is a separate agent process with a fresh context, except Prepare and Synthesis, which run in code. The settle stage runs only when confirmed questions or decisions are left, and the comparison only when findings from different reviewers are left that could be the same. Every answer is validated, with at most one format-only repair. By default, the code review runs only when the intent review went well. A confirmed, introduced, high or critical `scope`, `broken-premise` or `violation` finding stops the pipeline before code review and leaves the report incomplete. So does an intent review that fails, or a judge that fails on a finding that could stop the review, each after its [retries](#review-engines-and-controls): run the review again once the cause is fixed. The code review was not paid for; the new run repeats the stages before it. A finding the judge refutes or leaves uncertain does not stop it. Stopping on a violation means code defects surface only in the next review, after the author has fixed the code or amended the decision. `--parallel` starts both reviewers at once instead: faster, but the code review is always paid for. A merged PR is reviewed against its base as it was at the merge.

```mermaid
flowchart LR
    F["Judged finding"] --> St{"Status"}
    St -->|refuted or withdrawn| K["Kept in final.json<br/>for evaluation"]
    St -->|uncertain| UV["Noted as unverified<br/>high or critical holds approval"]
    St -->|confirmed| D{"needs_decision, or<br/>broken-premise, doc-conflict, question?"}
    D -->|yes| Se{"Settled from the<br/>available information?"}
    Se -->|not settled| H["Question for the author<br/>holds approval"]
    Se -->|no change needed| SN["Settled<br/>shown as a remark"]
    Se -->|change needed| Or
    D -->|no| Or{"Origin"}
    Or -->|pre-existing| N["Noted"]
    Or -->|introduced| Im{"Impact"}
    Im -->|critical or high| B["Blocking"]
    Im -->|medium| SF["Should fix"]
    Im -->|low| OP["Optional"]
```

The disposition rule is `disposition()` in `scripts/findings.mts`. The diagrams in this section are kept in step with the code: `tests/readme.test.mts` walks the disposition diagram for every finding shape and checks the gate, the decision kinds, the flags and the report layout against the code, so a change to either fails the tests until both agree.

### Open questions and decisions

A question reaches the author only when the review workspace cannot answer it. Both the reviewer and the judge first try to answer it from the snapshots, and a question that survives is presented as a decision with options, trade-offs and a recommendation.

```mermaid
flowchart TD
    U["Intent or code reviewer has an uncertainty<br/>or a choice to raise"] --> L["Search the workspace first<br/>head/ · base/ · before/ · sources/<br/>and their git history"]
    L -->|answered: shows a problem| T["Report a finding of the matching type<br/>bug, violation, drift, ..."]
    L -->|answered: no problem| D0["Drop it"]
    L -->|"fact the workspace cannot settle,<br/>or a choice only a human can make"| Q["Decision finding: question, doc-conflict,<br/>broken-premise or needs_decision<br/>decision: question · 2-3 options with pros and cons<br/>· recommended option or null · reason"]
    X["Question in an --external or built-in review"] -->|"converted as it is, never answered;<br/>missing pros, cons or reason:<br/>Not stated in the external review."| Q
    Q --> V{"Answer passes<br/>validation?"}
    V -->|"no JSON block"| FL["Stage failed<br/>review incomplete"]
    V -->|"JSON breaks the format"| RP["One format-only repair by the same agent<br/>completes the decision from its own reasoning,<br/>never drops a question"]
    RP -->|still invalid| FL
    RP -->|valid| J
    V -->|yes| J["Judge tries to answer it<br/>from the workspace"]
    J -->|workspace answers it| RF["Refuted, with the answer and its location<br/>kept in final.json only"]
    J -->|"stays open, or a human choice"| SE["Settle stage: a fresh agent looks for the answer<br/>in the available information"]
    SE -->|"settled: the change must follow the answer"| FX["Ordinary finding with the answer<br/>blocking, should fix or optional by impact"]
    SE -->|"settled: the change is right as it is"| OK["Settled question<br/>a remark, approval not held"]
    SE -->|"information missing, a choice only the people<br/>responsible can make, or the stage failed"| CF["Question for the author<br/>Can be approved: no"]
    J -->|"no verdict: judge stage failed"| UN
    J -->|uncertain| RB["Rebuttal, then judge round 2"]
    RB -->|confirmed| SE
    RB -->|refuted or withdrawn| RF
    RB -->|"still uncertain, or no answer"| UN["Noted as unverified<br/>high or critical holds approval:<br/>verify the serious concern"]
    CF --> R["report.md: Decide: question?<br/>numbered options with pros and cons<br/>Recommendation: reason<br/>evidence folded under Why this needs a decision"]
```

The rules are in the [reviewer output contract](prompts/reviewer-output.md) (answer before asking), [finding format](prompts/finding-format.md) (the decision fields), [normalize](prompts/normalize.md) and [repair](prompts/repair.md) (keeping questions intact), the [judge prompt](prompts/judge.md) (answering the question before confirming it), `decisionErrors()` in `scripts/contract.mts` (validation) and `renderDecision()` in `scripts/report.mts` (report layout).


## What is checked

What each reviewer looks for is a list of checks, one row each, with an ID that is never reused:

| Review | Checks | IDs |
|---|---|---|
| Intent | [`checks/intent.md`](checks/intent.md) | `I1xx` intent, `I2xx` architecture, `I3xx` evidence, `I4xx` documentation |
| Code | [`checks/code.md`](checks/code.md) | `C1xx` correctness, `C2xx` security, `C3xx` maintainability |

The reviewers' prompts are built from these tables, so the tables are what is checked: edit a row to change a check, and delete it to remove the check. `--skip-check ID` (repeatable) or `PR_REVIEW_SKIP_CHECKS` (comma-separated) leaves checks out of one review, and `final.json` lists the active and the skipped ones under `checks`.

Each finding names the check that led to it: one from these tables, or an artifact check such as `documentation`. The report shows it beside the impact, as in `[medium, I402 drift]`, so that it can be seen which checks find real problems and which mostly find refuted ones. A finding from another tool's review, or from an agent's own code reviewer such as Claude's `/code-review`, names no check: those do not work from the tables.

Besides these, the kinds of files that changed activate the [artifact checks](reference/artifact-checks.md), which each reviewer must account for.

## Install and run

Install from the [marketplace](../../../../README.md#install) or with the skills CLI described there, or copy this folder and the skills you want into your personal skills directory and link them where each CLI looks for skills. From the repository root:

```sh
cp -r plugins/am/skills/am-* ~/.agents/skills/                    # Codex reads ~/.agents/skills
for s in ~/.agents/skills/am-*; do ln -s "$s" ~/.claude/skills/; done   # Claude Code
```

The skills live in your personal directory, not in the repository under review, so a pull request cannot change the reviewer's own instructions. Below, `<skill-dir>` is the installed directory, for example `~/.agents/skills/am-review-core`. A plugin install puts it under the CLI's plugin cache instead. Start a new CLI session if the skill is not discovered.

```sh
node <skill-dir>/scripts/pr_review.mts --help
```

From a repository, invoke `/am-pr-review` (Claude Code, Copilot CLI, OpenCode), `$am-pr-review` (Codex), or run the script:

```sh
node <skill-dir>/scripts/pr_review.mts 123 --agent codex
node <skill-dir>/scripts/pr_review.mts 123 --external other-review.txt   # also judge another review's findings
node <skill-dir>/scripts/pr_review.mts 123 --parallel   # both reviewers at once: faster, more tokens
node <skill-dir>/scripts/pr_review.mts --base main --committed-only
node <skill-dir>/scripts/pr_review.mts --head feature --base main
node <skill-dir>/scripts/pr_review.mts --prepare-only --base main
node <skill-dir>/scripts/pr_review.mts --agent mock --base main
```

Without a PR or `--head`, local review includes staged, unstaged and untracked changes. Ignored files are not included. Local refs are used as supplied; refresh them before review when current upstream context is needed. PR mode fetches the target and head, checks their initial consistency, and rechecks the live head before writing the report. For a merged pull request, the base is the target branch as it was at the merge (the merge commit's first parent), because the current tip already contains the change and any later fixes. Pass `--base` to override. Fetches do not import remote tags.

Requirements: Node.js 24.12 or newer, Git, and one authenticated, up-to-date agent CLI. Claude Code also needs `bubblewrap` and `socat` on Linux and in WSL, and Git for Windows on Windows. The scripts are TypeScript that Node runs as it is, so there is nothing to build and no npm package to install. The pipeline runs from Bash and PowerShell alike; `gh` is also needed for PRs and posting. `--agent mock` exercises mechanics with canned findings, not a real review.

## Discovering governing context

No repository context maps are required. Discovery starts from target-branch entry points, follows local Markdown links, and inventories text documentation wherever it lives. Repository review checklists (`.agents/instructions/global/61-review.md`, `global/62-review-artifacts.md` and `local/61-review.md`) are always listed first from the target branch, and reviewers must apply them; a pull request cannot change them for its own review. It ranks linked documents and matches affected paths and identifiers, including documents outside the diff that may become stale. The full searchable inventory has no 400-file cutoff. Large documents and unsafe symlinks are disclosed as unread rather than silently interpreted.

OpenSpec is recognized under `openspec/specs/` and active `openspec/changes/`, including nested project roots. Archived directories are excluded from current obligations. Superseded ADRs are historical context only. Missing specs alone is a limitation, not a defect.

Each changed artifact can activate several checks: documentation, proposals, specifications, infrastructure, implementation, tests and governance. Reviewers also check agreement between artifacts. Proposal reviews assess planned proof; implementation reviews assess effective evidence. Repository review checklists, lifecycle and approval rules take precedence over generic criteria. See [artifact checks](reference/artifact-checks.md).

### Referenced repositories

A reviewer who meets a reference to another repository opens it rather than stopping. Before the reviewers start, the pipeline therefore looks for repositories named in the PR description, commit messages, selected governing documents and changed documents, and snapshots up to five of them under `sources/`. Repositories the change itself names (in its description, commits or changed documents) and configured OpenSpec stores rank first, by mentions; repositories that governing documents merely mention fill the remaining places. Code diffs are not counted: hyphenated identifiers such as `docker-compose` are not repository references. Names must contain `-`, `_` or a digit (for a repository that is not checked out, `-` or `_`), so plain words such as `docs` or `private` do not match either.

Every snapshot is temporary: it lives in the work directory and is deleted with the other snapshots after the run (unless `--keep-snapshots`). Your workspace and checkouts are never changed.

Because the PR's own text selects the candidates, only repositories of the reviewed repository's owner are read: the owner of its remote (`--remote`, default `origin`), with SSH and HTTPS forms of one GitHub owner treated as equal. A checkout whose `origin` belongs to another owner, such as a private notes repository, is never read, and without a remote to compare with no repository is added automatically.

A report may be posted on the reviewed repository, so on GitHub each source's visibility is compared with the reviewed repository's (public, then internal, then private). A source more restricted than the reviewed repository is marked in "Review context" ("private repository, check quotes before posting") and in `meta/sources.json` (`visibility`). For a public reviewed repository, internal and private sources are not read automatically; they are listed as unread, and `--context-source` can still add one. If GitHub cannot be asked, or does not return the reviewed repository, sources are read as for a non-public repository and "Review context" says visibility is unknown. Names the change gives that could not be looked up are a limitation.

- **Local checkout.** A git checkout of the same owner beside the reviewed repository (beside the canonical checkout when reviewing a worktree), or under the directories in `PR_REVIEW_CONTEXT_ROOTS` (path-separated), with the mentioned name. The snapshot borrows the checkout's objects read-only, and the remote's default branch (resolved with `git ls-remote --symref`) is fetched into the snapshot, not into the checkout. Its refs, branches and working tree stay as they were. If the fetch fails, the checkout's last fetched `origin/HEAD`, `origin/main` or `origin/master` is used, never a local branch, and "Review context" names the ref. The snapshot keeps only that ref (for example `origin/main`), not the checkout's local branches.
- **Not checked out.** When the reviewed repository's remote is on GitHub, each mentioned name is looked up directly as a repository of the same owner (`gh api graphql`, 100 names per query, best ranked first). Listing the owner's repositories instead would stop at `gh repo list`'s 1,000-repository cap and silently miss the rest of a large organization. Only names joined with `-` or `_` are looked up; numbers, commit IDs, keys such as `PROJ-6100` or `ADR-059`, and the owner's own name (part of every GitHub URL) are not. Lookups stop once no unchecked name can still take one of the five places, or after 500 names; names the change gives that are left unchecked at that limit are a limitation. A name that is not a repository is ignored. A found one is cloned into the snapshot, using the reviewed repository's remote URL style. The clone is shallow (`--depth 1`) rather than blobless, because reviewers run without network access and a blobless snapshot would fetch file contents while they read it. The current tree is complete; older history is not included.

Network steps never prompt (`GIT_TERMINAL_PROMPT=0`, and SSH runs with `BatchMode=yes` unless `GIT_SSH_COMMAND` is set). They share one time budget of 150 seconds (`PR_REVIEW_CONTEXT_TIMEOUT`), so slow remotes cannot stall the review. Each step gets what is left, and once the budget is spent the remaining repositories are skipped.

A repository the change names that could not be read (a failed snapshot, the spent budget, or the five-repository limit) is a limitation, so an approval says "Limitations apply". One that only governing documents mention is listed under "Review context" instead. The report names the repository but not the error, which can contain local paths; the raw errors are in `final.json` as `context_errors`. Credentials embedded in remote URLs (`https://user:token@…`) are removed before any URL or error is recorded, and from each clone's `origin`. "Review context" likewise shows each read repository's name, ref and commit only; the local path stays in `meta/sources.json`, so a posted report does not reveal the workspace layout.

An OpenSpec store or reference named in `openspec/config.yaml` is selected the same way when a repository of that name exists. Each automatic source is recorded in `meta/sources.json` with `"auto": true`, its ref and commit, and appears under "Review context" in the report. `--no-auto-context` disables this; an explicit `--context-source` always wins for its name.

Other external links are inventoried, not fetched or executed. Supply a repository at an explicit revision:

```sh
node <skill-dir>/scripts/pr_review.mts 123 --context-source billing=/absolute/billing-service@origin/main
```

The revision resolves to a commit and is copied under `sources/`; `final.json` records its identity. For OpenSpec store-only projects, supply the configured store name. Store routing follows OpenSpec's own root resolution: a `store:` line in `openspec/config.yaml` (or the `config.yml` alias) applies only when that `openspec/` directory has neither `specs/` nor `changes/`, even an archive-only one; otherwise OpenSpec uses the project's own folders and ignores the line. A missing store that applies makes the review incomplete. Stores listed under `references:` are read-only upstream context: a missing one is reported as a warning and does not block the review. Other unavailable governing links are recorded by the reviewers in `missing_context` and reported as limitations. Machine-wide default stores are never selected implicitly. Context selection and source status still require judgment: filenames and document agreement are not proof of correctness or approval.

## Large changes

**Generated files are left out.** Lockfiles (such as `package-lock.json`, `uv.lock` and `go.sum`) and files that the target branch marks `linguist-generated` in `.gitattributes` are not reviewed. The report names up to ten of each kind, `final.json` lists them all under `generated_files`, and reviewers can still look at them in `meta/diff-generated.patch`. Only the target branch's `.gitattributes` counts, so a pull request cannot exempt its own files. Other files that look generated, such as `*.min.js`, are reviewed unless they are marked, because they can contain code that runs. A lockfile decides which dependencies get installed, so leaving one out is a limitation: an approval then says "Limitations apply". Mark it `linguist-generated` in the target branch to accept that without the limitation, or `-linguist-generated` to keep it in the review, or pass `--include-generated` to review everything. A change of generated files alone is reviewed as usual.

**A large diff is divided.** One code reviewer reads up to about 150,000 characters of diff (roughly 3,500 lines) or 40 files. A larger change is divided between several code reviewers, in path order so that neighbouring files stay together, with at most four running at once. Each one has the whole change in `head/`, accounts for its own files, and is told to check what crosses into other parts. The findings are then judged together. The intent reviewer always reviews the whole change. Codex's built-in review (`--code-review builtin`) is not divided.

**Limits.** Each part uses the tokens of a full code review. `--max-parts` (default 8, or `PR_REVIEW_MAX_PARTS`) caps the number; 1 turns dividing off. When the cap makes the parts larger than recommended, or one file alone is that large, the report lists it as a limitation. Problems that span parts are easier to miss, so a smaller pull request still gets a better review. `--prepare-only` shows the plan in `meta/preparation.json` without using tokens.

## Output and completion

`report.md` is the single author-facing summary: approval recommendation, counts after verification and deduplication, actionable findings and material limitations. Each finding gives its location, problem, concrete consequence or source clause, and suggested fix or decision. There is no word limit or separate detailed Markdown report. Coverage tables, AC assessments, stage summaries, routine static-review exclusions, model settings and rejected findings remain in `final.json` for investigation and evaluation. The report states once that tests were not run. Under "Limitations" it lists incomplete reasons and the gaps reviewers judged around; under "Review context" it lists notes such as a draft PR or the automatically added repositories. A decision is written so that someone who has not read the code can make it: the header is the question to answer ("Decide: Should … ?"), followed by the location and kind (`question`, `doc conflict`, `broken premise` or the original type), one sentence on why it matters, two or three numbered options with their pros and cons, and the reviewer's recommendation with its reason (or why the evidence favors none). The supporting evidence is folded under "Why this needs a decision". Reviewers must supply this as the finding's `decision` field (`question`, `options`, `recommended`, `reason`); an answer without it gets the usual format-repair pass, which completes the decision from the answer's own reasoning and never drops a question. A question converted from another review is kept as it is, with "Not stated in the external review." for trade-offs it does not give. Reviewers first try to answer a question from the review workspace and ask only about facts it cannot settle or choices only a human can make; the judge refutes a question the workspace answers.

Like a human reviewer, a reviewer judges the change on the evidence available. Unavailable governing context (`missing_context`) and checks the reviewer could not establish (`not-checked` coverage) are limitations, not incompleteness: most gaps leave the conclusions intact. When a gap could hide a high or critical problem, the reviewer reports a `question` finding with that impact, and the judge verifies it like any other finding. A confirmed one goes to the settle stage and, when it stays open, to the author; an unverified one is a serious concern. Either holds approval, so only material gaps do. An approval reached with limitations says so in the headline ("Limitations apply; see below."), so the gaps cannot be missed.

Each reviewer also accounts for every changed file, except the [generated files that are left out](#large-changes): read, or not read with a reason. A file left unread with a reason is a limitation. A file the reviewer does not mention makes the review incomplete, so a skipped file cannot pass as reviewed. Codex's built-in reviewer (`--code-review builtin`) does not state which files it read; that is a limitation. The report states how many files each reviewer read, and `final.json` lists them under `file_coverage`. This is the reviewer's own account: it exposes files that were passed over, but does not prove how carefully the others were read.

Before version 1.3, every missing source and `not-checked` check made the review incomplete. Since version 1.3 the review stays complete and the gap is reported, because in practice almost every run was incomplete and could never recommend approval, even when the gap was immaterial.

The headline answers one question, "Can be approved: yes" or "Can be approved: no", followed by a remark. `final.json` has the same headline as `approval_recommendation` and the answer alone as `approvable`.

| Result | Headline |
|---|---|
| Confirmed blockers | Can be approved: no. Fix the blockers first. (Open questions are named too.) |
| Questions the available information does not settle | Can be approved: no. The author must answer them first. |
| Incomplete review | Can be approved: no. The review is incomplete. |
| Unverified high or critical concern | Can be approved: no. Verify the serious unverified concerns first. |
| Medium-impact issues, possibly with nits | Can be approved: yes. Nonblocking issues remain. |
| Only low-impact nits | Can be approved: yes. Only optional nits remain. |
| No blocking issues | Can be approved: yes. No blocking issues found. |
| Any yes above, with limitations | The same, followed by "Limitations apply; see below." |

**One part alone.** `--only intent` or `--only code` runs one reviewer, and `--only external` none: only the judge, on the review given with `--external` (the am-judge skill). The headline then answers for that review and not for the change: "The intent review passed: yes. No blocking issues found. The code review was not run, so this does not say whether the change can be approved." The remarks are those of the table. `final.json` has `approvable: false`, and the review's own answer as `review_passed`.

**Without a judge.** `--no-judge`, with `--only intent` or `--only code`, stops after the reviewer; this is what the am-intent-review and am-code-review skills run. Nothing has checked the findings, so the report lists them under "Findings (not verified)" and gives no answer: "The intent review found 3 findings, not verified: no judge has checked them, so some may be wrong, and this does not say whether the change can be approved." `final.json` has `judged: false` and `review_passed: null`. To have them checked, give the report to the judge (`--only external --external report.md`), or run the full review.

A confirmed question or decision does not go straight to the author. The settle stage, one fresh agent with the judge's model, first looks for the answer in the available information: accepted decisions and specifications, repository rules, the description, the code and its history. The reviewer's recommendation counts only when that evidence supports it. A settled question that requires a change becomes an ordinary finding with the answer and its evidence, and blocks or not by its impact. One that needs no change is listed as settled and does not hold approval. Only a question that the available information cannot answer, or a choice that belongs to the people responsible, is passed to the author with the missing information named, and then the answer is no. A failed settle stage leaves its questions with the author and the review incomplete.

An incomplete review (failed stages, changed files not accounted for, a changed PR head, nonexistent cited sources or a missing store) says "The review is incomplete." in its headline, in `report.md` and in `final.json` alike.

The existing disposition rule is unchanged: confirmed introduced high/critical findings block; medium-impact findings are "should fix" and remain distinct from optional nits. Pre-existing and uncertain findings are labelled notes. Counts exclude refuted/withdrawn findings and collapse duplicates into the one that weighs most in the report (a confirmed finding is never collapsed into an unverified note, and an unverified high or critical concern stays unless a blocker covers it); they include all nits even when only the first five are displayed, with the omission stated. The recommendation is advisory, not a submitted GitHub verdict, and does not certify tests or other repository merge requirements.

**The same problem in different words.** Findings with the same file, type and overlapping lines and similar wording are collapsed in code. Reviewers often describe one problem differently, for example one at the code and another at the document it breaks. A fresh agent with the judge's model therefore compares the findings that are left, without knowing who wrote them, and groups those that one fix would resolve. Code then collapses a group under the rules above, and takes at most one finding from each reviewer, because a reviewer that listed two problems meant two. The finding that stays names the others as "Also reported as", with their location; their full text is in `final.json` (`also_reported_by`, `same_problem`, `same_problem_reason`). If the comparison fails, the review is still complete, and "Review context" says that a problem may be listed twice. It costs one more agent call, and none when only one reviewer has findings left.

Reviewer prompts carry an output contract: the exact finding fields and allowed values, the activated check IDs to use for coverage, one exact file per cited source, and what counts as missing context (unavailable documents, not approval status or ticket discussions). When an answer contains the stage's JSON but breaks the contract, the same agent gets one format-only repair pass listing every problem, recorded in `final.json`. Output without the stage's JSON, such as a CLI error, is never repaired, so a review cannot be invented from nothing.

Each run prints `WORKDIR <path>` and `REPORT <path>`. The workspace retains:

| File | Purpose |
|---|---|
| `report.md` | Concise author-facing recommendation, counts, findings and limitations |
| `final.json` | Full findings and stage results, `approval_recommendation` and `finding_counts`, completion (`complete`, `incomplete_reasons`), `limitations`, coverage, `changed_files`, `generated_files`, `parts` and `file_coverage`, sources, immutable commits, head freshness, skill digest, CLI versions and configured model overrides. `approval_recommendation` is the only headline; consumers should not derive another one |
| `meta/discovery.json`, `meta/context-start.md` | Document inventory, ranked reading order, missing/external links and excluded history |
| `meta/preparation.json` | Pinned revision identities and governing context already known to be unavailable |
| `meta/artifacts.json`, `meta/files-index.txt` | Composable artifact classifications and complete target file inventory |
| `meta/sources.json`, `sources/` | Explicit and automatic external source identities (path, ref, commit) and pinned snapshots |
| `base/`, `before/`, `head/` | Current target policy, merge-base behavior, and proposed state (deleted after the run unless `--keep-snapshots`) |
| `templates/`, `runner/`, `prompts/`, `inputs/`, `out/`, `parsed/`, `status.txt` | Pinned prompts and git wrapper, stage inputs, responses and progress |

The source checkout, index, local branches and worktree registrations remain intact. Independent review clones share the source object database read-only, so retain the source repository and its objects for later history inspection. After the run, the `base/`, `before/`, `head/` and `sources/` checkouts are deleted; `meta/`, the prompts, stage outputs, `report.md` and `final.json` stay. A checkout that cannot be deleted is named in `status.txt`. Pass `--keep-snapshots` to keep the checkouts, for example to inspect evidence. `--prepare-only` always keeps them. Delete old work directories under `$PR_REVIEW_WORKDIR` (default: the system temp directory's `pr-review/`) when you no longer need their reports.

Exit codes: `0` means a complete advisory report (which may contain blocking findings), preparation completed, or approved posting succeeded; `2` means a partial report with incomplete review; `1` means an execution failure, including a run in which no reviewer gave a result. Missing/failed reviewers, malformed responses, omitted required checks or changed files from either selected reviewer, cited governing sources that do not exist, an unavailable OpenSpec store for a store-only project, failed judges (the report states how many findings were not judged) and changed PR heads make the review incomplete and cannot yield an approval. Each selected reviewer supplies its own artifact and cross-artifact coverage; another reviewer or a normalized external review cannot fill its omissions. No findings is not proof of no defects.

## Review engines and controls

Every agent does intent review, judging and rebuttal with the pipeline's own prompts. For code review, some agents have a reviewer of their own:

| Agent | `--code-review auto` (default) | `builtin` | `own` |
|---|---|---|---|
| Claude Code | `/code-review` | `/code-review` | the pipeline's prompt |
| Codex | the pipeline's prompt | `codex exec review` | the pipeline's prompt |
| Copilot, OpenCode | the pipeline's prompt | the pipeline's prompt | the pipeline's prompt |

- **`/code-review`** runs inside the isolated code review stage. The stage gives it the prepared diff, converts its findings and accounts for the files that were read. A [large change](#large-changes) is divided as usual, with one `/code-review` per part.
- `/code-review` is the default for Claude because it held up in a trial in December 2026, on four earlier changes to this skill with 12 known defects. It and the pipeline's prompt each found 10, and `/code-review` reported more additional problems that the judge confirmed. The trial is small, and `/code-review` does not apply the maintainability rubric; use `own` when you need that.
- **`codex exec review`** reviews the whole change, and a second call converts its text.
- **When an agent's own reviewer gives no result**, the pipeline's prompt takes over, and "Review context" says so. `final.json` records what was used under `code_review`.
- The judge checks the findings in the same way, whoever wrote them.

A stage that exceeds `--timeout` is stopped together with the processes it started; interrupting the pipeline stops all running stages the same way. On Windows this is done with `taskkill`, which finds processes through their parents. One whose parent has already ended can be missed and keep running, for example a background command started from Git Bash. The same goes for what a finished stage leaves running. Nor is anything stopped when the pipeline itself is ended by force, such as from Task Manager, except the agent it started directly.

An agent call that fails temporarily (a rate limit, an overloaded service, a network error) is tried again after about 30 seconds and then after about 2 minutes. `--retries` sets the number of new attempts (default 2; 0 turns them off). `status.txt` shows each one, and `final.json` counts them under `retries`. These failures are not repeated, because waiting briefly does not help: a rejected sign-in, a used-up subscription or API quota, a prompt that is too long, a stage that exceeds `--timeout`, and any failure whose cause is not recognized.

Use `--intent-agent`, `--code-agent`, `--judge-agent`, `--only`, `--no-judge`, `--skip-check`, `--parallel`, `--external`, `--rounds`, `--judge-batch`, `--retries`, `--max-parts`, `--include-generated`, `--timeout` and `--max-time` to select stages and bounds. `--timeout` (900 seconds) limits one agent call. `--max-time` (1800 seconds, `0` for none) limits all agent calls together, with their retries and waits, not counting preparation. A retry is not waited for when its wait would pass the limit. When the review's time is used up, running stages are stopped and the rest are not started: the report is incomplete, names the limit, and shows findings that were not judged as unverified. The limit is a safety net for runs that hang, not a target. On a change of 16 files, a review with DeepSeek at high effort through OpenCode took 14.5 minutes, with 7 minutes for the code review; reviews with Claude took 3.5 to 7.5 minutes. A different judge model is an experiment to measure, not a guarantee of independence.

Environment defaults: `PR_REVIEW_AGENT`, `PR_REVIEW_CODE_REVIEW`, `PR_REVIEW_TIMEOUT`, `PR_REVIEW_MAX_TIME`, `PR_REVIEW_RETRIES`, `PR_REVIEW_JUDGE_BATCH`, `PR_REVIEW_SKIP_CHECKS`, `PR_REVIEW_WORKDIR`. Model overrides: `PR_REVIEW_CLAUDE_MODEL`, `PR_REVIEW_CODEX_MODEL`, `PR_REVIEW_COPILOT_MODEL`, `PR_REVIEW_OPENCODE_MODEL`. Effort overrides: `PR_REVIEW_CLAUDE_EFFORT`, `PR_REVIEW_CODEX_EFFORT`, `PR_REVIEW_COPILOT_EFFORT` (a lowercase level the CLI accepts, such as `medium`; passed as `--effort`, `model_reasoning_effort` and `--reasoning-effort`). Codex stages ignore user config, so set its model and effort here rather than in `~/.codex/config.toml`. OpenCode uses its own default model unless you name one as `provider/model#variant`, for example `openrouter/z-ai/glm-5.3#high`; the variant is the effort, so `--effort` has no effect there and the report says so. `final.json` records each CLI's model and effort. `PR_REVIEW_<CLI>_ARGS` replaces that CLI's permission arguments entirely but keeps the model and effort overrides; use only for a deliberately controlled adapter configuration. `--code-review auto` then uses the pipeline's prompt, because the agent's own reviewer may need permissions that yours leave out. Arguments may contain sensitive settings and are not recorded.

How strictly an agent is kept to reading depends on its CLI:

- **Claude Code** is [isolated](#isolation-of-claude) from your settings and from files outside the work directory.
- **Codex** ignores your config and rules and runs in a read-only sandbox. It cannot write, but it can read other files on the machine.
- **Copilot** loads no custom instructions or built-in MCP servers, is denied writes, and may run only `grep`, `ls`, `cat`, `head`, `tail`, `wc` and the git wrapper.
- **OpenCode** may read, search and run the git wrapper; its permissions deny everything else, such as writing, redirected output, web access, MCP tools and files outside the work directory. Instructions and plugins from your own OpenCode configuration still load. Version 2 is required.
- **An agent you add** is restricted only by the arguments you give it. The report says so.

Reviewers run git through `git_ro.mts`, a wrapper limited to history commands that accepts only options known to be harmless, written in full. Options that write files, run programs or read files outside the snapshot (`--output`, external diff, textconv, `--no-index`) are refused. It works only on the review snapshots (`-C base`, `head`, `before` or `sources/<name>`) and points git at the snapshot's own `.git`, so a repository planted inside the PR's files is never used. Prompts alone do not enforce isolation, and some CLIs may still load instruction files while reading snapshots. The judge cannot recover findings a reviewer never produced.

### Add an agent

An agent is a JSON file. Those that come with the skill are in [`agent-configs/`](agent-configs/). Put your own in `~/.config/pr-review/agents/<name>.json` (or the directory in `PR_REVIEW_AGENTS_DIR`, an absolute path), and use it with `--agent <name>` or for one stage, such as `--judge-agent <name>`. Agents are never read from the reviewed repository, because they name programs to run.

The agent must be able to read files by itself, run without questions, and follow a prompt of several thousand words to an exact JSON answer. A plain chat model cannot do that.

The smallest one changes the model of a known agent. The model's name is the one that the CLI uses:

```json
{"extends": "copilot", "default_model": "<model name>"}
```

A new one says how to start the CLI:

```json
{
  "command": "my-agent",
  "run": ["--non-interactive", "{permissions}", "{options}", "{instruction}"],
  "permissions": ["--read-only"],
  "model": ["--model", "{model}"]
}
```

| Field | Meaning |
|---|---|
| `command` | The program, found on `PATH` or given as an absolute path. It is started without a shell |
| `run` | Its arguments. `{instruction}` is one sentence that says which file to read and follow; `{prompt_file}` is the path of that file and `{prompt}` its text |
| `permissions` | Arguments that take the place of `{permissions}`. `{workdir}` is the work directory and `{git}` the git wrapper. `windows_permissions` are added on Windows. `stage_permissions` are added in every stage except one that runs the `code_review` skill, which gets the `permissions` of `code_review` |
| `model`, `effort` | Arguments that take the place of `{options}` when a model or effort is chosen, with `{model}` and `{effort}` |
| `default_model`, `default_effort` | Used when nothing else is chosen |
| `answer` | `stdout` (default), or `file` when the CLI writes its answer to `{answer_file}` |
| `env` | Environment variables. `keep_github_token: true` lets the agent see `GH_TOKEN` and `GITHUB_TOKEN` |
| `linux_sandbox` | `claude`: on Linux, leave out Bash when `bubblewrap` and `socat` do not work (see [Isolation of Claude](#isolation-of-claude)). Only for agents that extend or replace `claude` |
| `git` | `script` when permission rules can name only one program (needs a POSIX shell); otherwise leave it out |
| `code_review` | The agent's own reviewer: a `label` for the report, and either `skill` with `arguments` (a skill the agent can start by itself, plus the `permissions` it needs) or `run` (a command that reviews against the commit `{base}`). `default: true` makes `auto` use it |
| `extends` | Another agent whose fields apply where this one has none. A file named like a bundled agent replaces it, and may extend it |

Configurations from version 1 that name `{python}` or `"git": "python"` need a change: use `{node}`, and leave out `git`.

Then test it. This makes one short call and shows whether the agent can read the work directory and Git history, and whether it was kept from writing and from other files:

```sh
node <skill-dir>/scripts/pr_review.mts --check-agent my-agent
```

### Isolation of Claude

A reviewed change is untrusted text that may try to steer the reviewer. Each Claude stage therefore runs with `--restricted` and `--safe-mode`:

- **Files:** `Read`, `Grep`, `Glob` and Bash commands reach only the work directory. Symbolic links in the snapshots are checked out as text (for every agent), so a link cannot lead out of it.
- **Instructions:** no `CLAUDE.md`, memory, hooks, plugins, skills or MCP servers are loaded, neither yours nor any in the reviewed change. The one exception is Claude Code's own `/code-review` in the code review stage. Rules that should govern a review belong in the target branch, where reviewers read them as documents.
- **Tools:** only `Read`, `Grep`, `Glob` and Bash exist, and `Skill` for `/code-review`. Whatever would need approval is denied.
- **Secrets:** commands do not get the sign-in token, and the reviewer process does not get `GH_TOKEN` or `GITHUB_TOKEN`. On Linux this needs `bubblewrap` and `socat` (`sudo apt-get install bubblewrap socat`). Without them Claude reviewers get no Bash, so they cannot read Git history; the review still runs, and "Review context" says so.

Your `settings.json` is ignored too, including a model, `env` or `apiKeyHelper` set there. Choose the model with `--review-model` or `PR_REVIEW_CLAUDE_MODEL`, and set provider variables in the environment. An older Claude Code that does not know these options fails with an unknown or invalid option instead of running without isolation; update it. The setup was tested with 2.1.356. `PR_REVIEW_CLAUDE_ARGS` replaces the command-line options, and with them most of this protection.

This is enforced by Claude Code, not by the operating system. A change can still try to influence the reviewer's judgment, so a human decides what to merge.

## Headless and sandboxed hosts

On MXC-compatible Windows hosts, Codex stages use the MXC sandbox because the legacy sandbox can block reads of the review prompts. Reviewers remain read-only. On other hosts, set `PR_REVIEW_CODEX_ARGS` to the supported sandbox arguments. An explicit value replaces the launcher defaults.

The host session needs to be able to:

- run `node` with the script in the skill directory
- reach GitHub (`gh`, `git fetch`, and for referenced repositories also `git ls-remote` and `git clone`)
- read the checkouts beside the reviewed repository, or under `PR_REVIEW_CONTEXT_ROOTS`, for referenced repositories
- write the work directory and the repository's `.git`

`--no-auto-context` removes the referenced-repository requirements.

Each stage then starts its own CLI process with read-only permissions. These setups were verified on 2026-11-04 with Claude Code 2.1.318, Codex CLI 0.166.0 and Copilot CLI 1.0.105, when the skill was still started with `python3`:

| Host | Works with | Fails without it |
|---|---|---|
| `claude -p` | `--allowedTools Bash Read` | Shell commands need approval that a headless session cannot give. |
| `copilot -p` | Shell permission for the launch commands (for example `--allow-tool 'shell(node)'`, plus `nohup`, `mktemp`, `cat`, `tail` and `sleep`) **and** `--add-dir <skill-dir>` | Copilot's path check blocks the skill's script even when the shell command is allowed. |
| `codex exec` with `--agent codex` | `--sandbox danger-full-access` | The default `workspace-write` sandbox blocks network and `.git` writes. Even with network, `.git` and `~/.codex` made writable, nested `codex exec` stages cannot start inside it (app-server socket error). |

A host that cannot start the pipeline reports the denied step and stops. It does not review the change itself.

On Windows, run the script from the repository root in PowerShell or Git Bash, with Git for Windows on `PATH`. The pipeline itself needs no Bash, but Claude Code uses the Bash that comes with Git for Windows. A CLI installed by npm is started through Node, not through its batch file. The headless reviewer still needs read access to the review snapshot under its configured sandbox. If that access is denied, check the per-stage log and the host sandbox setup before retrying.

On an [MXC-compatible Windows host](https://learn.chatgpt.com/docs/windows/windows-sandbox#mxc-compatibility), use MXC if the legacy sandbox denies access to the review snapshot. This PowerShell example selects MXC for one review and keeps the Codex reviewers read-only. Replace `294` with the PR number and adjust the skill path if needed.

```powershell
$previousReviewArgs = $env:PR_REVIEW_CODEX_ARGS
try {
    $env:PR_REVIEW_CODEX_ARGS = '--ignore-user-config --ignore-rules --ephemeral -c sandbox_mode="read-only" -c windows.sandbox="mxc" -c approval_policy="never"'
    node "$HOME/.agents/skills/am-review-core/scripts/pr_review.mts" 294 --agent codex
} finally {
    $env:PR_REVIEW_CODEX_ARGS = $previousReviewArgs
}
```

Results differ between CLIs. In the trial on one merged PR with a known defect, the Codex reviewers found the defect in all three runs. The Claude and Copilot reviewers missed it in every run, while agreeing with Codex on the documentation and decision findings. Choose the code reviewer deliberately, for example `--code-agent codex`, and treat one PR as anecdote, not accuracy.

## Run in GitHub Actions

> Tested on 2026-12-22 with Claude Code 2.1.355 and a Claude subscription, on one small PR in this repository. The other agents have not been tested in GitHub Actions.

The pipeline can review a PR in CI. This workflow starts when someone adds the label `pr-review`, or by hand with a PR number. It shows the report in the job summary and saves it as an artifact. It does not comment on the PR.

1. Run `claude setup-token` on your own machine and save the token, on one line without spaces, as the repository secret `CLAUDE_CODE_OAUTH_TOKEN`. Reviews then use your Claude subscription and count toward its usage limits. For an API key or another agent, see [Sign-in for each agent](#sign-in-for-each-agent).
2. Create the label `pr-review`.
3. Save the workflow as `.github/workflows/pr-review.yml` on the default branch. Replace `<commit SHA>` with a full commit SHA of this repository that has skill version 2.4.0 or later; before that the script was at another path.

```yaml
name: PR review

on:
  pull_request:
    types: [labeled]
  workflow_dispatch:
    inputs:
      pr:
        description: Pull request number
        required: true

permissions: # read only: the job cannot comment, approve or push
  actions: read
  checks: read
  contents: read
  pull-requests: read
  statuses: read

concurrency:
  group: pr-review-${{ github.event.pull_request.number || inputs.pr }}-${{ github.event.label.name }}
  cancel-in-progress: true

jobs:
  review:
    if: github.event_name == 'workflow_dispatch' || github.event.label.name == 'pr-review'
    runs-on: ubuntu-latest
    timeout-minutes: 90
    env:
      PR: ${{ github.event.pull_request.number || inputs.pr }}
      GH_TOKEN: ${{ github.token }}
    steps:
      - name: Refuse pull requests from forks
        run: |
          fork=$(gh pr view "$PR" --repo "$GITHUB_REPOSITORY" --json isCrossRepository --jq .isCrossRepository)
          [[ "$fork" == false ]] || { echo "::error::Pull requests from forks are not reviewed here."; exit 1; }

      - uses: actions/checkout@v7
        with:
          ref: ${{ github.event.repository.default_branch }}
          fetch-depth: 0
          path: repo

      # A pinned version, never the PR's own copy.
      - uses: actions/checkout@v7
        with:
          repository: automation-machine/skills
          ref: <commit SHA>
          persist-credentials: false
          path: skill

      - uses: actions/setup-node@v7
        with:
          node-version: 24

      # Claude Code needs bubblewrap and socat to run commands without exposing the token to them.
      - name: Install Claude Code
        run: |
          sudo apt-get update -qq && sudo apt-get install --yes -qq bubblewrap socat
          npm install --global @anthropic-ai/claude-code@2.1.355

      - name: Review
        working-directory: repo
        env:
          CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
        run: |
          code=0
          node ../skill/plugins/am/skills/am-review-core/scripts/pr_review.mts "$PR" \
            --agent claude --no-auto-context --workdir "$RUNNER_TEMP/pr-review" || code=$?
          cat "$RUNNER_TEMP"/pr-review/*/report.md >> "$GITHUB_STEP_SUMMARY" || true
          if [[ $code == 2 ]]; then
            echo "::warning::The review is incomplete; the report says why."
            code=0
          fi
          exit "$code"

      - uses: actions/upload-artifact@v7
        if: ${{ !cancelled() }}
        with:
          name: pr-review-${{ env.PR }}
          path: |
            ${{ runner.temp }}/pr-review/*/report.md
            ${{ runner.temp }}/pr-review/*/final.json
            ${{ runner.temp }}/pr-review/*/status.txt
```

**Review only PRs from people you trust.** Text in a PR can try to steer the reviewer. Claude stages are [isolated](#isolation-of-claude) from the runner's other files and from the token, but that is enforced by Claude Code, not by the operating system, and artifacts are not masked. The example therefore refuses forks. Do not switch it to `pull_request_target`. If a token or key may have leaked, revoke it at once; give an API key a low spending limit. In a public repository, the summary and the artifact are public too.

**Keep it advisory.** A green job means that at least one reviewer gave a result, not that the PR is good: the job passes when the report has blockers or is incomplete. Do not make it a required check.

**Posting still needs a person.** Read the report first. To post it, download the artifact, keep `report.md` and `final.json` in the same directory, and follow [Posting](#posting).

`--no-auto-context` is set because the workflow's token normally cannot read your other private repositories. Name a public or separately checked-out repository with `--context-source` when the review needs it.

### Sign-in for each agent

The secret belongs to the agent you choose, not to this skill:

| Agent | With a subscription | With an API key |
|---|---|---|
| Claude Code | `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` (Pro, Max, Team or Enterprise; valid for one year) | `ANTHROPIC_API_KEY` |
| Copilot CLI | `COPILOT_GITHUB_TOKEN`: a fine-grained personal access token with the "Copilot Requests" permission | None |
| Codex | The `auth.json` file from `codex login`; private repositories only, and more work to maintain (see below) | `CODEX_API_KEY` |

- **Set only one for Claude Code.** If both are set, the API key is used and billed.
- **A subscription token belongs to one person.** Everyone who can start the workflow uses that person's subscription. For a shared or organization-wide setup, prefer an API key.
- **Codex with a subscription** refreshes its login during a run, so the updated `auth.json` must be saved after each job and never shared by jobs that run at the same time. OpenAI recommends an API key for automation and warns against using `auth.json` in public repositories. See [OpenAI's guide](https://learn.chatgpt.com/docs/auth/ci-cd-auth).

To use another agent, change the secret, the install step and `--agent`. Only the Claude Code variant is written out above. See also the guides for [Claude Code](https://code.claude.com/docs/en/authentication) and [Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/automate-with-actions).

## Posting

Present the exact report that would be posted, then obtain approval under the host workspace's rules. Posting is separate from reviewing:

```sh
node <skill-dir>/scripts/pr_review.mts --post-report /path/report.md --approved-head <full-reviewed-SHA>
```

This checks report integrity, completeness, repository identity and current PR head without rerunning reviewers. It posts the whole report as one review comment, not inline comments. An incomplete report, such as one stopped by the intent gate, is refused unless `--allow-incomplete` is added after the user approved posting it with its incomplete headline. No approval or merge verdict is submitted. A report exceeding GitHub's comment limit is rejected rather than silently shortened. For approval of selected findings only, use the host's GitHub tools to submit exactly that subset.

## Validation and evaluation

Testing happens at three levels, from cheapest to most expensive. Run the first two levels for every change. Run the third after changes to the prompts, `agents.mts`, an agent configuration, output validation or completion rules. Documentation-only changes do not need a live run. Record what you ran in the pull request description, with each run's `skill_digest` from `final.json`.

### 1. Mock run and preparation (no tokens)

```sh
node --test "<skill-dir>/tests/*.test.mts"   # decisions, regressions, and README flows against the code
# From the repository under review: the whole pipeline with canned findings, no agents
node <skill-dir>/scripts/pr_review.mts --agent mock --base main --workdir /tmp/pr-review-mock
# Real fetch, snapshots, discovery and store routing, no agents
node <skill-dir>/scripts/pr_review.mts <merged-PR> --agent mock --prepare-only --workdir /tmp/pr-review-check
```

The mock run exercises every stage, validation and report rendering, including a decision without a recommendation. `PR_REVIEW_MOCK_BAD_FORMAT_STAGE=intent` breaks the intent answer, including a decision in the old format, so the format repair must fix it. In the `--prepare-only` output, check `meta/preparation.json`:

- `base_sha` is the base you expect. For a merged PR, that is the merge commit's first parent.
- `missing_context` and `warnings` show nothing unexpected.

Mock runs do not establish real-world review accuracy.

### 2. Agent check (a few tokens per CLI)

Check that each CLI answers with the intended model and effort, can read what it needs, and is kept from the rest:

```sh
PR_REVIEW_CODEX_MODEL=gpt-6.1-sol PR_REVIEW_CODEX_EFFORT=medium \
  node <skill-dir>/scripts/pr_review.mts --check-agent codex
```

Repeat with the other CLIs you have, and their `PR_REVIEW_<CLI>_MODEL` and `PR_REVIEW_<CLI>_EFFORT` variables.

### 3. Real-PR trial (several reviews)

1. **Choose a merged PR with a known defect.** Pick one that a later PR fixed, and write the defect down before running anything, so the reference can't drift to fit the results.
2. **Run the pipeline once per CLI.** Run them in parallel, each with its own work directory and an explicit model and effort:

   ```sh
   PR_REVIEW_CODEX_MODEL=gpt-6.1-sol PR_REVIEW_CODEX_EFFORT=medium \
     node <skill-dir>/scripts/pr_review.mts <PR> --agent codex --workdir /tmp/trial/codex
   ```

3. **Optionally, start the skill from each CLI in headless mode** (see [Headless and sandboxed hosts](#headless-and-sandboxed-hosts)). This checks that the CLI triggers the skill, runs it in the background, polls, presents the report as SKILL.md says, and posts nothing.
4. **Compare `final.json` across runs.** For each run, look at:
   - **Incomplete reasons and limitations:** `incomplete_reasons` lists what stopped a complete review, such as a failed stage or unknown check names; `limitations` lists gaps judged around, such as an unread referenced repository (`context_errors` gives the cause). Separate real gaps from causes in the tool, such as pipeline files cited as sources.
   - **Stages:** failed stages, and format repairs (listed in `warnings`).
   - **Findings:** the confirmed findings, and whether the reference defect was found.
5. **Confirm the run changed nothing.** `git status`, `git show-ref` and `git worktree list` in the checkout should show no change apart from fetched remote-tracking refs, and the PR should have no new comments. Checkouts of referenced repositories should be unchanged too.

Results differ between CLIs. One PR is a smoke test, not an accuracy measurement.

### Accuracy benchmark

```sh
node <skill-dir>/scripts/benchmark.mts /path/adjudications.json
```

See [benchmark format](examples/benchmark.example.json) for human-labeled historical comparisons. Measure these on 10–20 known PRs, changing one variable at a time:

- precision and recall
- false positives
- true findings rejected by the judge
- latency and cost

Do not fabricate ground truth or infer it from another model's agreement.

`precision` stays unset while any candidate lacks an assessment; `precision_after_judge` stays unset while any confirmed candidate lacks one. The `*_on_adjudicated` fields describe only the assessed subset. They are not whole-review accuracy. Set the manifest's `adjudication_kind` to `model` or `mixed` for source-checked model assessments; these results remain provisional even when every candidate is assessed. The default, `human`, preserves existing manifests.

Keep original labels and reports when challenging a benchmark result. Compare each labelled defect with the pinned pre-change revision: an existing audit issue is different from an introduced regression. Record origin disputes separately instead of silently removing labels. Assess unmatched findings against source, and record duplicates separately from false claims. Use dev cases for changes and retests; reserve holdout cases for a later, fixed configuration.

The pipeline executes no repository tests, builds or infrastructure. Test effectiveness is reasoned unless independent execution evidence is supplied. Validation and deployment remain separate activities.

### Stage models and effort

Another pipeline or script can run this one with `--review-model MODEL`, `--judge-model MODEL` and `--effort LEVEL`. Explicit stage model settings override `PR_REVIEW_<CLI>_MODEL`; explicit effort overrides per-CLI effort. Rebuttals use the review model. Results include stage settings and base/head tree identities for comparing independently captured snapshots. `models.mts` resolves family names from supplied catalogs (or Codex's local cache); it refuses unavailable families rather than substituting them.

### Calibrating repository review rules

For a consequential local rule, benchmark a known violation, a permitted alternative and an unrelated change on pinned revisions. Label the expected defect only in the first case. Compare findings for that specific rule across all three, and record unrelated valid findings separately. When comparing against the coding agent’s own review, run each independently before judging their findings together.

To recheck a prior finding after a fix, supply its report with --external on the new revision. Check the original trigger and affected caller against the new head. A refutation on the new revision can support closure when the changed code addresses that trigger. An omitted or unverified finding is insufficient evidence of resolution.
