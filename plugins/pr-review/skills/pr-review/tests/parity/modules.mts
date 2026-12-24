// Do the translated modules give the same results as the Python ones, on the test repository and on random input?
//
//   node modules.mts [seed]
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as agents from '../../scripts/agents.mts';
import * as discovery from '../../scripts/discovery.mts';
import { removeTree } from '../../scripts/processes.mts';
import * as scope from '../../scripts/scope.mts';
import { json, posix, sorted } from '../../scripts/text.mts';
import { build, commit, git } from './fixture.mts';

const seed = Number(process.argv[2] ?? 1);
let state = seed;
/** Random, but the same for the same seed. */
const random = (n: number): number => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};
const pick = <T,>(from: readonly T[]): T => from[random(from.length)]!;
const several = <T,>(n: number, one: () => T): T[] => Array.from({ length: n }, one);

const PIECES = ['a', 'Ab', 'x_y', 'snake_case', 'camelCase', 'PascalCase', 'dotted.key', 'æble', 'Ærø_sum', 'été', '日本語', '🙂', '𝒳yz', 'e\u0301', '²', '٣',
  '`', '`kode.sti`', '(', ')', 'call(', 'widget_x(', 'print(', '[', ']', '](', '<', '>', '#', '%C3%B8', '%2e%2e', '%zz', '%', '/', '//', '\\', '..', '.', '-', '_',
  ':', 'http://a.b/c', 'HTTPS://X', 'mailto:x', ' ', '  ', '\t', '\n', '\n\n', '\r\n', '\u2028', '\u0085', '\u00a0', '\u200b', '\ufeff', '\f', '\x1c',
  'openspec/changes/', 'openspec/specs/', 'archive/', 'ny-ting', 'README.md', 'docs/', "'", '"', ',', 'references:', 'store:', '- ', 'id: ', 'name'] as const;
const text = (n: number) => several(random(n), () => pick(PIECES)).join('');
const FOLDERS = ['docs', 'doc', 'openspec', 'specs', 'changes', 'archive', 'adr', 'notes', 'tests', 'my-test', 'Spec_x', 'helm', 'deploy', 'src', 'instructions',
  'skills', 'æ', 'historical', 'node_modules'] as const;
const FILES = ['README.md', 'AGENTS.md', 'Agents.MD', 'a.txt', 'x.py', 'x_test.go', 'app.spec.ts', 'latest.js', 'config.yaml', 'config.yml', 'Dockerfile',
  'docker-compose.yml', 'compose.yaml', 'CODEOWNERS', '.gitignore', 'noext', 'a.tar.gz', 'spec.md', 'proposal.md', 'main.tf', 'x.feature', 'ø å.md', 'İ.md', 'uv.lock',
  'go.sum', 'deployments.yaml', 'v1.2'] as const;
const file = () => [...several(random(4), () => pick(FOLDERS)), pick(FILES)].join('/');

/** A repository of documents that link to each other in every odd way. */
function documents(top: string, n: number): string {
  const repo = path.join(top, `docs-${n}`);
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  const files: Record<string, string> = {}, used = new Set<string>();
  const targets = ['../', '../../x.md', '/', '/docs', 'docs/', './', '#x', '..%2f..', 'C:/x.md', 'a\\b.md', '%00', 'docs/README.md#a%20b', 'http://[x', 'ftp://x', '.', 'x//y.md'];
  for (const name of several(25, file)) {
    // Windows cannot hold both a file and a folder, or two spellings, of one name.
    const all = name.toLowerCase().split('/').map((_, i, p) => p.slice(0, i + 1).join('/'));
    if (Object.keys(files).some(f => all.includes(f.toLowerCase())) || used.has(name.toLowerCase())) continue;
    all.forEach(a => used.add(a));
    files[name] = several(random(8), () => random(3) ? `[${pick(PIECES)}](${pick(['', '<'])}${pick([...targets, file(), file(), pick(FILES), encodeURI(file())])}${pick(['', '>', ' "titel"', '#x'])})` : text(12)).join(pick(['\n', ' ', '\r\n']));
  }
  files['openspec/config.yaml'] ??= `${pick(['store: ', 'store:\t"', '\u2028store: '])}${pick(['central', 'ærø', "x'y"])}\nreferences:${pick([' [a, "b", \'c\' ]', '\n  - a\n- "b": x\n  - id: c # d\nx: 1', ' # nej\n  -  a # b\n'])}\n`;
  commit(repo, 'x', files, random(2) ? { 'docs/link.md': pick(['README.md', '../README.md', '../../x', '/etc/passwd', 'sub/']), 'LINK/AGENTS.md': '../docs/link.md' } : {});
  return repo;
}

