"""What a review has to read: leave generated files out, and split a large change into parts."""
from __future__ import annotations

import subprocess
from pathlib import Path, PurePosixPath
from typing import Callable

# About 40,000 tokens of diff, which leaves a reviewer room to read the surrounding code.
PART_CHARS = 150_000
PART_FILES = 40

# Lockfiles cannot run by themselves. Other generated files, such as bundles, can: a file name alone must not
# exempt them, because the PR author chooses it. The target branch can, in .gitattributes.
LOCKFILES = {
    'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'deno.lock',
    'poetry.lock', 'pipfile.lock', 'uv.lock', 'pdm.lock', 'cargo.lock', 'gemfile.lock', 'composer.lock', 'go.sum',
    'flake.lock', 'packages.lock.json', 'gradle.lockfile', 'podfile.lock', 'pubspec.lock', 'mix.lock',
    '.terraform.lock.hcl'}


def generated_paths(base: Path, paths: list[str]) -> tuple[set[str], set[str]]:
    """(files the target branch marks `linguist-generated`, other lockfiles). `-linguist-generated` keeps a lockfile in."""
    result = subprocess.run(['git', 'check-attr', '-z', '--stdin', 'linguist-generated'], cwd=base, check=True,
                            input='\0'.join(paths).encode('utf-8', 'surrogateescape'), capture_output=True)
    fields = result.stdout.decode('utf-8', 'surrogateescape').split('\0')
    marked = dict(zip(fields[0::3], fields[2::3]))
    declared = {p for p in paths if marked.get(p) in ('set', 'true')}
    return declared, {p for p in paths if p not in declared and marked.get(p) not in ('unset', 'false')
                      and PurePosixPath(p).name.lower() in LOCKFILES}


def file_diffs(patch: bytes, entries: list[list[str]], one: Callable[[list[str]], bytes]) -> list[str]:
    """The diff text of each entry. `one` fetches a single entry's diff when the patch cannot be matched up by order."""
    marker = b'diff --git '
    # Split bytes: a lone carriage return inside a changed line must not look like the start of a line.
    sections = [marker + part for part in (b'\n' + patch).split(b'\n' + marker)[1:]]
    if len(sections) != len(entries):  # for example a file replaced by a symlink, which gives two sections
        sections = [one(entry) for entry in entries]
    return [s.decode('utf-8', 'replace').replace('\r\n', '\n').rstrip('\n') + '\n' for s in sections]


def plan_parts(sizes: list[tuple[str, int]], max_parts: int) -> tuple[list[list[str]], bool]:
    """Divide files, in path order so that neighbours stay together, into at most max_parts parts.

    Returns the parts, and whether they had to exceed the recommended size to stay within max_parts.
    """
    scale = 1.0
    while True:
        parts: list[list[str]] = []
        used = 0
        for path, size in sorted(sizes):
            if not parts or used + size > PART_CHARS * scale or len(parts[-1]) >= PART_FILES * scale:
                parts.append([])
                used = 0
            parts[-1].append(path)
            used += size
        if len(parts) <= max(1, max_parts):
            return parts, scale > 1 or any(size > PART_CHARS for _, size in sizes)
        scale *= 1.1
