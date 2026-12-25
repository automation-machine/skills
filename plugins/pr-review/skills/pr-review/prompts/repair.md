# Format repair for stage {{STAGE}}

Your earlier answer for this stage is in `out/{{STAGE}}.txt`. The instructions it followed are in `prompts/{{STAGE}}.md`. The pipeline rejected its JSON block for these reasons:

{{PROBLEMS}}

Do not review again and do not change the substance. Re-emit the same answer as exactly one fenced JSON block that satisfies the format in `prompts/{{STAGE}}.md`. Fix only what the reasons name:

- Map a value to the closest allowed value.
- Move explanations into the fields meant for them.
- Split a source entry that names several files into one entry per file.
- Complete a decision from the earlier answer's own reasoning (its `claim`, `evidence` and `resolution`): turn plain option strings into `option` objects, and fill missing `pros`, `cons` or `reason` from that reasoning, or with "Not stated in the original answer." when it gives none.

Never drop a question or decision because its `decision` fields are incomplete; a later stage settles it from the available information or passes it to the author. If any other finding cannot be expressed validly, drop it and say why in `not_checked`. Do not add findings, coverage results, sources or read files that the earlier answer did not contain; when it lacks `files_read` or `files_not_read`, use an empty array.
