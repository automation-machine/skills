import assert from 'node:assert/strict';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { renderFinding } from '../scripts/report.mts';
import { Stopped, run } from '../scripts/processes.mts';
import { Runner, waiting } from '../scripts/runner.mts';
import { read, write } from '../scripts/text.mts';
import { Workspace } from '../scripts/workspace.mts';
import { fakeAgent, replace, temporary } from './temporary.mts';

/** An agent that fails with the given messages, one per attempt, and then succeeds. */
function failing(t: TestContext, messages: string[], { retries = 2, to = 'answer', maxTime = 0 } = {}) {
  const tmp = temporary(t), waits: number[] = [], ws = new Workspace(), out = path.join(tmp, 'out.txt');
  replace(t, waiting, 'pause', async (seconds: number) => { waits.push(seconds); return true; });
  write(path.join(tmp, 'messages.json'), JSON.stringify(messages));
  fakeAgent(tmp, `import fs from 'node:fs';
const messages = JSON.parse(fs.readFileSync('messages.json', 'utf8')), message = messages.shift();
fs.writeFileSync('messages.json', JSON.stringify(messages));
(message && '${to}' === 'stderr' ? process.stderr : process.stdout).write(message ?? 'fine');
process.exitCode = message ? 1 : 0;`, { answer: to === 'log' ? 'file' : 'stdout' });
  ws.dir = tmp;
  const runner = new Runner(ws, 30, retries, maxTime);
  const left = () => JSON.parse(read(path.join(tmp, 'messages.json'))).length;
  return { runner, waits, out, left, start: () => runner.runAgent('code', 'prompt', 'fake', tmp, 'p.md', out) };
}

test('a temporary failure is repeated until it works, after the documented waits', async t => {
  const { runner, waits, out, start } = failing(t, ['API Error: 529 Overloaded', 'API Error: Connection reset']);
  assert.equal(await start(), true);
  assert.deepEqual(runner.retried, { code: 2 });
  assert.equal(read(out), 'fine');
  assert.match(runner.events[0]!, /retry 1 of 2/);
  assert.ok(waits[0]! >= 30 && waits[0]! <= 38 && waits[1]! >= 120 && waits[1]! <= 150, String(waits));
});

test('attempts are limited', async t => {
  const { runner, start, left } = failing(t, Array(5).fill('API Error: 429 Too many requests'));
  assert.equal(await start(), false);
  assert.equal(left(), 2);
  assert.match(runner.events.at(-1)!, /after 3 attempts/);
});

for (const [what, message, retries] of [['with --retries 0', 'API Error: 529 Overloaded', 0],
  ['when it is permanent', 'Failed to authenticate. API Error: 401 Invalid bearer token', 2]] as const) {
  test(`a failure is not repeated ${what}`, async t => {
    const { start, left, waits } = failing(t, [message, message], { retries });
    assert.equal(await start(), false);
    assert.deepEqual([left(), waits], [1, []]);
  });
}

for (const to of ['log', 'stderr']) {
  test(`the error is also found in the ${to}`, async t => {
    assert.equal(await failing(t, ['ERROR: stream disconnected before completion'], { to }).start(), true);
  });
}

test('reviewed code in the log does not decide', async t => {
  const repeated = failing(t, ['if quota: raise Unauthorized  # billing\nERROR: stream disconnected before completion\n'], { to: 'log' });
  assert.equal(await repeated.start(), true);
  const { start, left } = failing(t, Array(2).fill('except TimeoutError:  # timed out, rate limit\nunknown model\n'), { to: 'log' });
  assert.equal(await start(), false);
  assert.equal(left(), 1);
});

test('an interrupt during the wait stops the review', async t => {
  const { start, left } = failing(t, Array(2).fill('API Error: 529 Overloaded'));
  replace(t, waiting, 'pause', async () => false);
  await assert.rejects(start(), Stopped);
  assert.equal(left(), 1);
});

