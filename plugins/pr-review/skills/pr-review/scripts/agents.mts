// How each agent CLI is started. An agent is a JSON file; README.md describes its fields.
//
// The files in agent-configs/ come with the skill. A user adds agents, or replaces one, in ~/.config/pr-review/agents/
// (or $PR_REVIEW_AGENTS_DIR). They name programs to run, so they are never read from the reviewed repository.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Timeout, run } from './processes.mts';
import { isAbsolute, onPath } from './programs.mts';
import { isDirectory, isFile, posix, read, sorted } from './text.mts';

const windows = process.platform === 'win32';
export const SKILL_DIR = path.dirname(import.meta.dirname);
const BUNDLED = path.join(SKILL_DIR, 'agent-configs');
/** What --agent auto looks for, in this order. */
export const AUTO = ['claude', 'codex', 'copilot', 'opencode'];

type Review = { label: string; skill?: string; arguments?: string; run?: string[]; permissions?: string[]; default?: boolean };
type Fields = {
  extends?: string; command: string; run: string[]; permissions?: string[]; windows_permissions?: string[]; stage_permissions?: string[];
  model?: string[]; effort?: string[]; default_model?: string; default_effort?: string; answer?: 'stdout' | 'file';
  git?: 'script'; linux_sandbox?: 'claude'; keep_github_token?: boolean; env?: Record<string, string>; code_review?: Review };
export type Agent = Fields & { name: string; unchecked: boolean };
export type Mode = 'prompt' | 'skill' | 'review';

type Kind = 'str' | 'list' | 'bool' | 'dict';
const FIELDS: Record<string, Kind> = { run: 'list', permissions: 'list', windows_permissions: 'list', stage_permissions: 'list', model: 'list',
  effort: 'list', extends: 'str', command: 'str', default_model: 'str', default_effort: 'str', answer: 'str', git: 'str',
  linux_sandbox: 'str', keep_github_token: 'bool', env: 'dict', code_review: 'dict' };
const REVIEW_FIELDS: Record<string, Kind> = { label: 'str', skill: 'str', arguments: 'str', run: 'list', permissions: 'list', default: 'bool' };
const CHOICES: Record<string, string[]> = { answer: ['stdout', 'file'], git: ['script'], linux_sandbox: ['claude'] };
/** Fields that a user's own agent may change in a bundled one without changing what the agent is allowed to do. */
const HARMLESS = ['extends', 'default_model', 'default_effort'];
const GITHUB_TOKENS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];

/** An agent that is unknown, not installed, or described wrongly. */
export class AgentError extends Error {}

// ------------------------------------------------------------------ configuration

function userDir(): string {
  const given = process.env.PR_REVIEW_AGENTS_DIR;
  if (!given) return path.join(os.homedir(), '.config', 'pr-review', 'agents');
  // A relative one could lie in the reviewed repository.
  if (!isAbsolute(given)) throw new AgentError('PR_REVIEW_AGENTS_DIR must be an absolute path');
  return given;
}

export function names(): string[] {
  const files = [BUNDLED, userDir()].filter(isDirectory).flatMap(folder => fs.readdirSync(folder));
  return sorted(new Set(files.filter(f => f.endsWith('.json') && f !== 'mock.json').map(f => f.slice(0, -5))));
}

const kindOf = (value: unknown): Kind | null => typeof value === 'string' ? 'str' : typeof value === 'boolean' ? 'bool' :
  Array.isArray(value) ? 'list' : value !== null && typeof value === 'object' ? 'dict' : null;

function check(fields: Record<string, unknown>, known: Record<string, Kind>, where: string): void {
  for (const [key, value] of Object.entries(fields)) {
    if (!Object.hasOwn(known, key)) throw new AgentError(`${where}: unknown field '${key}'; known are ${sorted(Object.keys(known)).join(', ')}`);
    if (kindOf(value) !== known[key]) throw new AgentError(`${where}: '${key}' must be a ${known[key]}`);
    const items: unknown[] = Array.isArray(value) ? value : key === 'env' ? Object.values(value as object) : [];
    if (!items.every(item => typeof item === 'string')) throw new AgentError(`${where}: '${key}' may hold only text`);
    if (key in CHOICES && !CHOICES[key]!.includes(value as string)) {
      throw new AgentError(`${where}: '${key}' must be one of ${CHOICES[key]!.join(', ')}`);
    }
  }
}

