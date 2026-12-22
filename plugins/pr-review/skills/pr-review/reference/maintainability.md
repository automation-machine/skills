# Maintainability checks

Assess how the change affects a maintainer's ability to understand, change, diagnose and test the affected artifacts. Ground maintenance tasks in current requirements, consumers, supported failure paths or relevant history. Read existing rationale and compare `before/` with `head/` to establish what this change introduces or worsens.

| Check | What to establish |
|---|---|
| Understandability | Trace control flow, inputs, side effects and invariants. Identify hidden dependencies, ordering rules or misleading contracts that make a concrete maintenance task harder. |
| Locality of change | Trace an existing business rule across its owners. Identify coordinated edits that must remain consistent and explain how the change adds avoidable places to miss. Similar-looking code alone does not establish shared ownership. |
| Responsibilities and coupling | Show where responsibilities that change independently become entangled, or a consumer starts depending on another component's internal details. Name the affected dependency and maintenance task. |
| Necessary complexity | Trace new abstractions, configuration options and extension points to current requirements, consumers and documented rationale. Establish the navigation, configuration or verification burden of unnecessary mechanisms and a simpler way to retain required behavior. |
| Testability | Determine whether changed behavior and relevant failure paths can be exercised deterministically. Show obstacles such as hidden time, global state or inseparable external calls, accounting for existing test facilities and the appropriate test level. |
| Diagnosability | Trace a supported failure through error propagation and available diagnostic context. Show where information needed to identify the failed step or cause is lost, while respecting sensitive-data constraints. |

## Evidence required for a finding

Use the existing finding fields:

- `claim`: name the maintenance problem and its consequence.
- `evidence`: identify the structure introduced or worsened, a grounded maintenance task, and the extra coordination, ambiguity, diagnosis or verification work it creates. Cite concrete locations and check rationale, callers and existing facilities that could refute the concern.
- `resolution`: propose a proportionate improvement that preserves required behavior and relevant design constraints. Prefer a local fix; account for the complexity the fix would add.

Smell names, method length, metric thresholds and personal preferences are investigation cues, not sufficient evidence. Do not invent future requirements to justify redesigns, demand unrelated cleanup or duplicate formatter and linter findings. If the evidence is insufficient, record a material assessment gap in coverage rather than manufacture a finding or a decision.

For example, a third independent copy of the same retry classification may require coordinated updates to three call paths when an existing supported error changes classification. Show those paths, why they must agree and how sharing classification would preserve their distinct retry policies. Independent policies that merely look alike may appropriately remain separate.

Contrast this with "the method is long; split it" or "add an interface in case another backend is needed": neither establishes a maintenance cost grounded in current needs.

## Basis

This rubric adapts [Google's code review guidance](https://google.github.io/eng-practices/review/reviewer/looking-for.html) on design, complexity and tests. Its emphasis on proportionate improvements follows [Google's review standard](https://google.github.io/eng-practices/review/reviewer/standard.html). [Martin Fowler's explanation of code smells](https://martinfowler.com/bliki/CodeSmell.html) motivates treating symptoms as prompts to investigate rather than defects on their own. These are supporting references; the rubric is self-contained for reviewers without network access. Accepted repository policy governs where it differs.
