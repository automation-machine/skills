import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as agents from '../scripts/agents.mts';
import { refreshHead, snapshotUncommitted } from '../scripts/prepare.mts';
import { run } from '../scripts/processes.mts';
import { Runner, waiting } from '../scripts/runner.mts';
import { Budget, snapshotLocal, snapshotRemote } from '../scripts/sources.mts';
import { lines, posix, read, write } from '../scripts/text.mts';
import { Failure, Workspace } from '../scripts/workspace.mts';
import { pipeline } from './pipeline.mts';
import { replace } from './temporary.mts';

const windows = process.platform === 'win32';
const isLink = (file: string): boolean => fs.lstatSync(file).isSymbolicLink();

test('generated files are left out and named', async t => {
  const { git, commit, review } = pipeline(t);
  git(['checkout', '-q', 'main']);
  commit({ '.gitattributes': 'gen/** linguist-generated\n', 'gen/old.js': '1\n', 'src.js': '1\n2\n3\n' });
  git(['checkout', '-q', 'feature']);
  git(['merge', '-q', '--no-edit', 'main']);
  // The PR's own .gitattributes must not exempt anything.
  commit({ 'gen/old.js': '2\n', 'package-lock.json': '{}\n', 'evil.py': 'x\n',
    '.gitattributes': 'gen/** linguist-generated\nevil.py linguist-generated\n' });
  git(['mv', 'src.js', 'gen/moved.js']);
  git(['commit', '-q', '-m', 'change']);
  const work = await review(), final = work.json('final.json'), report = work.text('report.md');
  assert.deepEqual(final.generated_files, ['gen/old.js', 'package-lock.json']);
  assert.deepEqual(final.changed_files, ['.gitattributes', 'app.py', 'evil.py', 'gen/moved.js', 'søg.md']);
  assert.doesNotMatch(work.text('meta/diff.patch'), /package-lock/);
  assert.match(work.text('meta/diff-generated.patch'), /package-lock/);
  assert.match(report, /Generated files not reviewed \(1\): `gen\/old\.js`/);
  // A lockfile the project did not mark itself: an approval must carry the caveat.
  assert.ok(work.json('meta/preparation.json').limitations.some((l: string) => l.startsWith('Lockfiles not reviewed (1): `package-lock.json`')));
  assert.match(report.split('## Limitations')[1]!, /Lockfiles not reviewed/);
  assert.match((await review(['--prepare-only', '--include-generated'])).text('meta/changed-files.txt'), /package-lock\.json/);
});

test('a change of generated files alone is reviewed', async t => {
  const { git, commit, review } = pipeline(t);
  git(['checkout', '-q', '-b', 'bump', 'main']);
  commit({ 'uv.lock': 'x\n' });
  assert.equal((await review(['--prepare-only'])).text('meta/changed-files.txt'), 'uv.lock\n');
});

test('the prepared work directory', async t => {
  const { git, review } = pipeline(t);
  git(['mv', '日本.md', 'guide.md']);
  git(['commit', '-q', '-m', 'change']);
  const work = await review(['--prepare-only']);
  // A renamed file is listed once, by its new path.
  assert.deepEqual(lines(work.text('meta/changed-files.txt')).sort(), ['app.py', 'guide.md', 'søg.md']);
  const found = work.json('meta/artifacts.json').find((a: { path: string }) => a.path === 'søg.md');
  assert.deepEqual([found.kinds, found.exists_in_head], [['documentation'], true]);
  assert.match(work.text('meta/files.txt'), /A\tsøg\.md/);
  assert.match(work.text('meta/diff.patch'), /\+\+\+ b\/søg\.md/);
  assert.match(work.text('meta/files-index.txt'), /日本\.md/);

  const ws = new Workspace();
  ws.dir = work.dir;
  const typed = /Run git only as `(.+) <git arguments>`/.exec(new Runner(ws, 60).workHeader('claude'))![1]!;
  const shell = windows ? ['powershell', '-NoProfile', '-Command'] : ['bash', '-c'];
  const { code, stdout, stderr } = await run([...shell, `${typed} -C head log --format=%s -1`], { cwd: work.dir });
  assert.deepEqual([code, stdout.trim()], [0, 'change'], stderr);
  // The command in the prompt is the one that is allowed.
  replace(t, agents.host, 'program', (command: string) => [command]);
  replace(t, agents.host, 'claudeCommandsWork', () => true);
  assert.ok(agents.command('claude', 'prompt', work.dir, 'p.md', path.join(work.dir, 'out')).cmd.some(arg => arg.includes(`Bash(${typed}:*)`)));
});

