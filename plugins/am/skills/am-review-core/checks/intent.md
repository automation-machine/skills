# Checks of the intent review

Every row is one thing that the intent reviewer looks for: is this the right change? The reviewer's prompt is built from this table, and each finding names the check that found it.

- To change what the reviewer looks for, edit a row. To remove a check for good, delete its row.
- To leave checks out of one review, use `--skip-check ID` (repeatable), or `PR_REVIEW_SKIP_CHECKS` with a comma-separated list.
- An ID is never reused or given a new meaning: reports, measurements and settings refer to it. A new check gets the next free number in its hundred.

| ID | Name | Lens | What to check |
|---|---|---|---|
| `I101` | criteria | intent | Judge each acceptance criterion. |
| `I102` | scope | intent | Report behavior that nobody asked for (`scope`). Separable extra work is a finding only when it costs something concrete to review, verify or roll back. |
| `I103` | description | intent | Report a description that does not match the diff. |
| `I104` | ambiguity | intent | Report criteria that two sensible people would implement differently (`question`). |
| `I105` | problem-solved | intent | For a change that solves a user's or caller's problem, follow one real scenario from the reported problem to the outcome: can every criterion pass while the problem remains? For a bug fix, can the same cause still be reached another way? |
| `I106` | outgrown-spec | intent | If the spec itself is harmful or outgrown, set `needs_decision: true` instead of demanding that the change follows it. |
| `I201` | decisions | architecture | Does the change follow the accepted decisions that apply (`violation`)? |
| `I202` | premises | architecture | Are the assumptions that those decisions rest on still true (`broken-premise`)? |
| `I203` | conflicts | architecture | Do the accepted decisions contradict each other (`doc-conflict`)? |
| `I204` | unrecorded-choice | architecture | Is a choice that is hard to undo, such as a new dependency, storage or public interface, recorded anywhere (`question`)? |
| `I301` | test-proves | evidence | Find the test for each criterion, and name a concrete fault in the code that it would miss (`evidence-gap`). |
| `I302` | boundaries | evidence | Look for untested boundaries and negative cases. |
| `I303` | weakened-tests | evidence | Look for tests that were removed, weakened or skipped. |
| `I304` | planned-verification | evidence | For a proposal, judge the planned verification. |
| `I401` | claims | documentation | Check changed claims against the code. |
| `I402` | drift | documentation | Look for documents outside the diff that the change makes wrong (`drift`). |
| `I403` | decision-records | documentation | Changed decision records need context, decision, consequences and what they supersede. |
