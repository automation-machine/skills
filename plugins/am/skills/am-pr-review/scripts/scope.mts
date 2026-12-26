// What a review has to read: leave generated files out, and split a large change into parts.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { find } from './programs.mts';
import { compare } from './text.mts';

/** The recommended size of a part. */
export const limits = {
  /** About 40,000 tokens of diff, which leaves a reviewer room to read the surrounding code. */
  chars: 150_000,
  files: 40,
};

// Lockfiles cannot run by themselves. Other generated files, such as bundles, can: a file name alone must not
// exempt them, because the PR author chooses it. The target branch can, in .gitattributes.
const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'deno.lock',
  'poetry.lock', 'pipfile.lock', 'uv.lock', 'pdm.lock', 'cargo.lock', 'gemfile.lock', 'composer.lock', 'go.sum',
  'flake.lock', 'packages.lock.json', 'gradle.lockfile', 'podfile.lock', 'pubspec.lock', 'mix.lock',
  '.terraform.lock.hcl']);

/** Files the target branch marks `linguist-generated`, and other lockfiles. `-linguist-generated` keeps a lockfile in. */
export function generatedPaths(base: string, paths: string[]): { declared: Set<string>; lockfiles: Set<string> } {
  const fields = execFileSync(find('git'), ['check-attr', '-z', '--stdin', 'linguist-generated'],
    { cwd: base, input: paths.join('\0'), encoding: 'utf8', maxBuffer: Infinity }).split('\0');
  const marked = new Map<string, string>();
  for (let i = 0; i + 2 < fields.length; i += 3) marked.set(fields[i]!, fields[i + 2]!);
  const declared = new Set(paths.filter(p => ['set', 'true'].includes(marked.get(p) ?? '')));
  const lockfiles = new Set(paths.filter(p => !declared.has(p) && !['unset', 'false'].includes(marked.get(p) ?? '') &&
    LOCKFILES.has(path.posix.basename(p).toLowerCase())));
  return { declared, lockfiles };
}

/** The diff text of each entry. `one` fetches a single entry's diff when the patch cannot be matched up by order. */
export function fileDiffs(patch: Buffer, entries: string[][], one: (entry: string[]) => Buffer): string[] {
  const marker = 'diff --git ';
  // Split bytes, here as Latin-1: a lone carriage return in a changed line must not look like the start of a line.
  let sections = ('\n' + patch.toString('latin1')).split('\n' + marker).slice(1).map(part => marker + part);
  if (sections.length !== entries.length) { // for example a file replaced by a symlink, which gives two sections
    sections = entries.map(entry => one(entry).toString('latin1'));
  }
  return sections.map(s => Buffer.from(s, 'latin1').toString('utf8').replaceAll('\r\n', '\n').replace(/\n+$/, '') + '\n');
}

/**
 * Divide files, in path order so that neighbours stay together, into at most maxParts parts.
 *
 * `oversized` says that a part had to exceed the recommended size.
 */
export function planParts(sizes: [path: string, size: number][], maxParts: number,
  { chars = limits.chars, files = limits.files } = {}): { parts: string[][]; oversized: boolean } {
  const ordered = [...sizes].sort(([a], [b]) => compare(a, b));
  for (let scale = 1; ; scale *= 1.1) {
    const parts: string[][] = [];
    let used = 0;
    for (const [file, size] of ordered) {
      if (!parts.length || used + size > chars * scale || parts.at(-1)!.length >= files * scale) {
        parts.push([]);
        used = 0;
      }
      parts.at(-1)!.push(file);
      used += size;
    }
    if (parts.length <= Math.max(1, maxParts)) return { parts, oversized: scale > 1 || sizes.some(([, size]) => size > chars) };
  }
}