function checkout(top: string, name: string, repo: string, ref: string): string {
  const target = path.join(top, name);
  git(top, ['clone', '-q', '-c', 'core.symlinks=false', '-c', 'core.longpaths=true', '--no-checkout', repo, target]);
  git(target, ['checkout', '-q', '--detach', `origin/${ref}`]);
  return target;
}

const paths = (repo: string, a: string, b: string): string[][] => {
  const fields = git(repo, ['diff', '--name-status', '-z', '--no-renames', a, b]).split('\0');
  return fields.filter((_, i) => i % 2).map(f => [f]);
};

const GOOD = { command: 'x', run: ['--go', '{instruction}', '{permissions}', '{options}'], model: ['-m', '{model}'], effort: ['-e{effort}'] };
const CONFIGS: [name: string, fields: unknown][] = [['claude', null], ['codex', null], ['copilot', null], ['mock', null], ['nope', null], ['../x', null],
  ['mine', GOOD], ['mine', { ...GOOD, run: ['{prompt}', '{x}', '{prompt_file}'], env: { X_A: '{workdir}/{nope}' } }], ['mine', { ...GOOD, answer: 'file' }],
  ['mine', { ...GOOD, answer: 'file', run: ['{answer_file}', '{prompt_file}'] }], ['mine', { extends: 'copilot', default_model: 'æ', default_effort: 'low' }],
  ['mine', { extends: 'copilot', keep_github_token: false }], ['claude', { extends: 'claude', permissions: ['a', '{git}x'] }], ['mine', { extends: 'mine' }],
  ['mine', { ...GOOD, comand: 1 }], ['mine', { ...GOOD, run: 'x' }], ['mine', { ...GOOD, run: [] }], ['mine', { ...GOOD, run: [1] }], ['mine', { run: ['{prompt}'] }], ['mine', []],
  ['mine', { ...GOOD, env: { A: 1 } }], ['mine', { ...GOOD, env: [] }], ['mine', { ...GOOD, keep_github_token: 'yes' }], ['mine', { ...GOOD, git: 'x' }], ['mine', { ...GOOD, default_model: null }],
  ['mine', { ...GOOD, code_review: { label: 'x' } }], ['mine', { ...GOOD, code_review: { skill: 'x' } }], ['mine', { ...GOOD, code_review: { label: 'x', skill: 'y', run: [] } }],
  ['mine', { ...GOOD, code_review: {} }], ['mine', { ...GOOD, code_review: { label: 'x', skill: 'y', permissions: ['p'], nope: 1 } }], ['mine', { ...GOOD, code_review: { label: 'x', skill: 'y', permissions: ['p'] } }]];
const VARIABLES = [{}, { PR_REVIEW_MINE_MODEL: 'a b', PR_REVIEW_JUDGE_MODEL: 'j', PR_REVIEW_EFFORT: 'max' }, { PR_REVIEW_CLAUDE_ARGS: ' --one  "two three"\t4 ', PR_REVIEW_REVIEW_MODEL: 'r' },
  { PR_REVIEW_MINE_EFFORT: 'x y', PR_REVIEW_CODEX_EFFORT: 'low' }];

