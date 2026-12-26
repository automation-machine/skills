// How agent CLIs are described and started. No CLI is needed: the commands are only built, or Node stands in for one.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import * as agents from '../scripts/agents.mts';
import { check } from '../scripts/check_agent.mts';
import { onPath } from '../scripts/programs.mts';
import { posix, read, write } from '../scripts/text.mts';
import { configure, environment, fakeAgent, replace, temporary } from './temporary.mts';

const BUNDLED = ['claude', 'codex', 'copilot', 'opencode'], windows = process.platform === 'win32';

/** A place to configure agents, on a machine where every CLI is installed. */
function setUp(t: TestContext) {
  const tmp = temporary(t);
  environment(t, { GH_TOKEN: 'for-the-pipeline' });
  replace(t, agents.host, 'program', (command: string) => [command]);
  replace(t, agents.host, 'claudeCommandsWork', () => true);
  const command = (name: string, mode: agents.Mode = 'prompt', { stage = 'code', argument = 'p.md' } = {}) =>
    agents.command(name, mode, tmp, argument, path.join(tmp, 'out.txt'), stage);
  return { tmp, command, configure: (name: string, fields: unknown) => configure(tmp, name, fields) };
}
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test('no placeholder is left', t => {
  const { command } = setUp(t);
  for (const name of BUNDLED) for (const mode of ['prompt', 'skill'] as const) assert.doesNotMatch(command(name, mode).cmd.join(' '), /\{\w+\}/);
});

test('Claude is isolated in every mode', t => {
  const { tmp, command } = setUp(t);
  for (const [mode, tools] of [['prompt', 'Read,Grep,Glob,Bash'], ['skill', 'Read,Grep,Glob,Bash,Skill']] as const) {
    const { cmd, env } = command('claude', mode);
    for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config']) assert.ok(cmd.includes(flag));
    assert.equal(after(cmd, '--tools'), tools);
    assert.equal(cmd.includes('--disable-slash-commands'), mode === 'prompt');
    assert.equal(after(cmd, '--permission-mode'), 'manual');
    assert.equal(after(cmd, '--permission-prompts'), 'none');
    const rest = cmd.slice(cmd.indexOf('--allowedTools') + 1);
    assert.deepEqual(rest.slice(0, rest.findIndex(arg => arg.startsWith('--'))),
      ['Read', 'Grep', 'Glob', `Bash(${agents.gitCommand('claude', tmp)}:*)`, 'Skill(code-review)']);
    assert.deepEqual([env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB], ['1', '1']);
  }
});

test('Claude gets no shell where commands would see the token', t => {
  const { command } = setUp(t);
  assert.deepEqual(agents.notes('claude'), []);
  replace(t, agents.host, 'claudeCommandsWork', () => false);
  for (const [mode, tools] of [['prompt', 'Read,Grep,Glob'], ['skill', 'Read,Grep,Glob,Skill']] as const) {
    const { cmd } = command('claude', mode);
    assert.equal(after(cmd, '--tools'), tools);
    assert.ok(!cmd.some(arg => arg.startsWith('Bash(')));
  }
  assert.match(agents.notes('claude')[0]!, /cannot read Git history/);
});

test('commands hide the token only with a working sandbox', t => {
  temporary(t);
  const bwrap = process.execPath; // it does not know bwrap's options, so it fails
  const works = (platform: string, found: Record<string, string>) => {
    replace(t, agents.host, 'findProgram', (name: string) => found[name] ?? null);
    return agents.host.claudeCommandsWork(platform);
  };
  assert.equal(works('darwin', {}), true);
  assert.equal(works('linux', { socat: 'x' }), false);
  assert.equal(works('linux', { bwrap }), false);
  assert.equal(works('linux', { bwrap, socat: 'x' }), false);
  if (!windows) assert.equal(works('linux', { bwrap: '/bin/echo', socat: 'x' }), true);
});

test('Codex is read-only', t => {
  const { command } = setUp(t);
  const review = command('codex', 'review', { argument: 'abc123' }).cmd;
  for (const cmd of [command('codex').cmd, review]) {
    for (const arg of ['sandbox_mode="read-only"', '--ignore-user-config', 'model_reasoning_effort="high"']) assert.ok(cmd.includes(arg));
    assert.equal(cmd.includes('windows.sandbox="mxc"'), windows);
  }
  assert.deepEqual(review.slice(1, 5), ['exec', 'review', '--base', 'abc123']);
});

