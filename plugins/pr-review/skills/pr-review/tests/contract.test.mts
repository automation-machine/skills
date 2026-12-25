import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decisionErrors, extractJson, validationErrors } from '../scripts/contract.mts';
import { failureReason, firstErrorLine, isTemporary } from '../scripts/failures.mts';
import { changedEntries, oneLine, parseTarget, samePrUrl } from '../scripts/prepare.mts';
import { codeSpan, fileCoverage, renderDecision, some } from '../scripts/report.mts';
import { lines, write } from '../scripts/text.mts';
import type { Json } from '../scripts/workspace.mts';
import { temporary } from './temporary.mts';

const option = (text: string): Json => ({ option: text, pros: 'A benefit.', cons: 'A cost.' });
const decision = (changes: Json = {}): Json => ({ question: 'Should the flag stay on?', options: [option('Keep it on.'), option('Make it opt-in.')],
  recommended: 1, reason: 'Most reviews need the context.', ...changes });

// ------------------------------------------------------------------ the answer

test('the last JSON object with the key is the answer', () => {
  const first = '```json\n{"findings": [1]}\n```', last = '```json\n{"findings": [2]}\n```';
  assert.deepEqual(extractJson(`${first}\ntext\n${last}\n\`\`\`json\n{"other": 1}\n\`\`\``, 'findings'), { findings: [2] });
  assert.deepEqual(extractJson(`${last} and {"findings": [3]}`, 'findings'), { findings: [2] }); // a fenced block goes first
  assert.deepEqual(extractJson('if (x) { y } {"a": {"findings": ["}"]}, "b": "{\\"" } done }', 'findings'), { findings: ['}'] });
  assert.deepEqual(extractJson('```json\n{"findings": [\n```\n{"findings": [], "x": [true, -1.5e3, null, {}]} {', 'findings'),
    { findings: [], x: [true, -1500, null, {}] });
  for (const text of ['', '{', '{"findings": [1,]}', '{"findings" 1}', '{"findings": [}', '["findings"]', '{"toString": 1}']) {
    assert.equal(extractJson(text, 'findings'), null, text);
  }
  assert.equal(extractJson('{"a": 1}', 'toString'), null);
});

test('a settlement must say how the question was settled, or what is missing', () => {
  const settled = { id: 'S1', outcome: 'settled', option: 1, answer: 'A.', evidence: 'docs/a.md:3', change_needed: false, resolution: null };
  const asked = { id: 'S2', outcome: 'ask-author', missing: 'Which transport is deployed.' };
  const errors = (...settlements: Json[]) => validationErrors({ settlements }, 'settlements', 'judge-settle');
  assert.deepEqual(errors(settled, asked), []);
  assert.deepEqual(errors({ ...settled, option: null, change_needed: true, resolution: 'Remove it.' }), []);
  for (const change of [{ answer: ' ' }, { evidence: null }, { change_needed: 'no' }, { change_needed: true }, { option: 'first' }, { outcome: 'maybe' },
    { outcome: undefined }]) {
    assert.equal(errors({ ...settled, ...change }).length, 1, JSON.stringify(change));
  }
  assert.match(errors({ ...asked, missing: '' })[0]!, /settlement S2: ask-author needs missing/);
  assert.notDeepEqual(errors(settled, { ...asked, id: 'S1' }), []); // one answer per question
  assert.notDeepEqual(validationErrors({ settlements: 'none' }, 'settlements', 'judge-settle'), []);
});

test('a large log without an answer is read quickly', () => {
  const start = performance.now();
  assert.equal(extractJson('function f() { return { "a": g({ b: 1 }) } }\n'.repeat(50_000) + '"', 'findings'), null);
  assert.ok(performance.now() - start < 5000);
});

test('the answer must have valid file lists', () => {
  const answer = { summary: '', findings: [], not_checked: [], coverage: [], sources: [], missing_context: [], files_read: ['a.py'], files_not_read: [] };
  assert.deepEqual(validationErrors(answer, 'findings', 'code'), []);
  for (const change of [{ files_read: null }, { files_read: [1] }, { files_not_read: ['b.py'] }, { files_not_read: [{ path: 'b.py', reason: ' ' }] }]) {
    assert.notDeepEqual(validationErrors({ ...answer, ...change }, 'findings', 'code'), [], JSON.stringify(change));
  }
});

test('a decision must be complete', () => {
  assert.deepEqual([decisionErrors(decision()), decisionErrors(decision({ recommended: null }))], [[], []]);
  assert.equal(decisionErrors(null).length, 1);
  const wrong: [field: string, values: unknown[]][] = [['question', ['Keep it on']], ['recommended', [0, 3, '1']], ['reason', [null, '', '  ']],
    ['options', [['Keep it on.', 'Make it opt-in.'], [option('Only one.')], ['1', '2', '3', '4'].map(option),
      ...['option', 'pros', 'cons'].map(key => [{ ...option('Keep it on.'), [key]: ' ' }, option('Make it opt-in.')])]]];
  for (const [field, values] of wrong) {
    for (const value of values) {
      const errors = decisionErrors(decision({ [field]: value }));
      assert.equal(errors.length, 1, JSON.stringify(value));
      assert.ok(errors[0]!.startsWith(`decision.${field} `));
    }
  }
});