function cases(top: string): [string, unknown[]][] {
  const repo = build(top), list: [string, unknown[]][] = [];
  const names = [...several(400, file), 'a', 'openspec', 'openspec/changes', 'x/openspec/changes/archive', 'docs/archive', 'archive'];
  for (const name of names) for (const f of ['classify', 'historical', 'document']) list.push([f, [name]]);
  // U+FEFF is white space in JavaScript, but not in Python.
  for (let i = 0; i < 300; i++) list.push(['terms', [several(random(5), file), text(60).replaceAll('\ufeff', '')]], ['references', [text(40).replaceAll('\ufeff', '').replace(/^/, pick(['', 'references:', 'references:\n- '])) ]]);
  for (let i = 0; i < 40; i++) list.push(['parts', [several(random(120), () => file()).filter((f, n, all) => all.indexOf(f) === n).map(f => [f, random(pick([10, 9000, 200_000]))]), 1 + random(9)]]);

  const base = checkout(top, 'base', repo, 'main');
  for (const branch of ['feature', 'large']) {
    const head = checkout(top, `head-${branch}`, repo, branch), entries = paths(repo, 'main', branch);
    list.push(['context', [base, head, entries.flat(), 'beregn_pris billing-service openspec/changes/ny-pris/x']], ['diffs', [head, 'origin/main', 'HEAD', entries]],
      ['diffs', [head, 'origin/main', 'HEAD', entries.slice(1)]]);
  }
  const odd = paths(repo, 'main', 'odd-names').flat();
  list.push(['context', [base, base, odd, '']], ['generated', [base, [...odd, ...names, 'gen/a.txt', 'gen/uv.lock', 'x.snap', 'ø.snap']]]);
  for (let i = 0; i < 12; i++) {
    const docs = documents(top, i), clone = checkout(top, `docs-${i}-clone`, docs, 'main'), all = discovery.inventory(clone);
    const changed = several(4, () => pick(all));
    list.push(['context', [clone, clone, changed, text(30) + ' openspec/changes/archive/x openspec/changes/changes/']], ['configs', [clone, all]]);
  }
  for (const [name, fields] of CONFIGS) for (const variables of VARIABLES) for (const [mode, stage] of [['prompt', 'code'], ['skill', 'judge-r1'], ['prompt', '']]) list.push(['command', [name, fields, variables, mode, stage]]);
  for (const name of ['codex', 'mock']) list.push(['command', [name, null, {}, 'review', 'code']]);
  return list;
}

// ------------------------------------------------------------------ this side

const temporary = <T,>(use: (folder: string) => T): T => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'module-')));
  try { return use(folder); } finally { removeTree(folder); }
};

