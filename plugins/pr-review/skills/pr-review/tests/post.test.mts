// Posting is the only step that others see, so everything that must stop it is tested here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../scripts/processes.mts';
import { json, read, write } from '../scripts/text.mts';
import { pipeline } from './pipeline.mts';

const windows = process.platform === 'win32', HEAD = 'a'.repeat(40), URL = 'https://github.com/acme/shop/pull/7', TEXT = '# Review\n\nFine. ø\n';

/** A finished review, and a gh that answers with `live` and records each review that is posted. */
function finished(t: TestContext, { live = {}, text = TEXT, ...fields }: { live?: object; text?: string; [field: string]: unknown } = {}) {
  const { tmp, start } = pipeline(t), report = write(path.join(tmp, 'done', 'report.md'), text), posted = path.join(tmp, 'posted.txt');
  write(path.join(tmp, 'done', 'final.json'), json({ head: HEAD, pr: { number: 7, url: URL }, complete: true,
    report_sha256: createHash('sha256').update(text).digest('hex'), ...fields }));
  const gh = write(path.join(tmp, 'bin', 'gh'), `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2);
if (args[1] === 'view') console.log(${JSON.stringify(JSON.stringify({ url: URL, headRefOid: HEAD, ...live }))});
else fs.appendFileSync(${JSON.stringify(posted)}, args.slice(0, 5).join(' ') + '\\n' + fs.readFileSync(args[5], 'utf8'));
`);
  fs.chmodSync(gh, 0o755);
  const env = { PATH: path.dirname(gh) + path.delimiter + process.env.PATH };
  const post = async (...more: string[]) => {
    const { code, stderr } = await start(['--post-report', report, ...more], { env });
    return { code, stderr, posted: fs.existsSync(posted) ? read(posted) : null };
  };
  return { report, post };
}

test('a report is not posted without the approval of exactly this report', async t => {
  const { report, post } = finished(t);
  const refused = async (pattern: RegExp, ...more: string[]) => {
    const result = await post(...more);
    assert.deepEqual([result.code, result.posted], [1, null]);
    assert.match(result.stderr, pattern);
  };
  await refused(/--approved-head/);
  await refused(/--approved-head/, '--approved-head', 'b'.repeat(40));
  fs.appendFileSync(report, 'One more line.\n');
  await refused(/Report changed since review/, '--approved-head', HEAD);
});

test('an incomplete report, or one of local changes, is not posted', async t => {
  for (const [fields, pattern] of [[{ complete: false }, /Review is incomplete/], [{ pr: null }, /needs a PR report/]] as const) {
    const { code, stderr, posted } = await finished(t, fields).post('--approved-head', HEAD);
    assert.deepEqual([code, posted], [1, null]);
    assert.match(stderr, pattern);
  }
});

// Windows cannot start a script as a program, so there is no simple stand-in for gh.
test('a report is posted once, unless the pull request is another or has changed', { skip: windows && 'needs a stand-in for gh' }, async t => {
  const sent = `pr review 7 --comment --body-file\n${TEXT}`;
  assert.deepEqual(await finished(t).post('--approved-head', HEAD), { code: 0, stderr: '', posted: sent });
  assert.equal((await finished(t, { complete: false }).post('--approved-head', HEAD, '--allow-incomplete')).posted, sent);
  for (const [fields, pattern] of [[{ live: { url: URL.replace('acme', 'other') } }, /another repository/],
    [{ live: { headRefOid: 'b'.repeat(40) } }, /PR head changed/], [{ text: 'x'.repeat(60_001) }, /comment limit/]] as const) {
    const { code, stderr, posted } = await finished(t, fields).post('--approved-head', HEAD);
    assert.deepEqual([code, posted], [1, null]);
    assert.match(stderr, pattern);
  }
});

test('the script itself passes on its arguments and its exit code', async t => {
  const { repo } = pipeline(t), script = path.join(import.meta.dirname, '../scripts/pr_review.mts');
  const shown = await run([process.execPath, script, '--help'], { cwd: repo });
  assert.equal(shown.code, 0);
  assert.match(shown.stdout, /^usage: pr_review\.mts/);
  assert.equal((await run([process.execPath, script, '--rounds', '3'], { cwd: repo })).code, 2);
  assert.equal((await run([process.execPath, script, '--agent', 'nope'], { cwd: repo })).code, 1);
});