test('links in the change do not lead out of the snapshot', { skip: windows && 'needs symbolic links' }, async t => {
  const { tmp, repo, git, review } = pipeline(t), secret = write(path.join(tmp, 'secret.txt'), 'outside-secret\n');
  const names = ['committed', 'staged', 'untracked'];
  for (const name of names) {
    fs.symlinkSync(secret, path.join(repo, name));
    if (name !== 'untracked') git(['add', name]);
    if (name === 'committed') git(['commit', '-q', '-m', 'change']);
  }
  const head = path.join((await review(['--prepare-only'])).dir, 'head');
  for (const name of names) {
    assert.ok(!isLink(path.join(head, name)), name);
    assert.equal(read(path.join(head, name)), secret);
    assert.match(git(['ls-tree', 'HEAD', name], { cwd: head }), /^120000 /);
  }
  assert.equal(git(['status', '--porcelain'], { cwd: head }), '');
});

test('untracked files are reviewed also when the snapshot would ignore them', async t => {
  // A linked .gitignore is a text file in the snapshot, and its target path then reads as a pattern.
  const { tmp, repo, git } = pipeline(t), ws = new Workspace();
  write(path.join(repo, '[x].log'), 'untracked\n');
  const linked = path.join(repo, '.gitignore'), { lstatSync, readlinkSync } = fs;
  if (windows) { // symbolic links need a privilege there, so only pretend
    write(linked, '');
    replace(t, fs, 'lstatSync', ((file: string, options: object) => file === linked ? { isSymbolicLink: () => true } : lstatSync(file, options)) as typeof lstatSync);
    replace(t, fs, 'readlinkSync', ((file: string, options: object) => file === linked ? Buffer.from('*.log') : readlinkSync(file, options)) as typeof readlinkSync);
  } else fs.symlinkSync('*.log', linked);
  Object.assign(ws, { repo, dir: path.join(tmp, 'ws'), headSha: 'x'.repeat(40) });
  git(['clone', '-q', repo, path.join(ws.dir, 'head')]);
  await snapshotUncommitted(ws);
  Object.assign(fs, { lstatSync, readlinkSync });
  const tree = git(['ls-tree', 'HEAD'], { cwd: path.join(ws.dir, 'head') });
  assert.match(tree, /\[x\]\.log/);
  assert.match(tree, /120000 blob \w+\t\.gitignore/);
});

test('documents reach the reviewers also through links', async t => {
  const { git, commit, link, review } = pipeline(t);
  git(['checkout', '-q', 'main']);
  commit({ 'docs/rules.md': '# Rules\nSee [more](more.md).\n', 'docs/more.md': '# More\n',
    'README.md': '[a](http://[server/x) [b](http://[server]:80/) [guide](日本.md)\n' }); // malformed links stop nothing
  link('AGENTS.md', 'docs/rules.md');
  link('CLAUDE.md', '../outside.md');
  git(['checkout', '-q', 'feature']);
  const info = (await review(['--prepare-only'])).json('meta/discovery.json');
  const reasons = new Map<string, string[]>(info.priority.map((item: { path: string; reasons: string[] }) => [item.path, item.reasons]));
  assert.ok(reasons.get('docs/rules.md')!.includes('repository or affected-module entry point (through the link AGENTS.md)'));
  assert.ok(reasons.get('docs/more.md')!.includes('linked from docs/rules.md'));
  assert.ok(reasons.has('日本.md'));
  assert.deepEqual(info.external_links.map((l: { url: string }) => l.url), ['http://[server/x', 'http://[server]:80/']);
  assert.deepEqual(info.unread_documents, ['CLAUDE.md']);
  assert.ok(info.limitations.includes('Not read automatically (symlink or oversized): CLAUDE.md'));
});

test('links in other repositories stay text', async t => {
  const { tmp, repo, git, link } = pipeline(t), sibling = path.join(tmp, 'sibling'), ws = new Workspace(), budget = new Budget(60);
  git(['checkout', '-q', 'main']);
  link('link', '../secret.txt');
  git(['clone', '-q', repo, sibling]);
  ws.dir = path.join(tmp, 'ws');
  await snapshotLocal(ws, 'local', sibling, budget);
  await snapshotRemote(ws, 'remote', posix(repo), budget);
  for (const name of ['local', 'remote']) {
    const file = path.join(ws.dir, 'sources', name, 'link');
    assert.ok(!isLink(file), name);
    assert.equal(read(file), '../secret.txt');
  }
});

test('the head is checked again after the review', async t => {
  const check = async (...answers: (string | Error)[]) => {
    const ws = new Workspace();
    let asked = 0;
    Object.assign(ws, { pr: { number: 1 }, headSha: 'abc' });
    await refreshHead(ws, async () => {
      const answer = answers[asked++]!;
      if (answer instanceof Error) throw answer;
      return answer;
    });
    return [ws.freshness, asked];
  };
  replace(t, waiting, 'pause', async () => true);
  assert.deepEqual(await check('{"headRefOid": "abc"}'), ['current', 1]);
  assert.deepEqual(await check('{"headRefOid": "new"}'), ['changed', 1]);
  assert.deepEqual(await check(new Failure('HTTP 502: Bad gateway'), '{"headRefOid": "abc"}'), ['current', 2]);
  assert.deepEqual(await check(new Failure('HTTP 401: Bad credentials')), ['unavailable', 1]);
  assert.deepEqual(await check(...Array(3).fill(new Failure('HTTP 502'))), ['unavailable', 3]);
});
