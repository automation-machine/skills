// Small Git repositories for the tests, with the same commit IDs each time.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const FIXED = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

export function git(repo: string, args: string[], input?: string): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: repo, env: { ...process.env, ...FIXED }, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

type Files = Record<string, string | Buffer | null>;
/** Commit through the index, so that names which Windows cannot store are in the history as well. */
export function commit(repo: string, message: string, files: Files, links: Record<string, string> = {}): void {
  const lines: string[] = [];
  const all = [...Object.values(files).filter(content => content !== null), ...Object.values(links)];
  const written = all.map((content, i) => {
    const file = path.join(repo, '.git', `blob${i}`);
    fs.writeFileSync(file, content);
    return file;
  });
  const ids = git(repo, ['hash-object', '-w', '--no-filters', '--stdin-paths'], written.join('\n') + '\n').split('\n');
  const blob = (content: string | Buffer) => ids[all.indexOf(content)]!;
  for (const [name, content] of Object.entries(files)) {
    lines.push(content === null ? `0 ${'0'.repeat(40)}\t${name}` : `100644 ${blob(content)}\t${name}`);
  }
  for (const [name, target] of Object.entries(links)) lines.push(`120000 ${blob(target)}\t${name}`);
  git(repo, ['update-index', '-z', '--index-info'], lines.map(l => l + '\0').join(''));
  git(repo, ['commit', '-q', '-m', message]);
}

