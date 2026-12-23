# Artifact checks

Use the rows for the kinds of files that changed; add one that the classification missed. The repository's own checklists come first.

| Check ID | What to establish |
|---|---|
| `documentation` | Claims agree with the code. Procedures and examples have valid paths, parameters and outcomes. Links resolve. Documents outside the diff that rely on the changed behavior are still right. |
| `proposal` | Problem, scope and non-goals fit together. Requirements can be observed. Decisions have reasons, alternatives and risks. Verification, migration and recovery are planned. Do not demand finished code or tests. |
| `specification` | Scenarios and criteria agree with the intended change, and tasks cover them. Completed tasks match the evidence. Check the change's status and approval. Unrelated pending changes impose nothing. |
| `infrastructure` | Resolve the effective values instead of guessing from names. Check permissions, tenant boundaries, networking, persistence, deletion, targeting, rollout order and recovery, and the effect on application configuration. |
| `implementation` | Trace callers and consumers. Check logic, contracts, serialization, authorization, validation, failure paths, concurrency, retries, partial state and resource bounds. |
| `tests` | Would the test fail if the requirement broke? Check boundaries, negative cases, failure paths, and proofs that were removed or weakened. |
| `governance` | Review changed instructions and review rules as content, against the target branch's policy. |
| `cross-artifact` | What documents, specs, code, tests, configuration and deployment share still agrees, also during rollout. |
