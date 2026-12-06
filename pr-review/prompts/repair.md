# Format repair for stage {{STAGE}}

Your earlier answer for this stage is in `out/{{STAGE}}.txt`. The instructions it followed are in `prompts/{{STAGE}}.md`. The pipeline rejected its JSON block for these reasons:

{{PROBLEMS}}

Do not review again and do not change the substance. Re-emit the same answer as exactly one fenced JSON block that satisfies the format in `prompts/{{STAGE}}.md`. Fix only what the reasons name:

- Map a value to the closest allowed value.
- Move explanations into the fields meant for them.
- Split a source entry that names several files into one entry per file.

If a finding cannot be expressed validly, drop it and say why in `not_checked`. Do not add findings, coverage results or sources that the earlier answer did not contain.
