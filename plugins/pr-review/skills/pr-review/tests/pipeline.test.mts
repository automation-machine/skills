import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { lines, write } from '../scripts/text.mts';
import { folders, pipeline } from './pipeline.mts';

test('a full run with uncommitted changes deletes its snapshots', async t => {
  const { repo, git, review } = pipeline(t);
  write(path.join(repo, 'extra.txt'), 'uncommitted\n');
  write(path.join(repo, 'app.py'), 'def f(x):\n    return x[2:]\n');
  for (const [key, value] of [['diff.noprefix', 'true'], ['diff.external', 'false']]) git(['config', key!, value!]); // the user's taste
  const before = git(['status', '--porcelain']), work = await review(), status = lines(work.text('status.txt'));
  assert.deepEqual(folders(work.dir).filter(name => ['base', 'before', 'head'].includes(name)), []);
  assert.equal(work.json('final.json').complete, true);
  assert.match(status[0]!, /preparing/);
  assert.equal(status.at(-1), 'FINISHED');
  assert.equal(git(['status', '--porcelain']), before);
  assert.match(work.text('meta/diff.patch'), /\+uncommitted/);
});

test('a run without any result fails', async t => {
  const work = await pipeline(t).review(['--only', 'code'], { expected: 1, mock: { FAIL_STAGE: 'code' } });
  assert.match(lines(work.text('status.txt')).at(-1)!, /^FAILED/);
});

test('a retry is recorded and can be turned off', async t => {
  const { review } = pipeline(t), mock = { OVERLOADED_ONCE_STAGE: 'code' };
  const final = (await review([], { mock })).json('final.json');
  assert.deepEqual([final.complete, final.retries], [true, { code: 1 }]);
  await review(['--retries', '0'], { expected: 2, mock });
  await review([], { expected: 2, mock, env: { PR_REVIEW_RETRIES: '0' } });
});

test('a partial review is incomplete, not failed', async t => {
  await pipeline(t).review([], { expected: 2, mock: { FAIL_STAGE: 'code' } });
});

test('a skipped file makes the review incomplete', async t => {
  const work = await pipeline(t).review([], { expected: 2, mock: { OMIT_FILE_STAGE: 'code' } }), report = work.text('report.md');
  assert.deepEqual(work.json('final.json').incomplete_reasons, ['code: 1 of 2 changed files not accounted for: `søg.md`']);
  assert.match(report, /Review incomplete\./);
  assert.match(report, /intent 2 of 2, code 1 of 2/);
});

test('a file left unread with a reason is a limitation', async t => {
  const final = (await pipeline(t).review([], { mock: { UNREAD_FILE_STAGE: 'code' } })).json('final.json');
  assert.equal(final.complete, true);
  assert.ok(final.limitations.includes('code: not read: `søg.md`: Mock: generated file.'));
});

test('without a comparison of the findings, the review is still complete', async t => {
  const { review } = pipeline(t), mock = { CONFIRM_ALL: '1', SAME: 'Unvalidated path|AC-2 has no test' };
  const merged = await review(['--parallel'], { mock });
  const failed = await review(['--parallel'], { mock: { ...mock, FAIL_STAGE: 'judge-duplicates' } });
  const [a, b] = [merged, failed].map(work => work.json('final.json'));
  assert.deepEqual([a.complete, b.complete], [true, true]);
  assert.deepEqual([a.finding_counts['should-fix'], b.finding_counts['should-fix']], [0, 1]);
  assert.match(merged.text('report.md'), /Also reported as: `app\.py:1-3`: AC-2 has no test/);
  assert.doesNotMatch(merged.text('report.md'), /may be listed twice/);
  assert.match(failed.text('report.md'), /the same problem may be listed twice/);
  assert.deepEqual(a.findings.find((f: { uid: string }) => f.uid === 'code:C3').also_reported_by, ['intent:I1']);
  // The comparison is blinded.
  const given = new Set(merged.json('inputs/judge-duplicates.json').findings.flatMap(Object.keys));
  assert.deepEqual(['stage', 'agent', 'uid', 'status'].filter(key => given.has(key)), []);
  // It is not made when one reviewer has all the findings.
  assert.ok(!(await review(['--only', 'code'])).has('inputs/judge-duplicates.json'));
});

test('a wrong agent is reported before the review starts', async t => {
  const { start } = pipeline(t);
  for (const option of ['--agent', '--judge-agent']) {
    const { code, stdout, stderr } = await start(['--agent', 'mock', option, 'nope']);
    assert.deepEqual([code, stdout], [1, '']);
    assert.match(stderr, /^Unknown agent 'nope'\. Known agents: claude, codex, copilot, opencode/);
    assert.doesNotMatch(stderr, /\n +at /);
  }
});