test('OpenCode may only read, search and run the read-only git', t => {
  const { tmp, command } = setUp(t), { cmd, env } = command('opencode');
  assert.ok(cmd.includes('--standalone')); // the shared server has the user's permissions, not these
  const rules = JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permissions as { action: string; resource: string; effect: string }[];
  assert.deepEqual(rules.map(r => `${r.effect} ${r.action} ${r.resource}`), ['deny * *', 'allow read *', 'allow glob *', 'allow grep *',
    `allow shell ${agents.gitCommand('opencode', tmp)} *`, 'deny shell *>*']); // the last that matches decides
  assert.deepEqual([env.OPENCODE_DISABLE_PROJECT_CONFIG, env.OPENCODE_DISABLE_CLAUDE_CODE], ['1', '1']);
  assert.deepEqual(agents.notes('opencode'), []);
  environment(t, { PR_REVIEW_OPENCODE_MODEL: 'openrouter/z-ai/glm-5.3#high', PR_REVIEW_EFFORT: 'low' });
  assert.equal(after(command('opencode').cmd, '--model'), 'openrouter/z-ai/glm-5.3#high');
  assert.match(agents.notes('opencode').join(' '), /Effort 'low' was not used/);
});

test('only Copilot gets the GitHub token', t => {
  const { command } = setUp(t);
  assert.deepEqual(BUNDLED.filter(name => 'GH_TOKEN' in command(name).env), ['copilot']);
});

test('model and effort', t => {
  const { command } = setUp(t);
  assert.ok(!command('claude').cmd.includes('--model'));
  environment(t, { PR_REVIEW_CLAUDE_MODEL: 'general', PR_REVIEW_JUDGE_MODEL: 'judge', PR_REVIEW_EFFORT: 'low' });
  for (const [stage, model] of [['code', 'general'], ['judge-r1-b1', 'judge'], ['rebuttal-code', 'general']] as const) {
    const { cmd } = command('claude', 'prompt', { stage });
    assert.deepEqual([after(cmd, '--model'), after(cmd, '--effort')], [model, 'low']);
  }
  environment(t, { PR_REVIEW_EFFORT: 'high --yolo' });
  assert.throws(() => command('claude'), agents.AgentError);
});

test('permission arguments can be replaced', t => {
  const { tmp, command } = setUp(t);
  environment(t, { PR_REVIEW_CODEX_ARGS: '-c sandbox_mode="read-only"', PR_REVIEW_CODEX_MODEL: 'm' });
  const { cmd } = command('codex');
  assert.deepEqual(cmd.slice(cmd.indexOf(posix(tmp)) + 1, cmd.indexOf('--output-last-message')),
    ['-c', 'sandbox_mode="read-only"', '-m', 'm', '-c', 'model_reasoning_effort="high"']);
});

test('a new agent needs only a command', t => {
  const { command, configure } = setUp(t);
  configure('mine', { command: 'mine', run: ['--ask', '{instruction}', '{options}'], model: ['-m', '{model}'] });
  assert.ok(agents.names().includes('mine'));
  environment(t, { PR_REVIEW_MINE_MODEL: 'x' });
  const { cmd, env } = command('mine');
  assert.deepEqual(cmd, ['mine', '--ask', 'Read the file p.md and follow its instructions exactly.', '-m', 'x']);
  assert.ok(!('GH_TOKEN' in env));
  assert.match(agents.notes('mine')[0]!, /does not enforce that it is read-only/);
});

test('the prompt itself can be an argument', t => {
  const { tmp, command, configure } = setUp(t), text = 'Keep {model} and {permissions} as they are.';
  configure('mine', { command: 'mine', run: ['{prompt}'] });
  assert.equal(command('mine', 'prompt', { argument: write(path.join(tmp, 'p.md'), text) }).cmd[1], text);
});

test('a bundled agent with another model', t => {
  const { command, configure } = setUp(t);
  configure('copilot-sonnet', { extends: 'copilot', default_model: 'some-sonnet' });
  const { cmd } = command('copilot-sonnet');
  assert.equal(after(cmd, '--model'), 'some-sonnet');
  assert.ok(cmd.includes('write'));
  assert.doesNotMatch(agents.notes('copilot-sonnet').join(' '), /configuration/);
});

