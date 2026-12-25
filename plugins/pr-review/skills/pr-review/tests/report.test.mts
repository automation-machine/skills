// The headline is what most people read, so each row of the README's table of recommendations is tested.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DISPOSITIONS } from '../scripts/findings.mts';
import { approvalRecommendation, renderReport, type Groups } from '../scripts/report.mts';
import type { Json } from '../scripts/workspace.mts';

const groups = (found: Partial<Groups> = {}): Groups => ({ ...Object.fromEntries(DISPOSITIONS.map(d => [d, []])), ...found }) as Groups;
const one: Json[] = [{ status: 'confirmed', impact: 'medium' }], serious: Json[] = [{ status: 'uncertain', impact: 'high' }];

test('the headline', () => {
  const cases: [found: Partial<Groups>, headline: string, incomplete: string][] = [
    [{ blocking: one, 'should-fix': one }, 'Changes requested: fix the blockers before approval.', 'Review incomplete. Changes requested: fix the blockers before approval.'],
    [{ blocking: one, 'decision-needed': one }, 'Changes requested: fix the blockers and resolve the decisions before approval.',
      'Review incomplete. Changes requested: fix the blockers and resolve the decisions before approval.'],
    [{ 'decision-needed': one, noted: serious }, 'Approval pending: a human decision is needed before merge.',
      'Review incomplete. Approval pending: a human decision is needed before merge.'],
    [{ noted: serious, 'should-fix': one }, 'Approval pending: verify the serious concerns before approval.', 'Review incomplete: approval pending.'],
    [{ noted: [{ status: 'confirmed', impact: 'high' }] }, 'Can be approved: no blocking issues found.', 'Review incomplete: approval pending.'],
    [{ 'should-fix': one, optional: one }, 'Can be approved with nonblocking issues.', 'Review incomplete: approval pending.'],
    [{ optional: one }, 'Can be approved: only optional nits.', 'Review incomplete: approval pending.'],
    [{}, 'Can be approved: no blocking issues found.', 'Review incomplete: approval pending.']];
  for (const [found, headline, incomplete] of cases) {
    const limited = headline + (headline.startsWith('Can be approved') ? ' Limitations apply; see below.' : '');
    assert.equal(approvalRecommendation(groups(found), []), headline);
    assert.equal(approvalRecommendation(groups(found), [], undefined, ['gap']), limited);
    assert.equal(approvalRecommendation(groups(found), ['failed'], undefined, ['gap']), incomplete);
  }
  assert.equal(approvalRecommendation(groups({ optional: one }), [], 'code'), 'Approval pending: only the code review was selected.');
  assert.match(renderReport('T', 'abc', groups(), [], ['gap']), /^\*\*Can be approved: no blocking issues found\. Limitations apply; see below\.\*\*$/m);
});
