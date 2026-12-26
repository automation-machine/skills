// The headline is what most people read, so each row of the README's table of recommendations is tested.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DISPOSITIONS } from '../scripts/findings.mts';
import path from 'node:path';
import { SKILL_DIR } from '../scripts/agents.mts';
import { approval, approvalRecommendation, renderFinding, renderReport, type Groups } from '../scripts/report.mts';
import { read } from '../scripts/text.mts';
import type { Json } from '../scripts/workspace.mts';

const groups = (found: Partial<Groups> = {}): Groups => ({ ...Object.fromEntries(DISPOSITIONS.map(d => [d, []])), ...found }) as Groups;
const README = read(path.join(SKILL_DIR, 'README.md'));
const one: Json[] = [{ status: 'confirmed', impact: 'medium' }], serious: Json[] = [{ status: 'uncertain', impact: 'high' }];

test('the headline', () => {
  const cases: [found: Partial<Groups>, approvable: boolean, remark: string][] = [
    [{ blocking: one, 'should-fix': one }, false, 'Fix the blockers first.'],
    [{ blocking: one, 'decision-needed': one }, false, 'Fix the blockers and answer the 1 open question first.'],
    [{ 'decision-needed': [...one, ...one], noted: serious }, false,
      'The author must answer 2 open questions first: the available information does not settle them.'],
    [{ noted: serious, 'should-fix': one }, false, 'Verify the serious unverified concerns first.'],
    [{ noted: [{ status: 'confirmed', impact: 'high' }] }, true, 'No blocking issues found.'],
    [{ 'should-fix': one, optional: one, settled: one }, true, 'Nonblocking issues remain.'],
    [{ optional: one }, true, 'Only optional nits remain.'],
    [{ settled: one }, true, 'No blocking issues found.']];
  for (const [found, approvable, remark] of cases) {
    const headline = `Can be approved: ${approvable ? 'yes' : 'no'}. ${remark}`;
    assert.equal(approvalRecommendation(groups(found), []), headline);
    assert.equal(approval(groups(found), []).approvable, approvable);
    assert.equal(approvalRecommendation(groups(found), [], undefined, ['gap']), headline + (approvable ? ' Limitations apply; see below.' : ''));
    // An incomplete review is never approvable, and still names blockers and open questions.
    assert.equal(approvalRecommendation(groups(found), ['failed'], undefined, ['gap']),
      `Can be approved: no. The review is incomplete.${found.blocking || found['decision-needed'] ? ' ' + remark : ''}`);
    // The README's table has every remark; a count is written out there.
    if (!/\d/.test(remark)) assert.ok(README.includes(remark), remark);
  }
  // One reviewer alone answers for its own review: it can pass, but the change is not approvable on it.
  const alone = ' review was not run, so this does not say whether the change can be approved.';
  assert.equal(approvalRecommendation(groups({ optional: one }), [], 'code'), 'The code review passed: yes. Only optional nits remain. The intent' + alone);
  assert.equal(approvalRecommendation(groups({ blocking: one }), [], 'intent'), 'The intent review passed: no. Fix the blockers first. The code' + alone);
  assert.deepEqual(approval(groups(), [], 'intent'), { approvable: false, passed: true, remark: 'No blocking issues found.' });
  assert.ok(README.includes('The intent review passed: yes') && README.includes(alone.trim()));
  assert.match(renderReport('T', 'abc', groups(), [], ['gap']), /^\*\*Can be approved: yes\. No blocking issues found\. Limitations apply; see below\.\*\*$/m);
});

test('a settled question is shown with its answer, and an open one with what is missing', () => {
  const decision = { question: 'Keep it?', options: [{ option: 'Yes.', pros: 'P.', cons: 'C.' }, { option: 'No.', pros: 'P.', cons: 'C.' }],
    recommended: 1, reason: 'R.' };
  const f = { claim: 'It matters.', evidence: 'Detail.', impact: 'high', type: 'question', origin: 'introduced', status: 'confirmed', file: 'a.py',
    line_start: 1, line_end: 1, source: {}, resolution: 'Old.', decision };
  const settlement = { outcome: 'settled', option: 2, answer: 'No.', evidence: 'docs/a.md:3', resolution: 'Remove it.' };
  const change = renderFinding({ ...f, disposition: 'blocking', settled: 'change', settlement });
  assert.match(change, /^### \[high\] `a\.py:1`: It matters\.\n\nSettled from the available information: Keep it\? No\.\n\ndocs\/a\.md:3\n/);
  assert.ok(change.includes('Remove it.') && !change.includes('Old.'));
  const kept = renderFinding({ ...f, disposition: 'settled', settled: 'no-change', settlement: { ...settlement, resolution: null } });
  assert.equal(kept, '### `a.py:1`: Keep it?\n\nNo.\n\ndocs/a.md:3\n');
  const open = renderFinding({ ...f, disposition: 'decision-needed', settlement: { outcome: 'ask-author', missing: 'The deployed transport.' } });
  assert.match(open, /### Decide: Keep it\?[^]*Not settled by the available information: The deployed transport\./);
});
