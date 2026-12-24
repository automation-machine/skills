import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { PIPELINE_FIELDS, validationErrors } from '../scripts/contract.mts';
import { deduplicate, disposition } from '../scripts/findings.mts';
import { renderFinding } from '../scripts/report.mts';
import { mergeParts } from '../scripts/review.mts';
import { Runner } from '../scripts/runner.mts';
import { json } from '../scripts/text.mts';
import { Workspace, type Json } from '../scripts/workspace.mts';
import { fakeAgent, temporary } from './temporary.mts';

function finding(uid: string, impact: string, changes: Json = {}): Json {
  const f = { uid, stage: 'code', type: 'bug', impact, status: 'confirmed', origin: 'introduced', needs_decision: false, file: 'a.py',
    line_start: 1, line_end: 3, claim: 'Slicing drops the first element.', ...changes };
  return { ...f, disposition: disposition(f) };
}
const unverified = { status: 'uncertain' }, decides = { needs_decision: true }, old = { origin: 'pre-existing' };

/** What stays, which must not depend on which reviewer answered first. */
function kept(...findings: Json[]): string[] {
  const [a, b] = [findings, findings.toReversed()].map(order => deduplicate(order.map(f => ({ ...f }))).map(f => f.uid).sort());
  assert.deepEqual(a, b);
  return a!;
}

test('duplicates collapse, and nothing the author must act on is lost', () => {
  assert.deepEqual(kept(finding('a', 'medium'), finding('b', 'low')), ['a']);
  assert.deepEqual(kept(finding('a', 'critical', unverified), finding('b', 'high', unverified)), ['a']);
  assert.deepEqual(kept(finding('blocker', 'high'), finding('unverified', 'critical', unverified)), ['blocker']);
  for (const [a, b] of [
    [finding('confirmed', 'medium'), finding('unverified', 'high', unverified)],
    [finding('nit', 'low'), finding('serious', 'critical', unverified)],
    [finding('blocker', 'high'), finding('decision', 'high', decides)],
    [finding('old', 'medium', old), finding('unverified', 'high', unverified)],
    [finding('old', 'high', old), finding('serious', 'high', unverified)],
    [finding('decision', 'medium', decides), finding('serious', 'critical', unverified)],
  ] as const) assert.deepEqual(kept(a, b), [a.uid, b.uid].sort());
});

test('a problem in other words collapses only when an agent grouped it', () => {
  const code = finding('code', 'high', { same_problem: 1 });
  const intent = finding('intent', 'medium', { stage: 'intent', type: 'drift', file: 'README.md', claim: 'The guide is wrong.' });
  assert.deepEqual(kept(code, intent), ['code', 'intent']);
  assert.deepEqual(kept(code, { ...intent, same_problem: 2 }), ['code', 'intent']);
  assert.deepEqual(kept(code, { ...intent, same_problem: 1 }), ['code']);
});

test('a group never hides two problems of one reviewer', () => {
  const other = { file: 'b.py', claim: 'Something else entirely.', same_problem: 1 };
  assert.deepEqual(kept(finding('a', 'high', { same_problem: 1 }), finding('b', 'medium', other)), ['a', 'b']);
  assert.deepEqual(kept(finding('intent', 'high', { stage: 'intent', same_problem: 1 }), finding('a', 'medium', other),
    finding('b', 'low', { ...other, file: 'c.py' })), ['b', 'intent']);
  // Two parts of a divided code review are two reviewers.
  assert.deepEqual(kept(finding('a', 'high', { same_problem: 1, part: 1 }), finding('b', 'medium', { ...other, part: 2 })), ['a']);
});

test('a group does not override what must stay visible', () => {
  const same = { stage: 'intent', same_problem: 1, claim: 'Other words.' };
  assert.deepEqual(kept(finding('nit', 'low', { same_problem: 1 }), finding('serious', 'critical', { ...unverified, ...same })), ['nit', 'serious']);
  assert.deepEqual(kept(finding('blocker', 'high', { same_problem: 1 }), finding('decision', 'high', { ...decides, ...same })), ['blocker', 'decision']);
});

