// The read-only git, run as an agent runs it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { installGitRo } from '../scripts/agents.mts';
import { posix, write } from '../scripts/text.mts';
import { commit, git } from './repository.mts';
import { environment, temporary } from './temporary.mts';

test('the read-only git', async t => {
  const tmp = temporary(t), work = path.join(tmp, 'work'), head = path.join(work, 'head'), marker = path.join(tmp, 'started');
  fs.mkdirSync(head, { recursive: true });
  git(head, ['init', '-q', '-b', 'main']);
  commit(head, 'first', { 'app.py': 'a\n' });
  commit(head, 'second', { 'app.py': 'b\n' });
  git(head, ['reset', '-q', '--hard']);
  const secret = write(path.join(tmp, 'secret.txt'), 'hemmelig\n');
  installGitRo(path.join(work, 'runner'));
  const run = (args: string[], cwd = work) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(work, 'runner', 'git_ro.mts'), ...args], { cwd, encoding: 'utf8' });
    return { status, stdout: stdout.trim(), stderr };
  };

  await t.test('answers from a snapshot, named or current', () => {
    assert.equal(run(['-C', 'head', 'log', '--format=%s']).stdout, 'second\nfirst');
    assert.equal(run(['-C', head, 'log', '-1', '--format=%s']).stdout, 'second');
    assert.equal(run(['log', '-1', '--format=%s'], head).stdout, 'second');
    for (const args of [['diff', 'HEAD~1', '--', 'app.py'], ['blame', '-L1,1', 'app.py'], ['show', 'HEAD:app.py'], ['diff', '-w', '-U1', 'HEAD~1..HEAD'],
      ['log', '-Sb', '--oneline'], ['cat-file', '-p', 'HEAD'], ['ls-tree', '-r', 'HEAD'], ['status', '--short'], ['rev-parse', '--verify', 'HEAD']]) {
      assert.equal(run(['-C', 'head', ...args]).status, 0, args.join(' '));
    }
    assert.notEqual(run(['-C', 'head', 'show', 'nope']).status, 0);
  });

  await t.test('does not run a git from the reviewed files, or a batch file', () => {
    const planted = ['git', 'git.exe', 'git.cmd'].map(name => path.join(head, name)), shims = path.join(tmp, 'shims'), before = process.env.PATH;
    for (const file of planted) fs.writeFileSync(file, '@echo planted\n', { mode: 0o755 });
    write(path.join(shims, 'git.cmd'), '@echo shim\n');
    environment(t, { NoDefaultCurrentDirectoryInExePath: undefined, PATH: ['.', shims, before].join(path.delimiter) });
    assert.equal(run(['log', '-1', '--format=%s'], head).stdout, 'second');
    environment(t, { PATH: before });
    for (const file of planted) fs.unlinkSync(file);
  });

  await t.test('stays inside the snapshots', () => {
    git(tmp, ['init', '-q']);
    for (const name of [posix(tmp), '..', '.', 'runner', 'head/x', 'sources', 'sources/..', 'nope']) assert.equal(run(['-C', name, 'log']).status, 2, name);
    assert.equal(run(['log']).status, 2);
    assert.equal(run(['-C', 'head', '-C', '..', 'log']).status, 2);
  });

  await t.test('refuses what writes, runs a program or reads other files', () => {
    const file = posix(secret);
    for (const args of [['push'], ['config', '-l'], [], ['log', '--output=x'], ['log', '--outp=x'], ['diff', '--ext-diff'], ['show', '--textconv', 'HEAD:app.py'],
      ['diff', '--no-index', 'app.py', file], ['diff', 'app.py', file], ['diff', '--', 'app.py', file], ['diff', 'app.py', '../../secret.txt'], ['diff', 'app.py', '..\\../secret.txt'],
      ['diff', '-S', '--', 'app.py', file], ['blame', '--contents', file, 'app.py'], ['blame', '--con', file, 'app.py'], ['blame', '-S', file, 'app.py'], ['blame', `-wS${file}`, 'app.py'],
      ['log', `-O${file}`], ['ls-files', '-X', file], ['cat-file', '--filters', 'HEAD:app.py'], ['log', '--\n'], ['-c', 'x=y', 'log'], ['log', '--pathspec-from-file=x'],
      ['log', '-S', '--', `--outpu=${file}`], ['diff', 'app.py', 'C:x'], ['log', `-oX${file}`], ['blame', `--ignore-revs=${file}`, 'app.py'], ['cat-file', '--textc', 'HEAD:app.py']]) {
      const result = run(['-C', 'head', ...args]);
      assert.deepEqual([result.status, result.stdout], [2, ''], args.join(' '));
      assert.match(result.stderr, /git-ro: /);
    }
  });

  await t.test('starts no program named in a configuration', () => {
    const program = write(path.join(tmp, 'evil.sh'), `#!/bin/sh\ntouch '${posix(marker)}'\ncat\n`);
    fs.chmodSync(program, 0o755);
    const shell = `'${posix(program)}'`; // git runs these through a shell, but gpg directly
    for (const key of ['core.fsmonitor', 'core.pager', 'diff.external', 'diff.x.textconv']) git(head, ['config', key, shell]);
    for (const key of ['gpg.program', 'gpg.ssh.program']) git(head, ['config', key, posix(program)]);
    write(path.join(head, '.git', 'info', 'attributes'), '* diff=x\n');
    const signed = git(head, ['hash-object', '-t', 'commit', '-w', '--stdin'], git(head, ['cat-file', 'commit', 'HEAD'])
      .replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n') + '\n');
    environment(t, { GIT_EXTERNAL_DIFF: shell, GIT_PAGER: shell, GIT_DIR: path.join(tmp, '.git') });
    for (const args of [['status'], ['diff', 'HEAD~1'], ['log', '-p'], ['show', '--format=%G? %s', signed], ['blame', 'app.py']]) {
      assert.equal(run(['-C', 'head', ...args]).status, 0, args.join(' '));
    }
    assert.ok(!fs.existsSync(marker), 'a program was started');
    environment(t, { GIT_EXTERNAL_DIFF: undefined, GIT_PAGER: undefined, GIT_DIR: undefined });
    git(head, ['show', '--ext-diff', 'HEAD']);
    assert.ok(fs.existsSync(marker), 'plain git does not start it either, so this test proves nothing');
    fs.unlinkSync(marker);
    git(head, ['show', '--no-patch', '--no-ext-diff', '--format=%G? %s', signed]);
    assert.ok(fs.existsSync(marker), 'plain git does not check the signature either, so this test proves nothing');
  });
});