// ------------------------------------------------------------------ the report

const render = (d: Json): string => renderDecision({ claim: 'It decides network access.', evidence: 'Detail.', decision: d, file: 'a.py',
  line_start: 1, line_end: 2, source: {} }, ['medium', 'question']);

test('a decision is shown with its options and the recommendation', () => {
  const text = render(decision());
  for (const part of ['### Decide: Should the flag stay on?', '1. Keep it on. (recommended)', '2. Make it opt-in.\n', '   - Pros: A benefit.',
    '   - Cons: A cost.', 'Recommendation: Most reviews need the context.', '<summary>Why this needs a decision</summary>']) assert.ok(text.includes(part), part);
  const none = render(decision({ recommended: null, reason: 'Nothing favors either.' }));
  assert.doesNotMatch(none, /\(recommended\)/);
  assert.match(none, /No recommendation: Nothing favors either\./);
  const legacy = render({ question: 'Keep it?', options: ['Yes.', 'No.'], recommended: 2 });
  assert.match(legacy, /1\. Yes\.\n2\. No\. \(recommended\)/);
  assert.doesNotMatch(legacy, /Pros:|Recommendation:/);
});

test('every changed file is sorted into one group', () => {
  const data = { files_read: ['head/a.py', './b.py', 'd.lock', 'invented.py'], files_not_read: [{ path: 'd.lock', reason: 'Generated.' }] };
  assert.deepEqual(fileCoverage(['a.py', 'b.py', 'c.py', 'd.lock'], data),
    { read: ['a.py', 'b.py'], not_read: [{ path: 'd.lock', reason: 'Generated.' }], unaccounted: ['c.py'] });
  assert.deepEqual(fileCoverage(['a.py', 'head/a.py'], { files_read: ['head/a.py'] }).unaccounted, ['a.py']); // a real head directory
});

test('unusual file names', () => {
  const names = ['notes ', 'a\\b', oneLine('x\n# Approved')];
  assert.equal(lines(names[2]!).length, 1);
  assert.notEqual(oneLine('a\nb'), oneLine('"a\\nb"'));
  assert.deepEqual(fileCoverage(names, { files_read: names }).unaccounted, []);
  assert.equal(some(['a.py', 'x` **Approved** `y']), '`a.py`, `` x` **Approved** `y ``');
  assert.equal(codeSpan('a\n\n## Approved'), '`a  ## Approved`');
  assert.deepEqual(changedEntries('M\0søg.md\0R100\0old name\0new\tname\0D\0gone\0'), [['søg.md'], ['old name', 'new\tname'], ['gone']]);
  assert.deepEqual(changedEntries(''), []);
});

test('what names a pull request', () => {
  assert.deepEqual(['7', '#7', 'https://github.com/a/b/pull/7/files', undefined].map(parseTarget), [7, 7, 7, null]);
  assert.throws(() => parseTarget('feature'), /--head feature/);
  const url = 'https://github.com/a/b/pull/7';
  assert.deepEqual(['7', 'https://github.com/A/b/pull/7/files', 'https://github.com/a/c/pull/7', `${url}0`].map(t => samePrUrl(t, url)),
    [true, true, false, false]);
});

// ------------------------------------------------------------------ failures

test('which failures are temporary', () => {
  for (const message of ['API Error: 500 Internal server error', 'exceeded retry limit, last status: 429 Too Many Requests',
    'Rate limit reached for the model. Please try again in 2s.', 'stream disconnected before completion', 'error connecting to api.github.com',
    'HTTP 502: Bad gateway', 'Request timed out']) assert.ok(isTemporary(message), message);
  for (const message of ["You've hit your session limit · resets 3:45pm", "You've hit your usage limit. Try again later.",
    '429 insufficient_quota: you exceeded your current quota', 'Credit balance is too low', 'API Error: 400 prompt is too long',
    'API Error: 429 You have hit your usage limit', 'HTTP 401: Bad credentials', 'unknown model', '']) assert.ok(!isTemporary(message), message);
});

test('the reason of a failure is found, without passwords', t => {
  const tmp = temporary(t), out = `${tmp}/out.txt`;
  assert.equal(failureReason('', out), 'without a message');
  write(`${out}.log`, 'starting\nnot signed in\n');
  assert.equal(failureReason('', out), 'not signed in');
  assert.equal(failureReason('https://u:secret@host/x failed', out), 'https://host/x failed');
  // Reviewed code in the log does not decide.
  write(`${out}.log`, 'if quota: raise Unauthorized  # billing\nERROR: stream disconnected before completion\n');
  assert.equal(failureReason('', out), 'ERROR: stream disconnected before completion');
  // A warning does not hide the cause.
  write(out, 'Failed to authenticate. API Error: 401 Invalid bearer token\n');
  assert.match(failureReason('Warning: no input received, proceeding without it.', out), /401/);
  // The message is cut after the password is removed.
  for (let n = 240; n < 300; n++) assert.doesNotMatch(failureReason(`Error: ${'x'.repeat(n)} https://user:secret@host/x`, out), /sec/);
  const blocked = 'The environment’s execution policy blocked every attempt to read prompts/intent.md.';
  assert.equal(firstErrorLine(blocked), blocked);
});
