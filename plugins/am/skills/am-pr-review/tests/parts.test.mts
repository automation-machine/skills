import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { lines, posix } from '../scripts/text.mts';
import { many, pipeline, uids } from './pipeline.mts';
import { configure } from './temporary.mts';

test('a large change is divided and merged', async t => {
  const { commit, review } = pipeline(t);
  commit(many(5));
  const work = await review([], { files: 3 }), final = work.json('final.json');
  assert.equal(final.complete, true, String(final.incomplete_reasons));
  assert.deepEqual(final.parts.map((p: { files: string[] }) => p.files.length), [3, 3, 1]);
  assert.equal(final.file_coverage.code.read.length, 7);
  assert.deepEqual(Object.keys(final.stages).filter(s => s.startsWith('code')).sort(), ['code-p1', 'code-p2', 'code-p3']);
  assert.ok(uids(final).includes('code:P3-C1'));
  for (const [i, part] of final.parts.entries()) {
    const text = work.text(`meta/parts/p${i + 1}/diff.patch`);
    assert.deepEqual([...text.matchAll(/^diff --git a\/.* b\/(.*)$/gm)].map(m => m[1]), part.files);
  }
  const prompt = work.text('prompts/code-p2.md');
  assert.match(prompt, /every path in `meta\/parts\/p2\/files\.txt`/);
  assert.doesNotMatch(prompt, /\{\{/);
  assert.match(work.text('report.md'), /divided into 3 parts/);
});

test('a failed part makes the review incomplete and names its files', async t => {
  const { commit, review } = pipeline(t);
  commit(many(2));
  const final = (await review([], { expected: 2, files: 2, mock: { FAIL_STAGE: 'code-p1' } })).json('final.json');
  assert.ok(final.incomplete_reasons.includes('code-p1 failed'));
  assert.deepEqual(final.file_coverage.code.unaccounted.toSorted(), final.parts[0].files.toSorted());
});

test('a built-in review is not divided, and need not say what it read', async t => {
  const { review } = pipeline(t), work = await review(['--code-review', 'builtin'], { files: 1 }), final = work.json('final.json');
  assert.doesNotMatch(work.text('report.md'), /divided/);
  assert.equal(final.complete, true);
  assert.ok(final.limitations.includes('code: mock built-in review did not state that it read 2 of 2 changed files'));
  // The parts replace it when its conversion fails.
  const failed = await review(['--code-review', 'builtin'], { files: 1, mock: { FAIL_STAGE: 'code' } });
  assert.match(failed.text('report.md'), /divided into 2 parts/);
});

/** A mock agent with a code review skill of its own. */
function native(t: TestContext) {
  const { tmp, review } = pipeline(t);
  configure(tmp, 'skilled', { extends: 'mock', code_review: { label: 'Mock skill', skill: 'mock-review', arguments: 'medium', default: true } });
  return (args: string[] = [], options = {}) => review(['--agent', 'skilled', '--only', 'code', ...args], options);
}

test("an agent's own code review is used and can be turned off", async t => {
  const review = native(t);
  for (const [option, mode, expected] of [['auto', 'Mock skill', '`mock-review` skill'],
    ['own', 'pipeline code-reviewer prompt', 'Apply `reference/maintainability.md`']] as const) {
    const work = await review(['--code-review', option]), final = work.json('final.json'), prompt = work.text('prompts/code.md');
    assert.deepEqual([final.code_review, final.complete], [mode, true]);
    assert.ok(prompt.includes(expected));
    assert.doesNotMatch(prompt, /\{\{/);
    // What cannot be promised about the user's own agent is in the report.
    assert.match(work.text('report.md'), /Agent skilled comes from your own configuration/);
  }
});

test("an agent's own code review reads each part of a large change", async t => {
  const work = await native(t)([], { files: 1 }), final = work.json('final.json');
  assert.deepEqual([final.code_review, final.complete, final.parts.length], ['Mock skill', true, 2]);
  assert.ok(work.text('prompts/code-p2.md').includes(`${posix(work.dir)}/meta/parts/p2/diff.patch`));
});

test("an agent's own code review is not tried with replaced permissions", async t => {
  const final = (await native(t)(['--intent-agent', 'not-used'], { env: { PR_REVIEW_SKILLED_ARGS: '--mine' } })).json('final.json');
  assert.deepEqual([final.code_review, final.complete], ['pipeline code-reviewer prompt', true]);
});

test('a failed code review of its own is replaced', async t => {
  const work = await native(t)([], { mock: { NO_SKILL: '1' } }), final = work.json('final.json');
  assert.equal(final.complete, true, String(final.incomplete_reasons));
  assert.match(final.code_review, /where that failed/);
  assert.match(work.text('report.md'), /No result from Mock skill \(code\); used the pipeline's own/);
  assert.deepEqual(lines(work.text('out/skill-code.txt')), ['SKILL UNAVAILABLE']);
});
