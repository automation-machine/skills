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
function failing(t: TestContext, messages: string[], { retries = 2, to = 'answer' } = {}) {
  const tmp = temporary(t), waits: number[] = [], ws = new Workspace(), out = path.join(tmp, 'out.txt');
  replace(t, waiting, 'pause', async (seconds: number) => { waits.push(seconds); return true; });
  write(path.join(tmp, 'messages.json'), JSON.stringify(messages));
  fakeAgent(tmp, `import fs from 'node:fs';
const messages = JSON.parse(fs.readFileSync('messages.json', 'utf8')), message = messages.shift();
fs.writeFileSync('messages.json', JSON.stringify(messages));
(message && '${to}' === 'stderr' ? process.stderr : process.stdout).write(message ?? 'fine');
process.exitCode = message ? 1 : 0;`, { answer: to === 'log' ? 'file' : 'stdout' });
  ws.dir = tmp;
  const runner = new Runner(ws, 30, retries);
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

test('a very long timeout is not taken for none', async () => {
  assert.equal((await run([process.execPath, '-e', ''], { timeout: 9_999_999 })).code, 0);
});

test('a finding with a malformed decision is still shown', () => {
  const f = { claim: 'c', evidence: 'e', impact: 'high', type: 'bug', origin: 'introduced', status: 'confirmed', disposition: 'decision-needed',
    decision: { options: 'keep or revert' }, source: {} };
  assert.match(renderFinding(f), /### Decide: c/);
});