/** An agent's fields, on top of those of the agent it extends. */
export function load(name: string, bundledOnly = false, seen: string[] = []): Agent {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new AgentError(`'${name}' is not a valid agent name`);
  const own = path.join(userDir(), `${name}.json`);
  const bundled = bundledOnly || !isFile(own), file = bundled ? path.join(BUNDLED, `${name}.json`) : own;
  if (!isFile(file)) throw new AgentError(`Unknown agent '${name}'. Known agents: ${names().join(', ')}. Add one as ${own}`);
  let fields: Partial<Fields>;
  try {
    fields = JSON.parse(read(file));
  } catch (error) {
    throw new AgentError(`${file}: ${(error as Error).message}`);
  }
  if (kindOf(fields) !== 'dict') throw new AgentError(`${file}: must be a JSON object`);
  check(fields, FIELDS, file);
  check(fields.code_review ?? {}, REVIEW_FIELDS, `${file}: code_review`);
  let parent: Partial<Agent> = {};
  if (fields.extends !== undefined) {
    if (seen.includes(fields.extends)) throw new AgentError(`${file}: 'extends' goes in a circle`);
    // An agent that extends its own name builds on the bundled one.
    parent = load(fields.extends, fields.extends === name, [...seen, name]);
  }
  const unchecked = !bundled && (Object.keys(fields).some(key => !HARMLESS.includes(key)) || (parent.unchecked ?? false));
  const spec = { ...parent, ...fields, name, unchecked } as Agent;
  for (const key of ['command', 'run'] as const) {
    if (!spec[key]?.length) throw new AgentError(`${file}: '${key}' is missing`);
  }
  const review = fields.code_review, command = spec.run.join(' ');
  if (review && Object.keys(review).length) {
    if (('skill' in review) === ('run' in review)) throw new AgentError(`${file}: code_review needs either 'skill' or 'run'`);
    if (!('label' in review)) throw new AgentError(`${file}: code_review needs a 'label', which the report shows`);
  }
  if (spec.answer === 'file' && !command.includes('{answer_file}')) {
    throw new AgentError(`${file}: 'answer' is 'file', but 'run' does not contain {answer_file}`);
  }
  if (!/\{(instruction|prompt_file|prompt)\}/.test(command)) {
    throw new AgentError(`${file}: 'run' must contain {instruction}, {prompt_file} or {prompt}`);
  }
  return spec;
}

// ------------------------------------------------------------------ finding the program

/** A program on PATH or at an absolute path; never one relative to the current directory. */
export const findProgram = (command: string): string | null => isAbsolute(command) || !/[/\\]/.test(command) ? onPath(command) : null;

/** How to start a program without a shell in between. */
function program(command: string): string[] {
  const file = findProgram(command);
  if (!file) throw new AgentError(`${command} CLI not found on PATH`);
  if (!windows || !/\.(?:cmd|bat)$/i.test(file)) return [file];
  // npm installs a batch file. Windows starts those through cmd.exe, which would interpret special characters in the
  // arguments, so start what it points at instead.
  // The last such path; one before it may be the node.exe that runs it.
  const target = [...read(file).matchAll(/"%(?:~dp0|dp0%)\\?([^"%]+\.(?:js|cjs|mjs|exe))"/g)].at(-1)?.[1];
  const script = target && path.join(path.dirname(file), target);
  if (!script || !isFile(script)) {
    throw new AgentError(`${file} is a batch file that cannot be started safely; name the program itself as 'command'`);
  }
  if (/\.exe$/i.test(script)) return [script];
  const node = path.join(path.dirname(file), 'node.exe');
  return [isFile(node) ? node : findProgram('node') ?? process.execPath, script];
}

/** On Linux, Claude Code hides the token from commands with bubblewrap and socat, and runs none without them. */
function claudeCommandsWork(platform: string = process.platform): boolean {
  if (platform !== 'linux') return true;
  const bwrap = host.findProgram('bwrap');
  return Boolean(bwrap && host.findProgram('socat')) &&
    spawnSync(bwrap!, ['--unshare-user', '--unshare-pid', '--ro-bind', '/', '/', 'true'], { stdio: 'ignore', timeout: 20_000 }).status === 0;
}

/** What depends on the machine, in one place where a test can replace it. */
export const host = { findProgram, program, claudeCommandsWork };

/** Throws AgentError when the agent's program is not there. */
export const requireProgram = (name: string): string[] => host.program(fill(load(name).command, { node: process.execPath }));

export function installed(name: string): boolean {
  load(name); // a mistake in the configuration is reported, rather than hidden by using another agent
  try {
    requireProgram(name);
    return true;
  } catch (error) {
    if (error instanceof AgentError) return false;
    throw error;
  }
}

// ------------------------------------------------------------------ read-only git