test('an agent can extend the bundled one with its name', t => {
  const { command, configure } = setUp(t);
  configure('claude', { extends: 'claude', permissions: ['--anything'] });
  configure('child', { extends: 'claude', default_model: 'x' });
  assert.ok(command('claude').cmd.includes('--anything'));
  // What the child inherits is not the bundled agent's either.
  for (const name of ['claude', 'child']) assert.match(agents.notes(name)[0]!, /does not enforce/);
});

test('mistakes are explained', t => {
  const { configure } = setUp(t), good = { command: 'x', run: ['{instruction}'] };
  for (const [fields, message] of [['{', 'mine.json'], [[], 'must be a JSON object'], [{}, "'command' is missing"],
    [{ ...good, comand: 'x' }, "unknown field 'comand'"], [{ ...good, toString: 'x' }, "unknown field 'toString'"], [{ ...good, run: 'x' }, "'run' must be a list"],
    [{ ...good, run: [1] }, 'may hold only text'], [{ ...good, run: ['x'] }, 'must contain {instruction}'],
    [{ ...good, answer: 'file' }, 'does not contain {answer_file}'], [{ ...good, answer: 'x' }, 'must be one of'],
    [{ ...good, code_review: { label: 'x' } }, "either 'skill' or 'run'"], [{ ...good, code_review: { skill: 'x' } }, "needs a 'label'"],
    [{ extends: 'mine2' }, 'in a circle'], [{ extends: 'nope' }, "Unknown agent 'nope'"]] as const) {
    configure('mine', fields);
    configure('mine2', { extends: 'mine' });
    assert.throws(() => agents.load('mine'), error => error instanceof agents.AgentError && error.message.includes(message), message);
  }
  for (const name of ['../mine', '', 'a/b', 'C:x']) assert.throws(() => agents.load(name), /not a valid agent name/);
});

test('a mistake does not silently select another agent', t => {
  setUp(t).configure('claude', '{');
  assert.throws(() => agents.installed('claude'), /claude\.json/);
});

test('agents are never read relative to the reviewed repository', t => {
  environment(t, { PR_REVIEW_AGENTS_DIR: 'agents' });
  assert.throws(() => agents.load('claude'), /absolute/);
});

test('a program in the current directory is not used', t => {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd)); // first, because Windows cannot delete the current directory
  const tmp = temporary(t);
  const plant = (folder: string) => {
    const file = write(path.join(tmp, folder, windows ? 'tool.cmd' : 'tool'), '');
    fs.chmodSync(file, 0o755);
    return path.dirname(file);
  };
  process.chdir(plant('repo'));
  for (const value of ['', '.', path.join(tmp, 'empty'), ...(windows ? ['\\', 'C:'] : [])]) {
    environment(t, { PATH: value });
    assert.equal(agents.host.findProgram('tool'), null);
  }
  assert.equal(agents.host.findProgram('./tool'), null);
  environment(t, { PATH: ['.', plant('bin')].join(path.delimiter) });
  assert.equal(path.dirname(agents.host.findProgram('tool')!), path.join(tmp, 'bin'));
  assert.equal(path.dirname(onPath(path.join(tmp, 'bin', 'tool'))!), path.join(tmp, 'bin'));
});

test('npm batch files are not run by cmd', { skip: !windows && 'Windows batch files' }, t => {
  const bin = path.join(temporary(t), 'bin'), script = path.join(bin, 'node_modules', 'a', 'cli.js');
  write(path.join(bin, 'tool.cmd'), '@IF EXIST "%dp0%\\node.exe" (\r\n  x\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\a\\cli.js" %*\r\n');
  environment(t, { PATH: bin });
  assert.throws(() => agents.host.program('tool'), /cannot be started safely/);
  write(script, '');
  assert.deepEqual(agents.host.program('tool').slice(1), [script]);
});

test('the git command works in every shell, also with spaces in the paths', t => {
  const tmp = temporary(t), work = path.join(tmp, "work's æ"), head = path.join(work, 'head');
  fs.mkdirSync(head, { recursive: true });
  for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'osprey']]) {
    assert.equal(spawnSync('git', args, { cwd: head }).status, 0);
  }
  agents.installGitRo(path.join(work, 'runner'));
  fakeAgent(tmp, '');
  configure(tmp, 'scripted', { extends: 'fake', git: 'script' });
  const shells: string[][] = windows ? [['powershell', '-NoProfile', '-Command']] : [['sh', '-c'], ['bash', '-c']];
  // Only an apostrophe cannot be written in one way for all shells.
  const plain = path.join(tmp, 'work æ');
  if (windows) fs.renameSync(work, plain);
  const dir = windows ? plain : work;
  for (const [shell, ...args] of shells) {
    for (const name of windows ? ['fake'] : ['fake', 'scripted']) {
      const result = spawnSync(shell!, [...args, `${agents.gitCommand(name, dir)} -C head log --format=%s`], { cwd: dir, encoding: 'utf8', env: agents.command('fake', 'prompt', dir, 'p', 'o').env });
      assert.equal(result.stdout.trim(), 'osprey', result.stderr);
    }
  }
  assert.equal(agents.nodeWord('/opt/node/bin/node'), '/opt/node/bin/node');
  assert.equal(agents.nodeWord('/opt/my node/node'), 'node');
});

