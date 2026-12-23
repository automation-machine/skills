// Does the pipeline in another language do the same? Runs both on the same changes with the same agent answers, and
// compares everything they write.
//
//   node compare.mts [--left "<command>"] [--right "<command>"] [--only <regex>] [--history <number of commits>]
//   node compare.mts --record <name> [arguments]    record the real agents' answers in a review of this repository
//
// A command is what starts pr_review, for example "python scripts/pr_review.py". Without --right, the left one is
// compared with itself, which shows that a difference is never just noise.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { build, dirty, git } from './fixture.mts';
import { github } from './github.mts';

const here = import.meta.dirname, skill = path.resolve(here, '../..');
const root = git(skill, ['rev-parse', '--show-toplevel']);
const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
const recordings = path.join(here, 'recordings');
const posix = (p: string) => p.replaceAll('\\', '/');

type Scenario = { name: string; repo: string; args: string[]; env?: Record<string, string>;
  /** Afterwards, post the report with these arguments. */ post?: string[]; postEnv?: Record<string, string>; /** Both sides change the repository. */ inTurn?: true };
type Outcome = { code: number | null; files: Map<string, string> };

// ------------------------------------------------------------------ what may differ

function normalize(text: string, work: string): string {
  // Bytes are read as Latin-1, so that invalid UTF-8 is compared too.
  const forms = [posix(work), work, work.replaceAll('\\', '\\\\')].map(p => Buffer.from(p).toString('latin1'));
  for (const form of forms) text = text.replaceAll(form, '<WORK>');
  return text
    // the command for git: an interpreter, and a path that may be quoted or in Windows' short form
    .replace(/(?:'[^'\n]*'|[^\s`']+)(?: -I)? (?:'[^'\n]*\/runner\/git_ro\.\w+'|[^\s`']*\/runner\/git_ro\.\w+)/g, '<GIT-RO>')
    .replace(/(?:'[^'\n]*\/runner\/git-ro'|[^\s`']*\/runner\/git-ro\b)/g, '<GIT-RO>')
    .replace(/<WORK>[\w./\\-]*/g, p => p.replace(/\\+/g, '/'))
    .replace(/^\d\d:\d\d:\d\d /gm, '')
    .replace(/(retry \d+ of \d+ in )\d+s/g, '$1<N>s');
}

const sortKeys = (o: object) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));

function canonical(name: string, text: string): string {
  if (/^(out\/|std|status|meta\/builtin-review)/.test(name)) return text.replaceAll('\r\n', '\n');
  if (!name.endsWith('.json')) return text;
  const data = JSON.parse(Buffer.from(text, 'latin1').toString('utf8')); // \u00f8 and ø are the same
  if (name === 'final.json') {
    data.elapsed_seconds = null;
    data.report_sha256 = null; // checked against the report instead
    data.events.sort();
    data.stages = sortKeys(data.stages);
    data.retries = sortKeys(data.retries);
  }
  return Buffer.from(JSON.stringify(data, null, 1)).toString('latin1');
}

function snapshotState(dir: string): string {
  const show = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'core.quotePath=false', ...args], { encoding: 'latin1' });
  return [show('rev-parse', 'HEAD', 'HEAD^{tree}'), show('for-each-ref'), show('ls-files', '-s'), show('status', '--porcelain', '--ignored'),
    show('config', '--get-regexp', '^(core\\.symlinks|remote\\.)')].join('\n--\n');
}

// ------------------------------------------------------------------ running