const quoteForShell = (text: string): string => `'${text.replaceAll("'", `'"'"'`)}'`;
/** A path as Bash, PowerShell and permission rules all read it. Both shells take a quoted path as an argument. */
const shellWord = (file: string): string => /^[\p{L}\p{N}_./:~+@-]+$/u.test(posix(file)) ? posix(file) : quoteForShell(posix(file));

/** Put the read-only git in the work directory, with a script for agents whose permission rules name one program. */
export function installGitRo(runner: string): void {
  fs.mkdirSync(runner, { recursive: true });
  for (const name of ['git_ro.mts', 'programs.mts']) fs.copyFileSync(path.join(import.meta.dirname, name), path.join(runner, name));
  const script = path.join(runner, 'git-ro');
  fs.writeFileSync(script, `#!/bin/sh\nexec ${quoteForShell(posix(process.execPath))} ${quoteForShell(posix(path.join(runner, 'git_ro.mts')))} "$@"\n`);
  fs.chmodSync(script, 0o755); // reviewers run it by its path
}

/**
 * How a reviewer types node. A quoted program works in Bash but not in PowerShell, and the default place on Windows has a
 * space in it (C:\Program Files). Then it is the bare name, and `command` puts its directory first on PATH.
 */
export function nodeWord(node: string = process.execPath): string {
  return shellWord(node).startsWith("'") ? path.basename(node, '.exe') : shellWord(node);
}

/** The command that a reviewer types for git. */
export function gitCommand(name: string, workdir: string): string {
  if (load(name).git === 'script') return shellWord(path.join(workdir, 'runner', 'git-ro'));
  return `${nodeWord()} ${shellWord(path.join(workdir, 'runner', 'git_ro.mts'))}`;
}

// ------------------------------------------------------------------ calls

/** PR_REVIEW_<AGENT>_<SUFFIX>, such as PR_REVIEW_CLAUDE_MODEL. */
export const variable = (name: string, suffix: string): string | undefined =>
  process.env[`PR_REVIEW_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${suffix}`] || undefined;

/** The model and effort of a stage. Judge stages have their own model; rebuttals use the reviewers'. */
export function tuning(spec: Agent, stage = ''): { model?: string; effort?: string } {
  const role = stage.startsWith('judge') ? 'JUDGE' : 'REVIEW';
  const model = (stage && process.env[`PR_REVIEW_${role}_MODEL`]) || variable(spec.name, 'MODEL') || spec.default_model;
  const effort = (stage && process.env.PR_REVIEW_EFFORT) || variable(spec.name, 'EFFORT') || spec.default_effort;
  if (effort && !/^[a-z]+$/.test(effort)) throw new AgentError(`Invalid effort: ${effort}`);
  return { model, effort };
}

type Values = Record<string, string>;
const fill = (text: string, values: Values): string =>
  text.replace(/\{(\w+)\}/g, (whole, name: string) => Object.hasOwn(values, name) ? values[name]! : whole);

/** The environment without the GitHub token, and with our Node first on PATH. Windows ignores the case of names. */
function environment(spec: Agent, values: Values): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const key = (name: string) => windows ? Object.keys(env).find(k => k.toUpperCase() === name.toUpperCase()) ?? name : name;
  for (const [name, value] of Object.entries(spec.env ?? {})) env[key(name)] = fill(value, values);
  if (nodeWord() !== shellWord(process.execPath)) {
    env[key('PATH')] = [path.dirname(process.execPath), env[key('PATH')]].filter(Boolean).join(path.delimiter);
  }
  if (!spec.keep_github_token) for (const token of GITHUB_TOKENS) delete env[key(token)]; // it is for the pipeline, not for a reviewer
  return env;
}

/**
 * The command line and environment of one call.
 *
 * "prompt" runs a prompt file; "skill" too, with the agent's own review skill available; "review" runs the agent's own
 * review command against the commit in `argument`.
 */
