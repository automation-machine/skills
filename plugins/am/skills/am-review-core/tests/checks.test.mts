// The catalog of checks: checks/intent.md and checks/code.md, and what is built from them.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { SKILL_DIR } from '../scripts/agents.mts';
import { catalog, checkLabel, checksOf, renderChecks, skipped } from '../scripts/checks.mts';
import { validationErrors } from '../scripts/contract.mts';
import { read } from '../scripts/text.mts';
import { Exit } from '../scripts/workspace.mts';
import { pipeline } from './pipeline.mts';

const LENSES = { intent: ['intent', 'architecture', 'evidence', 'documentation'], code: ['correctness', 'security', 'maintainability'] };

test('every check has an ID of its own, a name and a lens of its review', () => {
  const all = catalog();
  assert.ok(checksOf('intent').length > 10 && checksOf('code').length > 10);
  assert.equal(new Set(all.map(c => c.id)).size, all.length);
  assert.equal(new Set(all.map(c => c.name)).size, all.length);
  for (const check of all) {
    assert.match(check.id, check.review === 'intent' ? /^I\d{3}$/ : /^C\d{3}$/);
    assert.match(check.name, /^[a-z][a-z-]+$/);
    assert.ok(LENSES[check.review].includes(check.lens) && check.text.length > 20, check.id);
    // The hundred says the lens, so a new check has an obvious place.
    assert.equal(Number(check.id[1]), LENSES[check.review].indexOf(check.lens) + 1, check.id);
  }
  // Every row of the tables is read: none is lost to a typo in its ID.
  for (const review of ['intent', 'code'] as const) {
    const rows = read(path.join(SKILL_DIR, 'checks', `${review}.md`)).split('\n').filter(line => line.startsWith('| `'));
    assert.equal(rows.length, checksOf(review).length);
  }
});

test('a prompt lists exactly the checks that are not left out', () => {
  const all = renderChecks('intent');
  for (const check of checksOf('intent')) assert.ok(all.includes(`- \`${check.id}\` ${check.name}: ${check.text}`), check.id);
  assert.match(all, /^\*\*Intent\.\*\*\n\n- `I101`/);
  const less = renderChecks('intent', ['I102', 'I401', 'I402', 'I403']);
  assert.ok(!less.includes('I102') && less.includes('I101') && !less.includes('**Documentation.**'));
  assert.deepEqual(skipped(['i102, C201', '', 'I102']), ['C201', 'I102']);
  assert.throws(() => skipped(['I999']), (error: unknown) => error instanceof Exit && /Unknown check I999/.test(error.message));
  assert.deepEqual([checkLabel('I102'), checkLabel('X1'), checkLabel(null)], ['I102 scope', '', '']);
  for (const name of ['intent', 'code']) assert.ok(read(path.join(SKILL_DIR, 'prompts', `${name}-reviewer.md`)).includes('{{CATALOG}}'));
});

test('a finding names a check that exists, or none', () => {
  const answer = (check: unknown) => ({ summary: 's', not_checked: [], findings: [{ id: 'X1', claim: 'c', evidence: 'e', type: 'bug', impact: 'low',
    origin: 'introduced', check }] });
  for (const check of ['C101', 'documentation', null, undefined]) assert.deepEqual(validationErrors(answer(check), 'findings', 'external'), []);
  assert.match(validationErrors(answer('C999'), 'findings', 'external')[0]!, /finding X1: check 'C999' is not the ID of a check/);
  assert.equal(checkLabel('documentation'), 'documentation');
});

test('a review leaves out the checks it is told to, and the report names the check behind a finding', async t => {
  const { review, start } = pipeline(t);
  const work = await review(['--skip-check', 'I402', '--skip-check', 'c201,C202'], { env: { PR_REVIEW_SKIP_CHECKS: 'I403' } });
  const final = work.json('final.json'), intent = work.text('prompts/intent.md'), code = work.text('prompts/code.md');
  assert.deepEqual(final.checks.skipped, ['C201', 'C202', 'I402', 'I403']);
  assert.ok(final.checks.active.includes('I401') && !final.checks.active.includes('I402'));
  assert.ok(intent.includes('`I401` claims') && !intent.includes('I402') && !intent.includes('I403') && !intent.includes('{{CATALOG}}'));
  assert.ok(code.includes('`C101` wrong-result') && !code.includes('**Security.**') && code.includes('**Maintainability.**'));
  assert.ok(final.findings.some((f: { check: string }) => f.check === 'I102'));
  assert.match(work.text('report.md'), /^### \[\w+, [IC]\d{3} [a-z-]+\] /m);
  const { code: exit, stderr } = await start(['--agent', 'mock', '--skip-check', 'I999']);
  assert.equal(exit, 2);
  assert.match(stderr, /Unknown check I999/);
});