function run(command: string[], s: Scenario, top: string, agents: string): Promise<Outcome> {
  s = { ...s, env: Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, v.replaceAll('<TOP>', top)])) };
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('PR_REVIEW_')) env[k] = v;
  const date = '2026-01-02T00:00:00Z'; // of the snapshot's commit, whose ID would tell which second it was
  Object.assign(env, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, PR_REVIEW_AGENTS_DIR: agents, ...s.env });
  fs.mkdirSync(top, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = spawn(command[0]!, [...command.slice(1), '--workdir', top, ...s.args], { cwd: s.repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('error', reject);
    child.on('close', code => {
      const stdout = Buffer.concat(out).toString('utf8');
      const work = /^WORKDIR (.*?)\r?$/m.exec(stdout)?.[1] ?? path.join(top, 'none');
      const files = new Map<string, string>();
      const add = (name: string, bytes: Buffer) => {
        const text = normalize(canonical(name, bytes.toString('latin1')), work);
        files.set(name, /^(stderr|status)/.test(name) ? text.split('\n').sort().join('\n') : text); // stages run in parallel
      };
      add('stdout', Buffer.concat(out));
      // A crash is explained by its last line; the lines before it are of the language.
      const errors = Buffer.concat(err).toString('utf8').split(/\r?\n/).filter(l => l && !/Warning: |--trace-warnings/.test(l));
      add('stderr', Buffer.from((errors.some(l => l.startsWith('Traceback')) ? ['CRASH ' + errors.at(-1)] : errors).join('\n')));
      if (fs.existsSync(work)) collect(work, '', files, add);
      if (s.post) {
        const { status, stdout, stderr } = spawnSync(command[0]!, [...command.slice(1), '--post-report', path.join(work, 'report.md'), ...s.post],
          { cwd: s.repo, env: { ...env, ...s.postEnv } });
        const posted = path.join(top, 'posted.md');
        add('posting', Buffer.concat([Buffer.from(`${status}\n`), stdout, stderr, fs.existsSync(posted) ? fs.readFileSync(posted) : Buffer.of()]));
      }
      const report = path.join(work, 'report.md');
      if (fs.existsSync(report)) {
        const digest = JSON.parse(fs.readFileSync(path.join(work, 'final.json'), 'utf8')).report_sha256;
        files.set('report digest is right', String(digest === sha256(report)));
      }
      resolve({ code, files });
    });
  });
}

const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function collect(work: string, folder: string, files: Map<string, string>, add: (name: string, bytes: Buffer) => void): void {
  for (const entry of fs.readdirSync(path.join(work, folder), { withFileTypes: true })) {
    const name = folder ? `${folder}/${entry.name}` : entry.name, full = path.join(work, name);
    if (name === 'runner') continue; // each language has its own git wrapper
    if (!entry.isDirectory()) add(name, fs.readFileSync(full));
    else if (fs.existsSync(path.join(full, '.git'))) files.set(name + ' (snapshot)', normalize(snapshotState(full), work));
    else collect(work, name, files, add);
  }
}

function differences(a: Outcome, b: Outcome): string[] {
  const found = a.code === b.code ? [] : [`exit code: ${a.code} | ${b.code}`];
  for (const name of [...new Set([...a.files.keys(), ...b.files.keys()])].sort()) {
    const left = a.files.get(name), right = b.files.get(name);
    if (left === right) continue;
    if (left === undefined || right === undefined) { found.push(`${name}: only on the ${left === undefined ? 'right' : 'left'}`); continue; }
    const l = left.split('\n'), r = right.split('\n'), at = l.findIndex((line, i) => line !== r[i]);
    const n = at < 0 ? l.length : at;
    const show = (line: string | undefined) => line === undefined ? '(end)' : JSON.stringify(Buffer.from(line, 'latin1').toString('utf8').slice(0, 300));
    found.push(`${name}:${n + 1}\n      left  ${show(l[n])}\n      right ${show(r[n])}`);
  }
  return found;
}

// ------------------------------------------------------------------ scenarios