test('a plain duplicate follows its finding into a group', () => {
  for (const stage of ['external', 'code']) { // also when the same reviewer wrote the plain duplicate
    assert.deepEqual(kept(finding('intent', 'high', { stage: 'intent', file: 'README.md', claim: 'Other words.', same_problem: 1 }),
      finding('code', 'medium', { same_problem: 1 }), finding('copy', 'low', { stage })), ['intent']);
  }
});

test('a decision names what was collapsed into it', () => {
  const decision = finding('a', 'high', { stage: 'intent', ...decides, source: {}, same_problem: 1 });
  deduplicate([decision, finding('b', 'medium', { ...decides, ...old, file: 'b`x`.py', claim: 'Second\nview.', same_problem: 1 })]);
  assert.ok(renderFinding(decision).includes('Also reported as: `` b`x`.py:1-3 `` (pre-existing): Second view.'));
});

test('the format of a group', () => {
  const errors = (...groups: Json[]) => validationErrors({ groups }, 'groups', 'judge-duplicates');
  const good = { id: 'G1', findings: ['D1', 'D2'], reason: 'One fix.' };
  assert.deepEqual([errors(), errors(good)], [[], []]);
  for (const bad of [{ ...good, findings: ['D1'] }, { ...good, findings: 'D1' }, { ...good, findings: [1, 2] }, { ...good, findings: ['D1', 'D1'] },
    { ...good, reason: '' }, { id: 'G1' }]) assert.notDeepEqual(errors(bad), [], json(bad));
  assert.match(errors(good, { ...good, id: 'G2', findings: ['D2', 'D3'] })[0]!, /D2 is listed more than once/);
});

test('an answer cannot say what may be collapsed', async t => {
  const tmp = temporary(t), ws = new Workspace();
  const raw = { id: 'X1', claim: 'c', evidence: 'e', type: 'bug', impact: 'low', origin: 'introduced', part: 2, same_problem: 1, also_reported_by: ['x'] };
  fakeAgent(tmp, `console.log('\`\`\`json\\n' + ${JSON.stringify(json({ summary: '', not_checked: [], findings: [raw] }))} + '\\n\`\`\`');`, { answer: 'stdout' });
  ws.dir = tmp;
  const data = await new Runner(ws, 30).call('fake', 'external', path.join(tmp, 'p.md'), 'findings');
  assert.equal(data!.findings[0].id, 'X1');
  assert.deepEqual(PIPELINE_FIELDS.filter(field => field in data!.findings[0]), []);
});

// ------------------------------------------------------------------ parts

const answer = (checks: string[], files: string[]): Json => ({ summary: '', findings: [], sources: [], files_read: files, files_not_read: [],
  coverage: checks.map(check => ({ check, status: 'pass', reason: 'r' })), missing_context: [], not_checked: [] });

function merge(...answers: (Json | null)[]) {
  const ws = new Workspace();
  ws.parts = ['a.py', 'b.py'].map(file => ({ files: [file], checks: ['implementation'] }));
  return { merged: mergeParts(ws, answers), incomplete: ws.incomplete };
}

test("one part cannot hide another part's missing check, or vouch for its file", () => {
  const both = ['implementation', 'cross-artifact'];
  assert.deepEqual(merge(answer(both, ['a.py']), answer(both, ['b.py'])).incomplete, []);
  assert.deepEqual(merge(answer(both, ['a.py']), answer(['cross-artifact'], ['b.py'])).incomplete,
    ['code part 2: No coverage result for implementation']);
  assert.deepEqual(merge(answer([], ['a.py', 'b.py']), answer([], [])).merged!.files_read, ['a.py']);
  assert.equal(merge(null, null).merged, null);
});
