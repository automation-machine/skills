# Checks of the code review

Every row is one thing that the code reviewer looks for: correctness, security and maintainability. The reviewer's prompt is built from this table, and each finding names the check that found it.

- To change what the reviewer looks for, edit a row. To remove a check for good, delete its row.
- To leave checks out of one review, use `--skip-check ID` (repeatable), or `PR_REVIEW_SKIP_CHECKS` with a comma-separated list.
- An ID is never reused or given a new meaning: reports, measurements and settings refer to it. A new check gets the next free number in its hundred.

| ID | Name | Lens | What to check |
|---|---|---|---|
| `C101` | wrong-result | correctness | For each changed function, look for an input, state or order of events that gives a wrong result. Consider conditions and defaults, boundaries, empty and very large input, repetition and concurrency. |
| `C102` | failures | correctness | Follow failures: swallowed errors, partial state, retries that repeat effects, leaks, unbounded growth. |
| `C103` | contracts | correctness | Check what others rely on: public interfaces, serialized formats, configuration, migrations. |
| `C104` | undone-fix | correctness | Use history where it helps (`git-ro -C base log -L`, `git-ro -C base blame`): is an earlier fix being undone? |
| `C201` | untrusted-input | security | Follow untrusted input to where it is used: injection, paths, deserialization, logs, missing authorization, secrets. |
| `C202` | identity-collision | security | Where data is encoded, normalized or used as an identity, look for two different inputs that give the same result. |
| `C301` | understandability | maintainability | Hidden dependencies, ordering rules or misleading contracts. |
| `C302` | locality | maintainability | One rule that must now be kept the same in several places. |
| `C303` | coupling | maintainability | Parts that change for different reasons tied together, or a consumer that depends on another part's internals. |
| `C304` | needless-complexity | maintainability | An abstraction, option or extension point that no current requirement uses. |
| `C305` | testability | maintainability | Behavior that cannot be tested reliably because of hidden time, global state or inseparable external calls. |
| `C306` | diagnosability | maintainability | A failure whose cause or failed step can no longer be seen. |