function scenarios(top: string, history: number): Scenario[] {
  const repo = build(top), wip = dirty(repo);
  const list: Scenario[] = [];
  const mock = (name: string, args: string[] = [], env: Record<string, string> = {}, where = repo, head = 'feature') => list.push({
    name, repo: where, env: Object.fromEntries(Object.entries(env).map(([k, v]) => [`PR_REVIEW_MOCK_${k}`, v])),
    args: ['--agent', 'mock', '--base', 'main', ...(where === wip ? [] : ['--head', head]), ...args] });

  mock('full');
  mock('full-parallel-confirm', ['--parallel'], { CONFIRM_ALL: '1', SAME: 'Off-by-one|AC-2 has no test' });
  mock('uncommitted', ['--parallel', '--keep-snapshots'], {}, wip);
  mock('odd-names', ['--parallel'], {}, repo, 'odd-names');
  mock('large', ['--parallel'], { FAIL_STAGE: 'code-p2' }, repo, 'large');
  mock('large-one-part', ['--max-parts', '1', '--only', 'code'], {}, repo, 'large');
  mock('generated-included', ['--include-generated', '--only', 'intent', '--rounds', '1']);
  mock('intent-gate', [], { GATE_VERDICT: 'confirmed', I2_TYPE: 'broken-premise' });
  mock('external', ['--parallel', '--external', path.join(here, 'external.txt'), '--judge-batch', '2']);
  mock('built-in', ['--code-review', 'builtin', '--only', 'code']);
  mock('bad-format', ['--parallel'], { BAD_FORMAT_STAGE: 'intent' });
  mock('bad-format-not-repaired', ['--parallel', '--retries', '0'], { BAD_FORMAT_STAGE: 'code', REPAIR_FAILS: '1' });
  mock('error-output', ['--parallel'], { ERROR_OUTPUT_STAGE: 'intent', MALFORMED_STAGE: 'code' });
  mock('coverage-gaps', ['--parallel'], { OMIT_FILE_STAGE: 'code', NOT_CHECKED_STAGE: 'intent', MISSING_CONTEXT: '1' });
  mock('coverage-wrong', ['--parallel'], { BAD_COVERAGE_STAGE: 'code', OMIT_COVERAGE_STAGE: 'intent', UNREAD_FILE_STAGE: 'code' });
  mock('sources', ['--parallel'], { SOURCES: JSON.stringify([
    { path: 'docs/decisions/001 brug kø.md', revision: 'base', role: 'decision', reason: 'x' },
    { path: 'docs/findes-ikke.md#x', revision: 'head', role: 'spec', reason: 'x' }]) });
  mock('maintainability', ['--only', 'code'], { MAINTAINABILITY: 'medium', CONFIRM_ALL: '1' });
  mock('nothing-found', ['--parallel'], { EMPTY: '1' });
  mock('judge-fails', ['--parallel'], { FAIL_STAGE: 'judge-r1-b1' });
  mock('all-fail', ['--only', 'code'], { FAIL_STAGE: 'code' });
  mock('skill-fails', ['--agent', 'mock-skill', '--only', 'code', '--retries', '0'], { NO_SKILL: '1' });
  mock('nothing-to-review', [], {}, repo, 'main');
  mock('unknown-agent', ['--judge-agent', 'nope']);
  mock('context-source', ['--prepare-only', '--no-auto-context', '--context-source', `billing-service=${path.join(top, 'billing-service')}@main`,
    '--description', path.join(here, 'external.txt')]);

  if (process.platform !== 'win32') { // Windows would start only a gh.exe
    const { shop, bin, merge } = github(top);
    const pr = (name: string, args: string[] = [], state: object = {}, more: Partial<Scenario> = {}) => list.push({ name: `pr-${name}`, repo: shop,
      args: ['7', '--agent', 'mock', ...args], inTurn: true, ...more,
      env: { PATH: `${bin}:${process.env.PATH}`, FAKE_GH: JSON.stringify({ posted: '<TOP>/posted.md', ...state }), ...more.env } });
    const head = JSON.parse(fs.readFileSync(path.join(bin, 'github.json'), 'utf8')).pr.headRefOid;
    pr('open', ['--keep-snapshots']);
    pr('public', ['--prepare-only'], { visibility: 'PUBLIC' });
    pr('merged', ['--prepare-only'], { pr: { state: 'MERGED', mergeCommit: { oid: merge } } });
    pr('lookup-fails', ['--prepare-only'], { down: true });
    pr('no-time', ['--prepare-only'], {}, { env: { PR_REVIEW_CONTEXT_TIMEOUT: '1' } });
    pr('other-url', [], { pr: { url: 'https://github.com/acme/Other/pull/7' } }, { args: ['https://github.com/acme/Shop/pull/7/files', '--agent', 'mock'] });
    pr('moved', ['--parallel'], { moved: true }, { post: ['--approved-head', head] });
    pr('posted', ['--parallel'], {}, { post: ['--approved-head', head] });
    pr('moved-before-posting', ['--parallel'], {}, { post: ['--approved-head', head], postEnv: { FAKE_GH: '{"moved": true}' } });
    pr('posted-wrong-head', ['--only', 'code'], {}, { post: ['--approved-head', 'abc'] });
    pr('no-remote', ['--prepare-only'], {}, { args: ['--prepare-only', '--remote', 'upstream', '--base', 'main', '--agent', 'mock'] });
  }

  for (const name of fs.existsSync(recordings) ? fs.readdirSync(recordings) : []) {
    const { args } = JSON.parse(fs.readFileSync(path.join(recordings, name, 'review.json'), 'utf8'));
    list.push({ name: `recorded-${name}`, repo: root, args: ['--agent', `replay-${name}`, ...args] });
  }
  const commits = history ? git(root, ['rev-list', '--first-parent', '--abbrev-commit', `--max-count=${history + 1}`, '1fe0417']).split('\n') : [];
  commits.slice(0, -1).forEach((head, i) => list.push({ name: `history-${head}`, repo: root,
    args: ['--prepare-only', '--no-auto-context', '--head', head, '--base', commits[i + 1]!] }));
  return list;
}

