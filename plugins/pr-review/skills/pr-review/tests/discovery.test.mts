import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { test, type TestContext } from 'node:test';
import * as discovery from '../scripts/discovery.mts';
import { compare, length, lines, sorted, strip } from '../scripts/text.mts';
import { commit, git } from './parity/fixture.mts';
import { temporary } from './temporary.mts';

/** A snapshot as the pipeline makes it: links are text files. */
function snapshot(t: TestContext, files: Record<string, string>, links: Record<string, string> = {}): string {
  const root = path.join(temporary(t), 'head');
  fs.mkdirSync(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'core.symlinks', 'false']);
  commit(root, 'x', files, links);
  git(root, ['reset', '-q', '--hard']);
  return root;
}
const discover = (root: string, changed: string[] = [], claims = '') => discovery.discover(root, discovery.inventory(root), changed, claims);

test('text is measured and sorted by character', () => {
  assert.deepEqual(sorted(['🙂', 'ｆ', 'a', 'B', 'ab', '']), ['', 'B', 'a', 'ab', 'ｆ', '🙂']);
  assert.equal(compare('a🙂', 'a🙂'), 0);
  assert.equal(length('a🙂ø'), 3);
  assert.deepEqual(lines('a\r\nb\u2028c\n\nd\n'), ['a', 'b', 'c', '', 'd']);
  assert.equal(strip('..a.b.', '.'), 'a.b');
});

test('links are followed inside the snapshot and disclosed outside it', t => {
  const root = snapshot(t, { 'AGENTS.md': '[r](docs/l%C3%B8s.md) [u](../ud.md) [w](docs/none.md) [x](https://a.b/c)\n', 'docs/løs.md': '# x\n' },
    { 'docs/CLAUDE.md': '../AGENTS.md', 'CLAUDE.md': 'docs/løs.md', 'README.md': '../secret.md', 'docs/abs.md': '/etc/passwd' });
  const info = discover(root);
  assert.deepEqual(info.priority.map(p => p.path), ['AGENTS.md', 'CLAUDE.md', 'README.md', 'docs/løs.md']);
  assert.ok(info.priority[3]!.reasons.includes('repository or affected-module entry point (through the link CLAUDE.md)'));
  assert.deepEqual(info.unread_documents, ['README.md', 'docs/abs.md']);
  assert.deepEqual(info.missing_links.map(m => [m.target, m.reason]), [['../ud.md', 'outside snapshot'], ['docs/none.md', 'not in target revision']]);
  assert.deepEqual(info.external_links, [{ from: 'AGENTS.md', url: 'https://a.b/c' }]);
});

test('a malformed link does not stop the review', t => {
  const info = discover(snapshot(t, { 'README.md': '[a](http://[server/x) [b](%zz%ff) [c](%00) [d](a.md)\n', 'a.md': 'x\n' }));
  assert.deepEqual(info.external_links.map(l => l.url), ['http://[server/x']);
  assert.ok(info.priority.some(p => p.path === 'a.md'));
});

test('OpenSpec configuration is read through a link, but not outside the repository', t => {
  for (const [target, store] of [['../shared.yaml', 'central'], ['../../outside.yaml', null]] as const) {
    const root = snapshot(t, { 'shared.yaml': 'store: central\nreferences: [a, "b"]\n' }, { 'openspec/config.yaml': target });
    const [config] = discovery.openspecConfigs(root, discovery.inventory(root));
    assert.deepEqual([config!.store, config!.references], [store, store ? ['a', 'b'] : []]);
  }
});
