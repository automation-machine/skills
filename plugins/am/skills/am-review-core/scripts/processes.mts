// Run a command so that a timeout stops what it started, and delete trees Git has written.
//
// Killing only the process we started would let what an agent CLI has started keep running, and keep the output pipes
// open. On POSIX each command gets its own process group, except git and gh, which may ask in the terminal. Windows has no such group: taskkill follows the parent IDs,
// which finds the agent and the commands it waits for, but not one that Git Bash has let loose in the background.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isatty } from 'node:tty';
import { find } from './programs.mts';
import { decode } from './text.mts';

const windows = process.platform === 'win32';
/** How long to wait for the rest of the output after a command has ended, when something it started holds the pipe. */
const DRAIN = 5_000;

export type Result = { code: number; stdout: string; stderr: string };
export type Options = { timeout?: number; env?: NodeJS.ProcessEnv; cwd?: string; log?: string; input?: string; terminal?: boolean };

/** The review was interrupted; nothing more is started. */
export class Stopped extends Error {
  constructor() { super('the review is being stopped'); }
}

/** The time was up. What was printed until then may tell why. */
export class Timeout extends Error {
  readonly stdout: string;
  readonly stderr: string;
  constructor(seconds: number, stdout: string, stderr: string) {
    super(`timeout after ${seconds}s`);
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

const running = new Set<ChildProcess>();
const waiting = new Set<() => void>();
let stopping = false;

function kill(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (!windows) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } // it has no group of its own, or is gone
  } else if (child.exitCode === null && child.signalCode === null) { // else the ID may belong to another process
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    spawnSync(taskkill, ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    child.kill('SIGKILL'); // in case taskkill could not
  }
}

/**
 * Run a command without a shell. `timeout` is in seconds. With `log`, all output goes to that file as it is written.
 * `terminal` lets the command ask for a password on ours; stopping it then does not stop what it has started.
 * Throws Timeout, Stopped, or the system's error when the command cannot be started.
 */
export function run(cmd: string[], { timeout, env, cwd, log, input, terminal = false }: Options = {}): Promise<Result> {
  if (stopping) return Promise.reject(new Stopped());
  let program: string;
  try { program = find(cmd[0]!); } catch (error) { return Promise.reject(error); }
  const file = log === undefined ? 'pipe' : fs.openSync(log, 'w');
  return new Promise<Result>((resolve, reject) => {
    const child = spawn(program, cmd.slice(1), {
      env, cwd, stdio: [input === undefined ? 'ignore' : 'pipe', file, file], detached: !windows && !terminal, windowsHide: true });
    running.add(child);
    const out: Buffer[] = [], err: Buffer[] = [];
    let expired = false, timer: NodeJS.Timeout | undefined, drain: NodeJS.Timeout | undefined;
    child.stdout?.on('data', (bytes: Buffer) => out.push(bytes));
    child.stderr?.on('data', (bytes: Buffer) => err.push(bytes));
    child.stdin?.on('error', () => { /* it ended without reading its input */ });
    child.stdin?.end(input);
    if (timeout !== undefined) timer = setTimeout(() => { expired = true; kill(child); }, Math.min(timeout * 1000, 2 ** 31 - 1)); // more would count as none

    const finish = (error?: Error) => {
      clearTimeout(timer);
      clearTimeout(drain);
      running.delete(child);
      const stdout = decode(Buffer.concat(out)), stderr = decode(Buffer.concat(err));
      if (error) reject(error);
      else if (stopping) reject(new Stopped());
      else if (expired) reject(new Timeout(timeout!, stdout, stderr));
      else resolve({ code: child.exitCode ?? 1, stdout, stderr });
    };
    child.once('error', error => { if (child.pid === undefined) finish(error); });
    child.once('exit', () => {
      clearTimeout(timer);
      drain = setTimeout(() => { // something it left behind still has the pipes
        kill(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, expired || stopping ? 500 : DRAIN);
    });
    child.once('close', () => finish());
  }).finally(() => { if (typeof file === 'number') fs.closeSync(file); });
}

/** Stop everything that `run` has started, and refuse to start more. */
export function stopAll(): void {
  stopping = true;
  for (const child of running) kill(child);
  for (const wake of waiting) wake();
}

/** Wait; gives false as soon as the review is being stopped, so that waiting never delays an interrupt. */
export async function pause(seconds: number): Promise<boolean> {
  if (!stopping) {
    await new Promise<void>(resolve => {
      const wake = () => { clearTimeout(timer); waiting.delete(wake); resolve(); };
      const timer = setTimeout(wake, seconds * 1000);
      waiting.add(wake);
    });
  }
  return !stopping;
}

/** Ctrl-C, SIGTERM and a closed terminal stop the agents too; in their own process groups they get no signal. */
export function stopOnSignals(): void {
  const terminal = [1, 2].some(fd => isatty(fd)); // asked now: a closed terminal is no longer one
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.on(signal, () => {
      // nohup tells a program to ignore SIGHUP, but Node undoes that when it starts. A review that does not write to
      // a terminal was started in the background, and must outlive it.
      if (signal === 'SIGHUP' && !terminal) return;
      if (stopping) process.exit(code); // the second time, do not wait for the clean-up
      process.exitCode = code;
      stopAll();
    });
  }
}

/** Delete a directory, including Git's read-only object files. Gives whether it is gone; what cannot be deleted stays. */
export function removeTree(top: string): boolean {
  const remove = (file: string): void => {
    try {
      const info = fs.lstatSync(file);
      if (info.isDirectory()) {
        for (const name of fs.readdirSync(file)) remove(path.join(file, name));
        fs.rmdirSync(file);
      } else {
        // Windows refuses to delete a read-only file. Never change what a link points at.
        if (windows && !info.isSymbolicLink()) fs.chmodSync(file, 0o666);
        fs.unlinkSync(file);
      }
    } catch { /* keep deleting the rest; the result says whether anything is left */ }
  };
  const left = () => { try { fs.lstatSync(top); return true; } catch { return false; } };
  for (let attempt = 0; attempt < (windows ? 4 : 1) && left(); attempt++) {
    // A process that is just ending can still hold a file.
    if (attempt) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    remove(top);
  }
  return !left();
}
