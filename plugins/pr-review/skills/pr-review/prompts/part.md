# Your part of a large change

This change is split between {{TOTAL}} code reviewers. You review part {{PART}}.

- Your files are listed in `{{FILES}}`, and their diff is in `{{DIFF}}`. Read these instead of `meta/changed-files.txt` and `meta/diff.patch`.
- Review every file in your part. Other reviewers cover the rest; do not review it for them.
- Your files may depend on changes in other parts. `head/` has the whole change, and `meta/diff.patch` has its diff. Check callers, contracts and data that cross the boundary, and report a problem there when a file in your part is one side of it.
- Give coverage and file lists for your part only.