const FUNCTIONS: Record<string, (...args: any[]) => unknown> = {
  classify: discovery.classify, historical: discovery.historical, document: discovery.document, terms: discovery.searchTerms,
  references: discovery.openspecReferences, configs: discovery.openspecConfigs,
  parts: (sizes, most) => { const { parts, oversized } = scope.planParts(sizes, most); return [parts, oversized]; },
  generated: (base, all) => { const { declared, lockfiles } = scope.generatedPaths(base, all); return [sorted(declared), sorted(lockfiles)]; },
  diffs: (repo, base, head, entries) => {
    const raw = (...only: string[]) => execFileSync('git', ['diff', base, head, '--', ...only], { cwd: repo, maxBuffer: Infinity });
    return scope.fileDiffs(raw(), entries, entry => raw(...entry));
  },
  context: (base, head, changed, claims) => temporary(meta => {
    const info = discovery.prepareContext(base, head, changed, claims, meta);
    return [info, Object.fromEntries(sorted(fs.readdirSync(meta)).map(f => [f, fs.readFileSync(path.join(meta, f), 'utf8')]))];
  }),
  command: (name, fields, variables, mode, stage) => temporary(folder => {
    Object.assign(process.env, { PR_REVIEW_AGENTS_DIR: folder }, variables);
    try {
      if (fields !== null) fs.writeFileSync(path.join(folder, `${name}.json`), JSON.stringify(fields));
      const prompt = path.join(folder, 'p æ.md');
      fs.writeFileSync(prompt, 'Prompt {model}');
      const { cmd, env } = agents.command(name, mode, path.join(folder, 'work'), mode === 'review' ? 'abc123' : prompt, path.join(folder, 'out.txt'), stage);
      const kept = Object.fromEntries(Object.entries(env).filter(([k]) => /^(CLAUDE_CODE_DISABLE|CLAUDE_CODE_SUBPROCESS|X_)/.test(k) || k.includes('TOKEN') && k.includes('GITHUB')));
      const found = JSON.stringify([cmd, kept, agents.load(name).unchecked, agents.notes(name)]);
      return JSON.parse(found.replaceAll(JSON.stringify(folder).slice(1, -1), '<DIR>').replaceAll(posix(folder), '<DIR>'));
    } catch (error) {
      if (!(error instanceof agents.AgentError)) throw error;
      return error.message.replaceAll(folder, '<DIR>');
    } finally {
      for (const key of Object.keys(variables)) delete process.env[key];
    }
  }),
};
agents.host.program = command => [command];
agents.host.claudeCommandsWork = () => true;

/** Each side has its own git wrapper and its own interpreter. JSON files are compared by content. */
const comparable = (value: unknown): string => JSON.stringify(value, (key, v) => {
  if (/\.json$/.test(key) && typeof v === 'string') return JSON.parse(v);
  return typeof v !== 'string' ? v : v.replace(/(?:'[^'\n]*'|[^\s('`]+)(?: -I)? (?:'[^'\n]*\/runner\/git_ro\.\w+'|[^\s'`]*\/runner\/git_ro\.\w+)/g, '<GIT-RO>')
    .replace(/'?<DIR>\/work\/runner\/git-ro'?/g, '<GIT-RO>').replace(/^.*[\\/](?:python[\w.]*|node)(?:\.exe)?$/i, '<INTERPRETER>').replace('{node}', '<INTERPRETER>');
});

// ------------------------------------------------------------------ the git wrapper

