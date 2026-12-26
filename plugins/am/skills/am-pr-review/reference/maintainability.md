# Maintainability checks

Compare `before/` with `head/`: does the change make a realistic maintenance task harder? The task must come from current requirements, consumers or failures, not from an imagined future.

| Check | What to look for |
|---|---|
| Understandability | Hidden dependencies, ordering rules or misleading contracts |
| Locality of change | One rule that must now be kept the same in several places |
| Responsibilities and coupling | Parts that change for different reasons tied together, or a consumer that depends on another part's internals |
| Necessary complexity | An abstraction, option or extension point that no current requirement uses |
| Testability | Behavior that cannot be tested reliably because of hidden time, global state or inseparable external calls |
| Diagnosability | A failure whose cause or failed step can no longer be seen |

A finding needs the structure that the change adds or worsens, the maintenance task, the extra work or risk it causes, and a proportionate fix that keeps the behavior. Look for a reason, a caller or an existing facility that refutes the concern before you report it.

Smells, length, metrics and taste are reasons to look, not findings. "The method is long" is not one. "This third copy of the retry rules must change together with the other two when an error is reclassified" is, if the paths are shown to need the same rules.