export function command(name: string, mode: Mode, workdir: string, argument: string, out: string, stage = ''): { cmd: string[]; env: NodeJS.ProcessEnv } {
  const spec = load(name), review = spec.code_review, { model, effort } = tuning(spec, stage);
  const values: Values = { node: process.execPath, skill_dir: posix(SKILL_DIR), workdir: posix(workdir), answer_file: posix(out),
    model: model ?? '', effort: effort ?? '', base: argument };
  if (mode !== 'review') {
    values.prompt_file = posix(argument);
    values.instruction = `Read the file ${posix(argument)} and follow its instructions exactly.`;
    if (spec.run.some(item => item.includes('{prompt}'))) values.prompt = read(argument);
  }
  const override = variable(name, 'ARGS');
  let permissions: string[];
  if (override) {
    permissions = override.split(/\s+/).filter(Boolean);
  } else {
    values.git = gitCommand(name, workdir);
    permissions = [...spec.permissions ?? [], ...(windows ? spec.windows_permissions ?? [] : []),
      ...(mode === 'skill' ? review?.permissions : spec.stage_permissions) ?? []];
    if (spec.linux_sandbox === 'claude' && !host.claudeCommandsWork()) {
      // Leave Bash out openly, rather than let commands see the token.
      permissions = permissions.filter(p => !p.startsWith('Bash(')).map(p => p.replace(/,Bash\b/g, ''));
    }
    permissions = permissions.map(p => fill(p, values));
  }
  const options = [...(model ? spec.model ?? [] : []), ...(effort ? spec.effort ?? [] : [])].map(o => fill(o, values));
  // "{permissions}" and "{options}" stand for several arguments, or none.
  const args = (mode === 'review' ? review!.run! : spec.run).flatMap(item =>
    item === '{permissions}' ? permissions : item === '{options}' ? options : [fill(item, values)]);
  return { cmd: [...host.program(fill(spec.command, values)), ...args], env: environment(spec, values) };
}

/**
 * Files in the home directory that Claude Code's sandbox on Linux may create, empty, to keep commands from creating them.
 * One that is left behind changes the user's next login: an empty .bash_profile makes Bash skip .profile.
 */
const STARTUP_FILES = ['.bash_profile', '.bash_login', '.bash_logout', '.bashrc', '.profile', '.zshenv', '.zprofile', '.zshrc', '.zlogin', '.gitconfig'];
const absent = new Map<string, string[]>();

/** The startup files that were not there when the first agent was started. Later, one may be there because of an agent. */
function absentStartupFiles(): string[] {
  const home = os.homedir();
  if (!absent.has(home)) absent.set(home, STARTUP_FILES.map(name => path.join(home, name)).filter(file => !fs.existsSync(file)));
  return absent.get(home)!;
}

function deleteEmpty(files: string[]): void {
  for (const file of files) {
    try {
      const info = fs.lstatSync(file);
      if (info.isFile() && !info.size) fs.unlinkSync(file);
    } catch { /* it is not there */ }
  }
}

/** Run an agent in a new process, with its answer in `out`. `timeout` is in seconds. */
export async function call(name: string, mode: Mode, workdir: string, argument: string, out: string, timeout: number, stage = '',
  cwd = workdir): Promise<{ code: number; stderr: string }> {
  const { cmd, env } = command(name, mode, workdir, argument, out, stage);
  // What is not the answer goes to a log: the progress of an agent that writes its answer to a file, the error output
  // of others, and all that was printed before a timeout.
  const toFile = mode !== 'review' && load(name).answer === 'file', log = out + '.log';
  const placeholders = process.platform === 'linux' && load(name).linux_sandbox === 'claude' ? absentStartupFiles() : [];
  let result;
  try {
    result = await run(cmd, { timeout, env, cwd, log: toFile ? log : undefined });
  } catch (error) {
    if (error instanceof Timeout && !toFile) fs.writeFileSync(log, error.stdout + error.stderr);
    throw error;
  } finally {
    deleteEmpty(placeholders);
  }
  const empty = () => !isFile(out) || !fs.statSync(out).size;
  if (toFile) {
    if (empty()) fs.copyFileSync(log, out);
  } else {
    fs.writeFileSync(out, result.stdout);
    if (result.stderr) fs.writeFileSync(log, result.stderr);
  }
  if (result.code === 0 && empty()) return { code: 1, stderr: result.stderr || `${name} produced no output` };
  return { code: result.code, stderr: result.stderr };
}

/** What the report must say about an agent on this machine. */
export function notes(name: string): string[] {
  const spec = load(name), found: string[] = [];
  if (spec.linux_sandbox === 'claude' && !variable(name, 'ARGS') && !host.claudeCommandsWork()) {
    found.push('Claude reviewers cannot read Git history on this machine: bubblewrap and socat are missing or not allowed to run.');
  }
  if (spec.git === 'script' && windows) found.push(`${name} reviewers may be unable to read Git history on Windows.`);
  const { effort } = tuning(spec, 'review');
  if (effort && !spec.effort) found.push(`Effort '${effort}' was not used: ${name} has no option for it.`);
  if (spec.unchecked) found.push(`Agent ${name} comes from your own configuration; the pipeline does not enforce that it is read-only.`);
  return found;
}

export async function version(name: string): Promise<string> {
  try {
    const cmd = [...requireProgram(name), '--version'];
    return (await run(cmd, { timeout: 30 })).stdout.trim().split('\n')[0] || 'unknown';
  } catch {
    return 'unknown';
  }
}