async function gitWrapper(top: string): Promise<string[]> {
  const work = path.join(top, 'work æ'), python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
  fs.mkdirSync(work);
  fs.renameSync(path.join(top, 'head-feature'), path.join(work, 'head'));
  agents.installGitRo(path.join(work, 'runner'));
  fs.copyFileSync(path.join(import.meta.dirname, '../../scripts/git_ro.py'), path.join(work, 'runner/git_ro.py'));
  const FIXED: string[][] = [[], ['log'], ['-C'], ['-C', 'head'], ['-C', 'head', '-C', 'head', 'log'], ['-C', '..', 'log'], ['-C', 'runner', 'log'], ['-C', 'nope', 'log'], ['-C', posix(top), 'log'],
    ['-C', path.join(work, 'head'), 'log', '-1', '--format=%s'], ['-C', 'head/docs', 'log'], ['-C', 'sources/..', 'log'], ['-C', 'HEAD', 'log', '-1', '--format=%H'],
    ...['push', 'config', 'constructor', '--version', 'log\n'].map(c => ['-C', 'head', c])];
  const WORDS = ['--', '-1', '-S', '-Sberegn', '-O', '-Ox', '-wS', '-n1', '-p', '-U3', '-U', '-L1,2:src/pris.py', '--stat', '--output=x', '--outp', '--no-index', '--textconv', '--ext-diff', '--format=%s',
    '--format=%G? %s', '--name-only', '--contents', '--contents=x', '--diff-filter=A', '--no-textconv', '-C', '-M90%', '-w\n', 'HEAD', 'HEAD~1', 'origin/main', 'src/pris.py', 'docs/søgning.md', '..', '../x', 'a/../b',
    '..\\x', 'C:x', '/etc/passwd', '\\x', 'HEAD:docs/søgning.md', 'origin/main..HEAD', '-t', '-s', '--short', '--porcelain', '--is-ancestor', 'main', '*', 'a b', '"', "'"];
  const HARMLESS = ['-1', '-p', '--stat', '--name-only', 'HEAD', 'origin/main', 'src/pris.py', 'docs/søgning.md', '-s', '-w', '--', 'origin/main..HEAD', '-n1'];
  const calls = [...FIXED, ...several(70, () => ['-C', 'head', pick(['log', 'show', 'diff', 'blame', 'status', 'ls-files']), ...several(random(4), () => pick(HARMLESS))]), ...several(90, () => ['-C', 'head', pick(['log', 'show', 'diff', 'diff', 'diff', 'blame', 'status', 'merge-base', 'rev-parse', 'ls-files', 'ls-tree', 'cat-file']), ...several(1 + random(3), () => pick(WORDS))])];
  const one = (program: string, args: string[]) => new Promise<string>(resolve => {
    const child = spawn(program, args, { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    child.on('close', code => resolve(`${code} ${out.replaceAll('\r\n', '\n').split('\n').filter(l => !/Warning: |--trace-warnings/.test(l)).join('\n')}`));
  });
  const wrong: string[] = [], codes: Record<string, number> = {};
  await Promise.all(several(6, async () => {
    for (let args = calls.shift(); args; args = calls.shift()) {
      const [a, b] = await Promise.all([one(python, ['-I', path.join(work, 'runner/git_ro.py'), ...args]), one(process.execPath, [path.join(work, 'runner/git_ro.mts'), ...args])]);
      codes[a.split(' ', 1)[0]!] = (codes[a.split(' ', 1)[0]!] ?? 0) + 1;
      // Python writes refusals in the encoding of the console.
      if (a !== b && a.replace(/[^ -~\n]/g, '') !== b.replace(/[^ -~\n]/g, '')) wrong.push(`git_ro ${JSON.stringify(args)}\n  python ${JSON.stringify(a.slice(0, 300))}\n  node   ${JSON.stringify(b.slice(0, 300))}`);
    }
  }));
  console.log('git_ro exit codes:', codes);
  return wrong;
}

// ------------------------------------------------------------------ main

const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'modules-')));
try {
  const list = cases(top), input = path.join(top, 'cases.json');
  fs.writeFileSync(input, JSON.stringify(list));
  const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
  const expected = JSON.parse(execFileSync(python, [path.join(import.meta.dirname, 'modules.py'), input], { encoding: 'utf8', maxBuffer: Infinity }));
  const count: Record<string, [number, number]> = {}, wrong: string[] = [];
  list.forEach(([name, args], i) => {
    const a = comparable(expected[i]), b = comparable(FUNCTIONS[name]!(...args));
    (count[name] ??= [0, 0])[a === b ? 0 : 1]++;
    if (a === b) return;
    const at = [...a].findIndex((c, n) => c !== b[n]), from = Math.max(0, at - 60);
    wrong.push(`${name} ${json(args).replace(/\s+/g, ' ').slice(0, 250)}\n  python …${a.slice(from, at + 160)}\n  node   …${b.slice(from, at + 160)}`);
  });
  wrong.push(...await gitWrapper(top));
  for (const [name, [same, not]] of Object.entries(count)) console.log(`${not ? 'DIFF' : 'same'} ${name}: ${same} of ${same + not}`);
  const seen = new Map<string, number>();
  for (const w of wrong) { const key = w.split(' ', 1)[0]!, n = seen.get(key) ?? 0; seen.set(key, n + 1); if (n < 4) console.log(w); }
  console.log(`seed ${seed}: ${wrong.length} different`);
  process.exitCode = wrong.length ? 1 : 0;
} finally {
  removeTree(top);
}
