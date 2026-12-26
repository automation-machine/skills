import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as agents from '../scripts/agents.mts';
import { Timeout, pause, removeTree, run } from '../scripts/processes.mts';
import { read, write } from '../scripts/text.mts';
import { environment, fakeAgent, temporary, until } from './temporary.mts';

const node = process.execPath, windows = process.platform === 'win32';
const size = (file: string): number => { try { return fs.statSync(file).size; } catch { return 0; } };
/** Code that keeps adding to a file, so that a test can see whether it still runs. */
const beat = (file: string) => `setInterval(() => require('fs').appendFileSync(${JSON.stringify(file)}, 'x'), 40); setTimeout(() => process.exit(), 20000);`;
const stands = async (file: string) => {
  await new Promise(resolve => setTimeout(resolve, 400));
  const before = size(file);
  await new Promise(resolve => setTimeout(resolve, 400));
  return size(file) === before;
};

test('output and exit code are returned', async () => {
  assert.deepEqual(await run([node, '-e', 'process.stdout.write("ø\\r\\n🙂"); process.stderr.write("e"); process.exitCode = 3']),
    { code: 3, stdout: 'ø\n🙂', stderr: 'e' });
});

test('arguments and input arrive unchanged, and input is empty by default', async () => {
  const args = ['', 'a b', 'q"x', 'back\\', '%PATH%', '日本', '{"a":{}}', 'a&b|c>d^', "it's $X `t`", 'line\nbreak', '*'];
  const show = 'console.log(JSON.stringify([process.argv.slice(1), require("fs").readFileSync(0, "utf8")]))';
  assert.deepEqual(JSON.parse((await run([node, '-e', show, '--', ...args])).stdout), [args, '']);
  assert.deepEqual(JSON.parse((await run([node, '-e', show, '--'], { input: 'ø' })).stdout), [[], 'ø']);
});

test('a program that does not exist is an error', async () => {
  await assert.rejects(run([path.resolve('no-such-program')]), { code: 'ENOENT' });
});

test('a program in the directory that a command runs in is not used', async t => {
  const tmp = temporary(t);
  environment(t, { NoDefaultCurrentDirectoryInExePath: undefined }); // Claude Code sets it, and it hides the problem
  for (const name of ['git', 'git.exe']) fs.writeFileSync(path.join(tmp, name), 'planted', { mode: 0o755 });
  assert.match((await run(['git', '--version'], { cwd: tmp })).stdout, /^git version/);
});

test('a batch file before the program on PATH is passed over', { skip: !windows }, async t => {
  const tmp = temporary(t);
  write(path.join(tmp, 'git.cmd'), '@echo wrapper\r\n');
  environment(t, { PATH: tmp + path.delimiter + process.env.PATH });
  assert.match((await run(['git', '--version'])).stdout, /^git version/);
});

test('a timeout stops the agent and what it waits for, and keeps what was printed', async t => {
  const tmp = temporary(t), own = path.join(tmp, 'own'), child = path.join(tmp, 'child');
  fakeAgent(tmp, `import { createRequire } from 'node:module'; import { spawnSync, spawn } from 'node:child_process';
    const require = createRequire(import.meta.url); console.log('Sign in first');
    spawn(process.execPath, ['-e', ${JSON.stringify(beat(child))}], { stdio: 'inherit' }); ${beat(own)}`);
  const out = path.join(tmp, 'out.txt'), begin = Date.now();
  const call = agents.call('fake', 'prompt', tmp, 'p.md', out, 3);
  await assert.rejects(call, Timeout);
  assert.ok(size(own) && size(child), 'they never started, so this test proves nothing');
  assert.ok(Date.now() - begin < 8000);
  assert.ok(await stands(own) && await stands(child));
  assert.match(read(out + '.log'), /Sign in first/);
  assert.ok(!fs.existsSync(out));
});

test('something left in the background does not hold up the answer, and is stopped', { timeout: 15_000 }, async t => {
  const file = path.join(temporary(t), 'beat');
  // It inherits the output pipe and outlives the agent.
  const result = await run([node, '-e', `const c = require('child_process').spawn(process.execPath,
    ['-e', ${JSON.stringify(beat(file))}], { stdio: 'inherit', detached: ${windows} }); c.unref(); console.log('answer')`]);
  assert.deepEqual([result.code, result.stdout], [0, 'answer\n']);
  if (!windows) assert.ok(size(file) > 0 && await stands(file)); // Windows cannot find what has lost its parent
});

/** A process that runs an agent as the pipeline does, and says how that ended. */
function pipeline(tmp: string, file: string) {
  const script = write(path.join(tmp, 'host.mts'), `import { run, stopOnSignals, Stopped } from ${JSON.stringify(new URL('../scripts/processes.mts', import.meta.url).href)};
    import fs from 'node:fs'; stopOnSignals();
    const stopped = [];
    for (const code of [${JSON.stringify(beat(file))}, '']) await run([process.execPath, '-e', code]).catch(e => stopped.push(e instanceof Stopped));
    fs.writeFileSync(${JSON.stringify(file + '.end')}, stopped.join(' '));`);
  return spawn(node, [script], { stdio: 'ignore' });
}

test('signals stop the agent, but a closed terminal does not stop a review in the background', { skip: windows && 'POSIX signals' }, async t => {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    const tmp = temporary(t), file = path.join(tmp, 'beat'), child = pipeline(tmp, file);
    const ended = new Promise(resolve => child.once('exit', resolve));
    assert.ok(await until(() => size(file) > 0));
    child.kill('SIGHUP'); // as nohup, which Node itself does not respect
    assert.ok(!await stands(file));
    child.kill(signal);
    assert.equal(await ended, code);
    assert.ok(await stands(file));
    assert.match(read(file + '.end'), /^true true$/);
  }
});

test('the agent stops when the pipeline is ended by force', { skip: !windows && 'only Windows can promise this' }, async t => {
  const tmp = temporary(t), file = path.join(tmp, 'beat'), child = pipeline(tmp, file);
  assert.ok(await until(() => size(file) > 0));
  child.kill('SIGKILL');
  assert.ok(await stands(file));
});

test('stopping ends a wait at once', async t => {
  const tmp = temporary(t), script = write(path.join(tmp, 'wait.mts'), `import { pause, stopAll } from ${JSON.stringify(new URL('../scripts/processes.mts', import.meta.url).href)};
    setTimeout(stopAll, 100); console.log(await pause(60));`);
  assert.equal((await run([node, script], { timeout: 20 })).stdout, 'false\n');
});

test('waiting takes the time it should', async () => {
  const begin = Date.now();
  assert.equal(await pause(0.2), true);
  assert.ok(Date.now() - begin >= 190);
});

test('read-only files are deleted, and links are not followed', t => {
  const tmp = temporary(t), top = path.join(tmp, 'top'), kept = write(path.join(tmp, 'kept', 'a.txt'), 'x');
  fs.chmodSync(write(path.join(top, 'a', 'object'), 'x'), 0o444);
  fs.symlinkSync(path.dirname(kept), path.join(top, 'link'), 'junction');
  assert.equal(removeTree(top), true);
  assert.ok(!fs.existsSync(top) && fs.existsSync(kept));
  assert.equal(removeTree(top), true);
});
