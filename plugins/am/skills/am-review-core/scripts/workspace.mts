// One review's work directory and what is known about the change, and the git commands around it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Context } from './discovery.mts';
import { Stopped, Timeout, removeTree, run, type Options, type Result } from './processes.mts';
import { find } from './programs.mts';

/** A problem the user can solve. Its text is shown without a stack trace. */
export class Exit extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}
/** A command that failed. */
export class Failure extends Error {}

/** The message of an error that an outside program or the system can cause. A mistake in our own code goes on up. */
export function outside(error: unknown): string {
  if (error instanceof Failure || error instanceof Timeout) return error.message;
  if (!(error instanceof Stopped) && error instanceof Error && 'syscall' in error) return error.message;
  throw error;
}

export const log = (message: string): void => console.error(`[pr-review] ${message}`);
export const clock = (): string => new Date().toTimeString().slice(0, 8);

/** Drop credentials embedded in URLs (https://user:token@host/...) from text that is recorded or shown. */
export const redact = (text: string): string => text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1');

export const expandUser = (file: string): string => file.replace(/^~(?=$|[/\\])/, () => os.homedir());

// ------------------------------------------------------------------ commands

/** Run git or gh in the user's terminal, where it may ask for a password. */
export const attempt = (cmd: string[], cwd: string, options: Options = {}): Promise<Result> => run(cmd, { cwd, terminal: true, ...options });

export async function output(cmd: string[], cwd: string, options: Options = {}): Promise<string> {
  const { code, stdout, stderr } = await attempt(cmd, cwd, options);
  if (code !== 0) throw new Failure(`Command failed (${code}): ${cmd.join(' ')}\n${stderr.trim()}`);
  return stdout;
}

export const git = (repo: string, ...args: string[]): Promise<string> => output(['git', ...args], repo);
export const refExists = async (repo: string, ref: string): Promise<boolean> =>
  (await attempt(['git', 'rev-parse', '--verify', '--quiet', ref + '^{commit}'], repo)).code === 0;

/** Git's output as bytes, for patches: they can hold text in any encoding. */
export function gitBytes(repo: string, args: string[], input?: Buffer | string): Buffer {
  const { status, stdout, stderr, error } = spawnSync(find('git'), args, { cwd: repo, input, maxBuffer: Infinity, windowsHide: true });
  if (error) throw error;
  if (status !== 0) throw new Failure(`Command failed (${status}): git ${args.join(' ')}\n${stderr.toString().trim()}`);
  return stdout;
}

// ------------------------------------------------------------------ workspace

export type Json = Record<string, any>;
export type Part = { files: string[]; checks: string[] };
export type Source = { name: string; path: string; ref: string; sha: string; snapshot: string; documents: string[];
  priority: { path: string; reasons: string[] }[]; missing_links: unknown[]; auto?: true; visibility?: string };

export class Workspace {
  repo = '';
  dir = '';
  pr: Json | null = null;
  baseRef = '';
  baseSha = '';
  headSha = '';
  mergeBase = '';
  baseTree: string | null = null;
  headTree: string | null = null;
  label = '';
  snapshot = false;
  codeMode = '';
  /** IDs of the checks that this review leaves out. */
  skippedChecks: string[] = [];
  /** The code reviewer cannot say which files it read. */
  filesUnstated = false;
  versions: Record<string, string> = {};
  warnings: string[] = [];
  copies: string[] = [];
  context: Partial<Context> = {};
  /** Every file each reviewer must account for. */
  changedFiles: string[] = [];
  /** Changed, but left out of the review. */
  generatedFiles: string[] = [];
  /** How the code review is divided; one part unless the change is large. */
  parts: Part[] = [];
  /** Reported only when the divided code review runs. */
  partNote = '';
  partGap = '';
  contextSources: Source[] = [];
  /** Referenced repositories that could not be read: limitations. */
  contextGaps: string[] = [];
  /** Their raw errors, which may contain local paths: final.json only. */
  contextErrors: { repository: string; step: string; error: string }[] = [];
  incomplete: string[] = [];
  freshness = 'local snapshot';
  elapsedSeconds = 0;
  skillVersion = '';

  get title(): string {
    if (this.pr) return `PR #${this.pr.number}: ${this.pr.title}`;
    return `Local changes on ${this.label}` + (this.snapshot ? ' (including uncommitted)' : '');
  }

  get name(): string { return path.basename(this.repo); }

  /**
   * Remove the snapshot checkouts and give any that could not be deleted; meta/, prompts, stage outputs and the report
   * stay. Nothing was registered in the source repository (no worktrees or branches), so deleting the copies is all
   * there is to clean up.
   */
  cleanup(): string[] {
    this.copies = this.copies.filter(copy => !removeTree(copy));
    return this.copies;
  }
}

// ------------------------------------------------------------------ snapshots

export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
// A link in the reviewed change could point at any file on this machine, and reading the link would read that file.
// Git then checks a link out as a small text file that holds its target.
export const NO_SYMLINKS = ['--config', 'core.symlinks=false'];

/** Our own copy of a repository without files, sharing its objects read-only. The source checkout stays untouched. */
export async function shareObjects(source: string, target: string): Promise<void> {
  await output(['git', ...NO_HOOKS, 'clone', ...NO_SYMLINKS, '--quiet', '--shared', '--no-checkout', '--', source, target], path.dirname(target));
}

export const checkout = (repo: string, sha: string): Promise<string> => git(repo, ...NO_HOOKS, 'checkout', '--quiet', '--detach', sha);

export async function copyRevision(source: string, target: string, sha: string): Promise<void> {
  await shareObjects(source, target);
  await checkout(target, sha);
}

/** Where a context source goes. */
export function sourceDirectory(ws: Workspace, name: string): string {
  const target = path.join(ws.dir, 'sources', name);
  if (fs.existsSync(target)) throw new Exit(`Duplicate context source: ${name}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  ws.copies.push(target); // before anything is written, so that a failed snapshot is deleted too
  return target;
}