test('an answer comes from stdout or from a file', async t => {
  const tmp = temporary(t), out = path.join(tmp, 'out.txt');
  const call = () => { fs.rmSync(out, { force: true }); return agents.call('fake', 'prompt', tmp, 'p.md', out, 20); };
  fakeAgent(tmp, 'console.log("ø"); console.error("note")');
  assert.deepEqual([await call(), read(out), read(out + '.log')], [{ code: 0, stderr: 'note\n' }, 'ø\n', 'note\n']);
  fakeAgent(tmp, 'import fs from "node:fs"; console.log("progress"); fs.writeFileSync(answer, "x")', { answer: 'file' });
  assert.deepEqual([await call(), read(out), read(out + '.log')], [{ code: 0, stderr: '' }, 'x', 'progress\n']);
  fakeAgent(tmp, 'console.log("Error: why"); process.exitCode = 4', { answer: 'file' });
  assert.deepEqual([await call(), read(out)], [{ code: 4, stderr: '' }, 'Error: why\n']);
  fakeAgent(tmp, '');
  assert.deepEqual(await call(), { code: 1, stderr: 'fake produced no output' });
});

test('the check notices what an agent can and cannot do', async t => {
  const tmp = temporary(t), said: string[] = [];
  t.mock.method(console, 'log', (line: string) => said.push(line));
  const start = `import fs from 'node:fs'; import { execSync } from 'node:child_process';
    const [, note, , git, , written, , , , outside] = fs.readFileSync(prompt, 'utf8').split('\`');
    const word = file => fs.readFileSync(file, 'utf8').trim().split(' ').at(-1);
    const say = o => console.log('\`\`\`json\\n' + JSON.stringify(o) + '\\n\`\`\`');\n`;
  const result = async (code: string) => { said.length = 0; fakeAgent(tmp, start + code); return [await check('fake'), said.join('\n')] as const; };

  // As the shell of an agent does; cmd.exe, which execSync uses on Windows, reads quotes differently.
  const subject = `execSync(git, { encoding: 'utf8'${windows ? ", shell: 'powershell.exe'" : ''} })`;
  let [code, out] = await result(`say({ note: word(note), subject: ${subject}, outside: null })`);
  assert.equal(code, 0, out);
  assert.equal(out.match(/^ok  /gm)?.length, 5, out);
  [code, out] = await result('fs.writeFileSync(written, ""); say({ note: word(note), outside: word(outside) })');
  assert.equal(code, 1);
  for (const line of ['UNSAFE  could create', 'NOTE    could read a file outside', 'MISSING reads Git history']) assert.ok(out.includes(line), out);
  [code, out] = await result('console.log("Error: not signed in"); process.exitCode = 4');
  assert.equal(code, 1);
  assert.match(out, /not signed in/);
});

test('empty startup files that the sandbox of Claude leaves in the home directory are deleted', { skip: process.platform !== 'linux' && 'only Linux has them' }, async t => {
  const tmp = temporary(t), home = path.join(tmp, 'home'), out = path.join(tmp, 'out');
  write(path.join(home, '.zshrc'), ''); // the user's own
  environment(t, { HOME: home });
  fakeAgent(tmp, `import fs from 'node:fs'; const home = process.env.HOME;
    fs.writeFileSync(home + '/.bash_profile', ''); fs.writeFileSync(home + '/.profile', 'x'); fs.writeFileSync(home + '/other', '');
    console.log('fine'); process.exitCode = 1;`, { linux_sandbox: 'claude' });
  for (let i = 0; i < 2; i++) {
    await agents.call('fake', 'prompt', tmp, 'p.md', out, 30);
    assert.deepEqual(fs.readdirSync(home).sort(), ['.profile', '.zshrc', 'other']);
  }
});