function configureAgents(dir: string): string {
  fs.mkdirSync(dir);
  const script = posix(path.join(skill, 'scripts/mock_agent.py')); // one mock for both languages
  const review = { label: 'mock built-in review', run: [script, '--built-in-review'] };
  const interpreter = execFileSync(python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(dir, 'mock.json'), JSON.stringify({ command: interpreter, run: [script, '{prompt_file}'], code_review: review }));
  fs.writeFileSync(path.join(dir, 'mock-skill.json'), JSON.stringify({ extends: 'mock',
    code_review: { label: 'Mock skill', skill: 'mock-review', arguments: 'medium', default: true } }));
  for (const name of fs.existsSync(recordings) ? fs.readdirSync(recordings) : []) {
    fs.writeFileSync(path.join(dir, `replay-${name}.json`), JSON.stringify({ command: process.execPath,
      run: [posix(path.join(here, 'replay.mjs')), '{prompt_file}', posix(path.join(recordings, name))],
      code_review: { label: 'Claude Code /code-review', skill: 'code-review', arguments: 'medium', default: true } }));
  }
  return dir;
}

// ------------------------------------------------------------------ recording

function record(name: string, args: string[]): void {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-record-'));
  const result = spawnSync(python, [path.join(skill, 'scripts/pr_review.py'), '--workdir', top, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const work = /^WORKDIR (.*?)\r?$/m.exec(result.stdout)?.[1];
  if (result.status !== 0 || !work) throw new Error(`the review failed (${result.status}); nothing was recorded`);
  const target = path.join(recordings, name);
  fs.mkdirSync(target, { recursive: true });
  for (const file of fs.readdirSync(path.join(work, 'out')).filter(f => f.endsWith('.txt'))) {
    const text = fs.readFileSync(path.join(work, 'out', file), 'utf8').replaceAll('\r\n', '\n');
    fs.writeFileSync(path.join(target, file), [posix(work), work.replaceAll('\\', '\\\\'), work].reduce((t, p) => t.replaceAll(p, '{{WORKDIR}}'), text));
  }
  const agent = args.indexOf('--agent');
  if (agent >= 0) args.splice(agent, 2); // the replay takes its place
  fs.writeFileSync(path.join(target, 'review.json'), JSON.stringify({ args }, null, 2) + '\n');
  fs.rmSync(top, { recursive: true, force: true });
  console.log(`recorded ${name}`);
}

// ------------------------------------------------------------------ main

async function main(): Promise<number> {
  if (process.argv[2] === '--record') { record(process.argv[3]!, process.argv.slice(4)); return 0; }
  const { values } = parseArgs({ options: { left: { type: 'string' }, right: { type: 'string' }, only: { type: 'string', default: '' },
    history: { type: 'string', default: '6' }, jobs: { type: 'string', default: '6' } } });
  const parse = (text: string) => text.split(' ').map((w, i) => (i && /\.(py|mts)$/.test(w) ? path.resolve(w) : w));
  const left = parse(values.left ?? `${python} ${path.relative(process.cwd(), path.join(skill, 'scripts/pr_review.py'))}`);
  const right = values.right ? parse(values.right) : left;
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'parity-')));
  const agents = configureAgents(path.join(top, 'agents'));
  const todo = scenarios(top, Number(values.history)).filter(s => new RegExp(values.only!).test(s.name));
  const total = todo.length;
  let different = 0, turn: Promise<unknown> = Promise.resolve();
  const next = <T,>(work: () => Promise<T>): Promise<T> => { const result = turn.then(work); turn = result; return result; };
  await Promise.all(Array.from({ length: Number(values.jobs) }, async () => {
    for (let s = todo.shift(); s; s = todo.shift()) {
      const side = (command: string[], name: string) => run(command, s!, path.join(top, 'work', s!.name, name), agents);
      const [a, b] = s.inTurn ? await next(async () => [await side(left, 'l'), await side(right, 'r')] as const)
        : await Promise.all([side(left, 'l'), side(right, 'r')]);
      const found = differences(a, b);
      if (found.length) different++;
      console.log(`${found.length ? 'DIFF' : 'same'} ${s.name} (exit ${a.code}, ${a.files.size} files)`);
      for (const d of found.slice(0, 8)) console.log(`    ${d}`);
      if (found.length > 8) console.log(`    and ${found.length - 8} more`);
    }
  }));
  console.log(`${total - different} of ${total} the same`);
  fs.rmSync(top, { recursive: true, force: true });
  return different ? 1 : 0;
}

process.exitCode = await main();
