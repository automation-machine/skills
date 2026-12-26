import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { evaluate } from '../scripts/benchmark.mts';
import { resolveModel } from '../scripts/models.mts';
import { help, parse } from '../scripts/options.mts';
import { run } from '../scripts/processes.mts';
import { json, write } from '../scripts/text.mts';
import { environment, temporary } from './temporary.mts';

test('the command line', t => {
  temporary(t); // without the user's settings
  environment(t, { PR_REVIEW_TIMEOUT: '60', PR_REVIEW_MAX_TIME: '90', PR_REVIEW_PARALLEL: '0' });
  const options = parse(['7', '--judge-agent=codex', '--context-source', 'a=/x@main', '--context-source', 'b=/y@main', '--committed-only', '--effort', 'low'])!;
  assert.deepEqual([options.target, options.agent, options.judgeAgent, options.contextSource, options.committedOnly, options.timeout, options.parallel],
    ['7', 'auto', 'codex', ['a=/x@main', 'b=/y@main'], true, 60, false]);
  assert.deepEqual(options.stageSettings.review, { model: null, effort: 'low' });
  assert.deepEqual([options.maxTime, parse(['--max-time', '0'])!.maxTime], [90, 0]);
  for (const args of [['--timeout', 'x'], ['--rounds', '3'], ['--effort', 'huge'], ['--nope'], ['1', '2'], ['--base']]) {
    assert.throws(() => parse(args), { code: 2 }, args.join(' '));
  }
  assert.equal(parse(['--help']), null);
  assert.match(help(), /--rounds \{1,2\}/);
});

test('the benchmark starts through a link to the skill, and a set but empty choice is the default', async t => {
  const tmp = temporary(t), link = path.join(tmp, 'skill');
  fs.symlinkSync(path.dirname(import.meta.dirname), link, 'junction');
  assert.match((await run([process.execPath, path.join(link, 'scripts', 'benchmark.mts'), '--help'])).stdout, /^usage: /);
  environment(t, { PR_REVIEW_CODE_REVIEW: '' });
  assert.equal(parse([])!.codeReview, 'auto');
});

test('the newest model of a family', () => {
  const catalog = ['claude-sonnet-4-5', 'claude-sonnet-4-20250514', 'claude-opus-5-6-20260101', 'claude-opus-5-6', 'gpt-5.5-sol', 'gpt-5.12-sol', 'x'];
  assert.deepEqual(['sonnet', 'opus', 'sol', 'exact'].map(model => resolveModel('copilot', model, catalog)),
    ['claude-sonnet-4-5', 'claude-opus-5-6-20260101', 'gpt-5.12-sol', 'exact']);
  assert.equal(resolveModel('claude', 'opus'), 'opus');
  assert.throws(() => resolveModel('copilot', 'sonnet', ['x']), /cannot resolve latest sonnet/);
});

test('the benchmark', t => {
  const tmp = temporary(t), finding = (uid: string, status: string) => ({ uid, status });
  write(path.join(tmp, 'final.json'), json({ complete: true, elapsed_seconds: 10, cost: null,
    findings: [finding('a', 'confirmed'), finding('b', 'refuted'), finding('c', 'confirmed'), finding('d', 'uncertain')] }));
  const result = evaluate({ cases: [{ report: 'final.json', expected_defects: ['x', 'y'],
    judgments: { a: { correct: true, defect: 'x' }, b: { correct: true, defect: 'y' }, c: { correct: false } } }] }, tmp);
  assert.deepEqual([result.detected_defects, result.missed_defects, result.true_findings_rejected_by_judge, result.precision_on_adjudicated,
    result.precision, result.precision_after_judge, result.recall_after_judge, result.mean_elapsed_seconds, result.total_cost, result.provisional],
  [1, 1, 1, 2 / 3, null, 0.5, 0.5, 10, null, true]);
});
