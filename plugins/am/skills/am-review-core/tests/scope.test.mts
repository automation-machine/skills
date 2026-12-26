import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import * as scope from '../scripts/scope.mts';
import { write } from '../scripts/text.mts';
import { temporary } from './temporary.mts';

const never = () => assert.fail('not needed');
const files = (n: number, size: number): [string, number][] => Array.from({ length: n }, (_, i) => [`f${String(i).padStart(3, '0')}`, size]);

test('a small change is one part', () => {
  assert.deepEqual(scope.planParts([['b', 10], ['a', 10]], 8), { parts: [['a', 'b']], oversized: false });
});

test('every file is in exactly one part', () => {
  const sizes = files(200, 9_000), { parts, oversized } = scope.planParts([...sizes].reverse(), 20);
  assert.deepEqual(parts.flat(), sizes.map(([name]) => name));
  assert.ok(parts.every(part => 9_000 * part.length <= scope.limits.chars));
  assert.equal(oversized, false);
});

test('the cap is kept and disclosed', () => {
  for (const cap of [0, 1, 3]) {
    const { parts, oversized } = scope.planParts(files(200, 9_000), cap);
    assert.deepEqual([parts.length <= Math.max(1, cap), parts.flat().length, oversized], [true, 200, true]);
  }
});

test('one huge file is disclosed', () => {
  assert.deepEqual(scope.planParts([['a', 1], ['big', scope.limits.chars + 1]], 8), { parts: [['a'], ['big']], oversized: true });
});

test('the target branch decides what is generated', t => {
  const tmp = temporary(t);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: tmp }).status, 0);
  write(path.join(tmp, '.gitattributes'), 'gen/** linguist-generated\nyes/* linguist-generated=true\nno/* -linguist-generated\nfalse/* linguist-generated=false\n');
  const found = scope.generatedPaths(tmp, ['gen/uv.lock', 'yes/søg.js', 'no/uv.lock', 'false/go.sum', 'Cargo.lock', 'a.min.js']);
  assert.deepEqual(found, { declared: new Set(['gen/uv.lock', 'yes/søg.js']), lockfiles: new Set(['Cargo.lock']) });
});

test('changed text cannot fake a file', () => {
  const patch = Buffer.from('diff --git a/a b/a\n+x\rdiff --git a/c b/c\n+\xe6\r\n+z\ndiff --git a/b b/b\n+y\n\n', 'latin1');
  assert.deepEqual(scope.fileDiffs(patch, [['a'], ['b']], never),
    ['diff --git a/a b/a\n+x\rdiff --git a/c b/c\n+\ufffd\n+z\n', 'diff --git a/b b/b\n+y\n']);
});

test('each file is fetched when the order does not match', () => {
  assert.deepEqual(scope.fileDiffs(Buffer.from('diff --git a/a b/a\n'), [['a'], ['b']], entry => Buffer.from(entry.at(-1)!)), ['a\n', 'b\n']);
});
