import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { lines, write } from '../scripts/text.mts';
import type { Json } from '../scripts/workspace.mts';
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
  assert.match(report, /^\*\*Can be approved: no\. The review is incomplete\./m);
  assert.match(report, /intent 2 of 2, code 1 of 2/);
});

test('a file left unread with a reason is a limitation', async t => {
  const final = (await pipeline(t).review([], { mock: { UNREAD_FILE_STAGE: 'code' } })).json('final.json');
  assert.equal(final.complete, true);
  assert.ok(final.limitations.includes('code: not read: `søg.md`: Mock: generated file.'));
});

test('without a comparison of the findings, the review is still complete', async t => {
  const { review } = pipeline(t), mock = { CONFIRM_ALL: '1', SAME: 'Unvalidated path|AC-2 has no test', SETTLE: 'ask' };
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

test('the code review runs only when the intent review went well', async t => {
  const { review } = pipeline(t), ran = (work: { has: (file: string) => boolean }) => work.has('out/code.txt');
  const skipped = (work: { json: (file: string) => any }) => work.json('final.json').incomplete_reasons.find((r: string) => r.startsWith('Code review skipped'));
  assert.ok(ran(await review([], { mock: { GATE_VERDICT: 'uncertain' } })));
  // A confirmed breach of an accepted decision stops it, like a confirmed scope problem.
  const stopped = await review([], { expected: 2, mock: { GATE_VERDICT: 'confirmed', I2_TYPE: 'violation' } });
  assert.ok(!ran(stopped));
  assert.match(skipped(stopped), /resolve the confirmed intent finding\(s\) I2 first/);
  assert.deepEqual(stopped.json('final.json').intent_gate, ['intent:I2']);
  // So does a failed intent review, and a judge that fails on a finding that could stop the review.
  const failed = await review(['--retries', '0'], { expected: 1, mock: { FAIL_STAGE: 'intent' } });
  assert.ok(!ran(failed));
  assert.match(skipped(failed), /the intent review failed/);
  const unjudged = await review(['--retries', '0'], { expected: 2, mock: { FAIL_STAGE: 'judge-gate-b1' } });
  assert.ok(!ran(unjudged));
  assert.match(skipped(unjudged), /the judge failed on the intent finding\(s\) I2/);
  assert.ok(ran(await review(['--parallel', '--retries', '0'], { expected: 2, mock: { FAIL_STAGE: 'intent' } })));
});

test('open questions are settled before they reach the author', async t => {
  const { review } = pipeline(t), mock = { CONFIRM_ALL: '1', EMPTY: '' };
  const counts = async (settle: string, expected = 0, more = {}) => {
    const work = await review(['--only', 'intent'], { expected, mock: { ...mock, SETTLE: settle, ...more } });
    return { final: work.json('final.json'), report: work.text('report.md'), work };
  };
  const change = await counts('change');
  assert.deepEqual([change.final.finding_counts['decision-needed'], change.final.finding_counts['should-fix']], [0, 2]);
  assert.match(change.report, /Settled from the available information: Which transport should the README describe\? Mock: decision 007/);
  const kept = await counts('no-change');
  assert.deepEqual([kept.final.finding_counts['decision-needed'], kept.final.finding_counts.settled], [0, 1]);
  assert.match(kept.report, /## Questions settled from the available information \(no change needed\)/);
  const asked = await counts('ask');
  assert.equal(asked.final.finding_counts['decision-needed'], 1);
  assert.equal(asked.final.approvable, false);
  assert.match(asked.report, /^\*\*The intent review passed: no\. Fix the blockers and answer the 1 open question first\. The code review was not run, .*\*\*$/m);
  assert.match(asked.report, /Not settled by the available information: Mock: which transport is deployed/);
  // Without a confirmed question, no agent is started for it.
  assert.ok(!(await review(['--only', 'code'], { mock: { CONFIRM_ALL: '1' } })).has('inputs/judge-settle.json'));
  // Leaving one question out of the answer does not move the other answers.
  const partial = (await review(['--only', 'intent'], { expected: 2, mock: { CONFIRM_ALL: '1', I2_TYPE: 'question', SETTLE: 'skip,no-change' } })).json('final.json');
  assert.deepEqual([partial.finding_counts['decision-needed'], partial.finding_counts.settled, partial.stages['judge-settle']], [1, 1, 'failed']);
  // The question is given blinded, with the judge's reason; a failed stage leaves it with the author.
  const given = new Set(asked.work.json('inputs/judge-settle.json').findings.flatMap(Object.keys));
  assert.deepEqual([given.has('judge_reason'), given.has('decision'), given.has('stage'), given.has('agent')], [true, true, false, false]);
  const failed = await counts('change', 2, { FAIL_STAGE: 'judge-settle' });
  assert.deepEqual([failed.final.finding_counts['decision-needed'], failed.final.complete], [1, false]);
  // An answer that leaves a question out, or that breaks the format also after the repair, does the same.
  for (const more of [{ SETTLE: 'skip' }, { MALFORMED_STAGE: 'judge-settle' }]) {
    const { final, report } = await counts('change', 2, more);
    assert.deepEqual([final.finding_counts['decision-needed'], final.stages['judge-settle'], final.approvable], [1, 'failed', false], JSON.stringify(more));
    assert.ok(final.incomplete_reasons.includes('judge-settle failed'));
    assert.match(report, /^\*\*The intent review passed: no\. The review is incomplete\. Fix the blockers and answer the 1 open question first\. The code review was not run, .*\*\*$/m);
  }
});

test("when the review's time is used up, the report says so and shows what was not judged as unverified", async t => {
  const { review } = pipeline(t);
  // The intent review never ends; the code review does, but its findings find no time for a judge.
  const work = await review(['--parallel', '--max-time', '6'], { expected: 2, mock: { SLOW_STAGE: 'intent' } });
  const final = work.json('final.json'), status = work.text('status.txt');
  assert.match(status, /intent: FAILED \(stopped: the review's time limit of 6s is used up\)/);
  assert.match(status, /judge-r1-b1: FAILED \(not started: the review's time limit of 6s is used up\)/);
  assert.deepEqual([final.complete, final.approvable], [false, false]);
  assert.match(final.incomplete_reasons[0], /^The review's time limit of 6s was reached/);
  assert.ok(final.findings.length && final.findings.every((f: Json) => f.status === 'uncertain' && f.judge_failed && f.disposition === 'noted'));
  assert.match(work.text('report.md'), /^\*\*Can be approved: no\. The review is incomplete\.\*\*$/m);
  assert.match(work.text('report.md'), /\[critical, C101 wrong-result, unverified\]/);
  assert.equal((await review(['--max-time', '0'])).json('final.json').complete, true);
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

test('one part alone answers for itself, and without a judge there is no answer', async t => {
  const { review } = pipeline(t), headline = (work: { text(name: string): string }) => /^\*\*(.+)\*\*$/m.exec(work.text('report.md'))![1];
  const passed = await review(['--only', 'intent'], { mock: { EMPTY: '1' } }), final = passed.json('final.json');
  assert.deepEqual([final.review_passed, final.approvable, final.judged], [true, false, true]);
  assert.equal(final.approval_recommendation, headline(passed));
  assert.match(headline(passed)!, /^The intent review passed: yes\. No blocking issues found\. The code review was not run, /);
  assert.equal((await review(['--only', 'intent'], { mock: { CONFIRM_ALL: '1' } })).json('final.json').review_passed, false);
  assert.deepEqual([(await review([], { mock: { EMPTY: '1' } })).json('final.json')].map(f => [f.review_passed, f.approvable, f.judged]), [[true, true, true]]);

  // No judge: the findings are listed as they came, and nothing says that the review passed.
  const plain = await review(['--only', 'intent', '--no-judge']), listed = plain.json('final.json');
  assert.deepEqual([listed.review_passed, listed.approvable, listed.judged, listed.complete], [null, false, false, true]);
  assert.deepEqual(Object.keys(listed.stages), ['intent']);
  assert.ok(!('judge' in listed.agents) && listed.findings.length && listed.findings.every((f: Json) => f.status === 'unjudged'));
  assert.equal(listed.approval_recommendation, headline(plain));
  assert.match(headline(plain)!, new RegExp(`^The intent review found ${listed.findings.length} findings, not verified: no judge has checked them`));
  assert.match(plain.text('report.md'), /^## Findings \(not verified\)$/m);
  assert.doesNotMatch(plain.text('report.md'), /Can be approved|passed:/);

  // The judge alone, on that report: no reviewer runs.
  const judged = await review(['--only', 'external', '--external', path.join(plain.dir, 'report.md')]), checked = judged.json('final.json');
  assert.deepEqual(Object.keys(checked.stages).filter(stage => !stage.startsWith('judge')), ['external']);
  assert.ok(Object.keys(checked.stages).some(stage => stage.startsWith('judge-r1')) && checked.findings.length);
  assert.ok(checked.findings.every((f: Json) => f.stage === 'external' && f.status !== 'unjudged'));
  assert.deepEqual(Object.keys(checked.agents).sort(), ['external', 'judge']);
  // The code review alone, without a judge.
  const code = (await review(['--only', 'code', '--no-judge'])).json('final.json');
  assert.deepEqual([Object.keys(code.stages), code.judged, code.review_passed], [['code'], false, null]);
  assert.match(headline(judged)!, /^The external review passed: (yes|no)\. .* The intent and code reviews were not run, /);
  assert.equal(typeof checked.review_passed, 'boolean');
});

test('options that cannot work are refused before anything starts', async t => {
  const { start } = pipeline(t), refused = async (args: string[]) => {
    const { code, stdout, stderr } = await start(['--agent', 'mock', ...args]);
    assert.deepEqual([code, stdout], [2, ''], stderr);
    return stderr;
  };
  assert.match(await refused(['--only', 'external']), /--only external needs the review to judge: --external FILE/);
  assert.match(await refused(['--no-judge']), /--no-judge needs --only intent or --only code/);
  assert.match(await refused(['--only', 'external', '--external', 'x', '--no-judge']), /--no-judge needs/);
  assert.match(await refused(['--only', 'code', '--external', 'x', '--no-judge']), /--no-judge cannot be used with --external/);
});
