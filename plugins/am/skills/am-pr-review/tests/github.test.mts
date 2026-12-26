// Pull requests, and the other repositories they name, on a GitHub that lives in a folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../scripts/processes.mts';
import { read } from '../scripts/text.mts';
import type { Json } from '../scripts/workspace.mts';
import { github } from './github.mts';
import { git } from './repository.mts';
import { temporary } from './temporary.mts';

// Windows cannot start a script as a program, so there is no simple stand-in for gh.
const options = { skip: process.platform === 'win32' && 'needs a stand-in for gh' };

function setUp(t: TestContext) {
  const tmp = temporary(t), hub = github(tmp);
  /** Prepare a review of the pull request. `state` changes what GitHub answers. */
  const start = async (state: Json = {}, target = '7', ...more: string[]) => {
    const env = { ...process.env, PATH: hub.bin + path.delimiter + process.env.PATH, FAKE_GH: JSON.stringify(state) };
    const result = await run([process.execPath, path.join(import.meta.dirname, '../scripts/pr_review.mts'), target, '--prepare-only',
      '--workdir', path.join(tmp, 'work'), ...more], { cwd: hub.shop, env, timeout: 60 });
    return { ...result, dir: /^WORKDIR (.*)/m.exec(result.stdout)?.[1] ?? '' };
  };
  const prepare = async (...args: Parameters<typeof start>) => {
    const { code, stderr, dir } = await start(...args), meta = (name: string): Json => JSON.parse(read(path.join(dir, 'meta', name)));
    assert.equal(code, 0, stderr);
    const sources = meta('sources.json') as unknown as Json[], copies = path.join(dir, 'sources');
    const names = sources.map(s => s.name as string).sort();
    // What counts is what the reviewers can open, not only what the list says.
    assert.deepEqual(fs.existsSync(copies) ? fs.readdirSync(copies).sort() : [], names);
    return { dir, names, sources, preparation: meta('preparation.json'), said: JSON.stringify(meta('preparation.json')) + stderr };
  };
  return { ...hub, start, prepare };
}

test('a review of a public repository reads only public repositories', options, async t => {
  const { prepare } = setUp(t);
  const { names, said } = await prepare({ visibility: { Shop: 'PUBLIC' } });
  assert.deepEqual(names, ['public-docs']);
  assert.match(said, /Referenced repositories not read \(not public, and the reviewed repository is public\): [^;]*audit-log[^;]*billing-service/);
  assert.match(said, /mentioned in governing documents but not read \(not public[^)]*\): ledger-api, event-bus/);
  // One whose visibility GitHub does not tell may be private.
  assert.deepEqual((await prepare({ visibility: { Shop: 'PUBLIC', 'public-docs': null } })).names, []);
});

test('a source that is more restricted than the reviewed repository is marked', options, async t => {
  const { prepare } = setUp(t), marked = (said: string) => [...said.matchAll(/Context: (\S+) at [^;]*; (\w+) repository, check quotes/g)].map(m => `${m[1]} ${m[2]}`);
  const inside = await prepare({ visibility: { Shop: 'INTERNAL' } });
  assert.deepEqual([...new Set(marked(inside.said))].sort(), ['audit-log private', 'event-bus private']);
  assert.equal(inside.sources.find(s => s.name === 'billing-service')!.visibility, 'internal');
  assert.deepEqual(marked((await prepare()).said), []); // the reviewed repository is private itself
});

test('the same owner\'s repositories are read, and nobody else\'s', options, async t => {
  const { shop, prepare } = setUp(t), billing = path.join(path.dirname(shop), 'billing-service'), before = git(billing, ['for-each-ref']);
  const { dir, names, said } = await prepare();
  assert.deepEqual(names, ['audit-log', 'billing-service', 'event-bus', 'ledger-api', 'public-docs']);
  assert.ok(!names.includes('notes-private')); // the change names it, but it belongs to another owner
  // The checkout's remote is newer than the checkout, which also has work that was never pushed.
  assert.deepEqual(fs.readdirSync(path.join(dir, 'sources', 'billing-service')).sort(), ['.git', 'NEW.md', 'README.md']);
  assert.equal(git(billing, ['for-each-ref']), before);
  assert.doesNotMatch(said, /missing-thing|PROJ-123/i);
  assert.deepEqual((await prepare({}, '7', '--no-auto-context')).names, []);
});

test('without an answer from GitHub only checkouts are read, and the report says what is unknown', options, async t => {
  const { names, said } = await setUp(t).prepare({ down: true });
  assert.deepEqual(names, ['billing-service', 'event-bus']);
  assert.match(said, /their visibility is unknown; check that the report quotes no private content/);
  assert.doesNotMatch(said, /secret/); // the token in the error
});

test('a pull request is compared with its base, also after the merge', options, async t => {
  const { shop, merge, prepare } = setUp(t), sha = (ref: string) => git(shop, ['rev-parse', ref]), before = [sha('HEAD'), git(shop, ['branch'])];
  const open = await prepare();
  assert.deepEqual([open.preparation.base_sha, open.preparation.head], [sha('origin/main'), sha(`${merge}^2`)]);
  assert.match(open.said, /pull request is a draft/);
  assert.match(read(path.join(open.dir, 'meta', 'diff.patch')), /-x = 1\n\+x = 2/);
  // The base branch now has the pull request in it, and a later commit.
  git(shop, ['push', '-q', 'origin', `${git(shop, ['commit-tree', '-p', merge, '-m', 'Later', `${merge}^{tree}`])}:refs/heads/main`]);
  const merged = await prepare({ pr: { state: 'MERGED', mergeCommit: { oid: merge } } });
  assert.equal(merged.preparation.base_sha, sha(`${merge}^1`));
  assert.match(merged.said, /Merged PR: reviewed against origin\/main as it was at the merge/);
  assert.match(read(path.join(merged.dir, 'meta', 'diff.patch')), /-x = 1\n\+x = 2/);
  assert.deepEqual([sha('HEAD'), git(shop, ['branch'])], before);
});

test('another or a moved pull request is not reviewed', options, async t => {
  const { start } = setUp(t);
  for (const [state, target, pattern] of [[{}, 'https://github.com/acme/other/pull/7', /PR URL does not match/],
    [{ pr: { headRefOid: '0'.repeat(40) } }, '7', /PR head moved while fetching/]] as const) {
    const { code, stderr } = await start(state, target);
    assert.equal(code, 1);
    assert.match(stderr, pattern);
  }
});
