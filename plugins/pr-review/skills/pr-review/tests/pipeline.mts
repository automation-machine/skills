// The whole pipeline with the mock agent, on a small repository of its own.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { run } from '../scripts/processes.mts';
import { isDirectory, read, write } from '../scripts/text.mts';
import type { Json } from '../scripts/workspace.mts';
import { temporary } from './temporary.mts';

const script = (name: string): string => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '../scripts', name)).href);

export type Work = { dir: string; stderr: string; text: (file: string) => string; json: (file: string) => any; has: (file: string) => boolean };

export function pipeline(t: TestContext) {
  const tmp = temporary(t), repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const git = (args: string[], { cwd = repo, input }: { cwd?: string; input?: string } = {}): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false',
      ...args], { cwd, input, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (files: Record<string, string>): void => {
    for (const [name, text] of Object.entries(files)) write(path.join(repo, name), text);
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'change']);
  };
  /** Commit a symbolic link, also where the file system has none. */
  const link = (name: string, target: string): void => {
    git(['update-index', '--add', '--cacheinfo', `120000,${git(['hash-object', '-w', '--stdin'], { input: target })},${name}`]);
    git(['commit', '-q', '-m', 'link']);
    git(['reset', '-q', '--hard']);
  };
  /** Start pr_review, without the long waits. `files` is how many files a part of the code review may have. */
  const start = (args: string[], { files = 40, env = {} }: { files?: number; env?: Record<string, string> } = {}) => {
    const code = `import { limits } from ${script('scope.mts')}; import { waiting } from ${script('runner.mts')};
      import { main } from ${script('review.mts')}; limits.files = ${files}; waiting.delays = [0]; process.exitCode = await main(process.argv.slice(1));`;
    return run([process.execPath, '--input-type=module', '-e', code, '--', ...args], { cwd: repo, env: { ...process.env, ...env }, timeout: 120 });
  };
  /** Review the feature branch. Keys of `mock` change how the mock agent behaves. */
  const review = async (args: string[] = [], { expected = 0, mock = {}, ...options }: { expected?: number; mock?: Record<string, string>;
    files?: number; env?: Record<string, string> } = {}): Promise<Work> => {
    const env = { ...options.env, ...Object.fromEntries(Object.entries(mock).map(([k, v]) => [`PR_REVIEW_MOCK_${k}`, v])) };
    const { code, stdout, stderr } = await start(['--agent', 'mock', '--base', 'main', '--workdir', path.join(tmp, 'work'), ...args], { ...options, env });
    assert.equal(code, expected, stderr);
    const dir = /^WORKDIR (.*)/.exec(stdout)![1]!, text = (file: string) => read(path.join(dir, file));
    return { dir, stderr, text, json: file => JSON.parse(text(file)), has: file => fs.existsSync(path.join(dir, file)) };
  };

  git(['init', '-q', '-b', 'main']);
  commit({ 'app.py': 'def f(x):\n    return x\n', '日本.md': '# Guide\n' });
  git(['checkout', '-q', '-b', 'feature']);
  commit({ 'app.py': 'def f(x):\n    return x[1:]\n', 'søg.md': '# Søgning\n' });
  return { tmp, repo, git, commit, link, start, review };
}

export const many = (count: number): Record<string, string> => Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/m${i}.py`, 'x = 1\n']));
export const folders = (dir: string): string[] => fs.readdirSync(dir).filter(name => isDirectory(path.join(dir, name)));
export const uids = (final: Json): string[] => final.findings.map((f: Json) => f.uid);