test("no stage starts after the review's time limit, and one that runs is stopped at it", async t => {
  const tmp = temporary(t), ws = new Workspace(), out = path.join(tmp, 'out.txt');
  ws.dir = tmp;
  fakeAgent(tmp, 'setTimeout(() => {}, 60_000);');
  const slow = new Runner(ws, 30, 2, 2), started = performance.now();
  assert.equal(await slow.runAgent('code', 'prompt', 'fake', tmp, 'p.md', out), false);
  assert.ok(performance.now() - started < 20_000);
  assert.match(slow.events.at(-1)!, /code: FAILED \(stopped: the review's time limit of 2s is used up\)/);
  assert.equal(await slow.runAgent('judge', 'prompt', 'fake', tmp, 'p.md', out), false);
  assert.match(slow.events.at(-1)!, /judge: FAILED \(not started: the review's time limit of 2s is used up\)/);
  assert.equal(slow.outOfTime, true);
  assert.equal(new Runner(ws, 30).timeLeft(), Infinity);
  // Also when the limit leaves exactly as long as --timeout would give.
  const equal = new Runner(ws, 2, 0, 2);
  assert.equal(await equal.runAgent('code', 'prompt', 'fake', tmp, 'p.md', out), false);
  assert.match(equal.events.at(-1)!, /stopped: the review's time limit of 2s is used up/);
  assert.equal(equal.outOfTime, true);
});

test('a failure in the last second before the limit keeps its own reason', async t => {
  const tmp = temporary(t), ws = new Workspace(), out = path.join(tmp, 'out.txt');
  ws.dir = tmp;
  // The agent fails at a set moment, 0.7 seconds before the limit.
  write(path.join(tmp, 'until.txt'), String(Date.now() + 2500));
  fakeAgent(tmp, `import fs from 'node:fs';
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Number(fs.readFileSync('until.txt', 'utf8')) - Date.now()));
process.stdout.write('Failed to authenticate. API Error: 401 Invalid bearer token');
process.exitCode = 1;`);
  const runner = new Runner(ws, 30, 2, 3.2);
  assert.equal(await runner.runAgent('code', 'prompt', 'fake', tmp, 'p.md', out), false);
  assert.ok(runner.timeLeft() < 1, String(runner.timeLeft()));
  assert.match(runner.events.at(-1)!, /code: FAILED \(exit 1: .*401 Invalid bearer token/);
  assert.equal(runner.outOfTime, false);
});

test("a retry is not waited for when the wait would pass the review's time limit", async t => {
  const { runner, start, left, waits } = failing(t, Array(2).fill('API Error: 529 Overloaded'), { maxTime: 25 });
  assert.equal(await start(), false);
  // The stage failed for its own reason, so the report does not say that the limit stopped it.
  assert.deepEqual([left(), waits, runner.outOfTime], [1, [], false]);
  assert.match(runner.events.at(-1)!, /code: FAILED \(exit 1: .*529 Overloaded.*; not tried again: the wait of \d+s would pass the review's time limit of 25s\)/);
  // With time for the wait, it is tried again; and a failure of another kind keeps its own reason.
  assert.equal(await failing(t, ['API Error: 529 Overloaded'], { maxTime: 600 }).start(), true);
  const other = failing(t, ['Failed to authenticate. API Error: 401 Invalid bearer token'], { maxTime: 25 });
  assert.equal(await other.start(), false);
  assert.equal(other.runner.outOfTime, false);
  assert.match(other.runner.events.at(-1)!, /401 Invalid bearer token/);
});

test('a very long timeout is not taken for none', async () => {
  assert.equal((await run([process.execPath, '-e', ''], { timeout: 9_999_999 })).code, 0);
});

test('a finding with a malformed decision is still shown', () => {
  const f = { claim: 'c', evidence: 'e', impact: 'high', type: 'bug', origin: 'introduced', status: 'confirmed', disposition: 'decision-needed',
    decision: { options: 'keep or revert' }, source: {} };
  assert.match(renderFinding(f), /### Decide: c/);
});
