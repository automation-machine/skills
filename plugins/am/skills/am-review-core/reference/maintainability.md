# Maintainability checks

Compare `before/` with `head/`: does the change make a realistic maintenance task harder? The task must come from current requirements, consumers or failures, not from an imagined future.

What to look for is in the maintainability checks of the code review, `C301` to `C306`: understandability, locality of change, responsibilities and coupling, necessary complexity, testability and diagnosability.

A finding needs the structure that the change adds or worsens, the maintenance task, the extra work or risk it causes, and a proportionate fix that keeps the behavior. Look for a reason, a caller or an existing facility that refutes the concern before you report it.

Smells, length, metrics and taste are reasons to look, not findings. "The method is long" is not one. "This third copy of the retry rules must change together with the other two when an error is reclassified" is, if the paths are shown to need the same rules.
