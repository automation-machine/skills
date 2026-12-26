// Finding programs. git_ro.mts uses this too and is copied with it, so this file imports nothing of ours.
import fs from 'node:fs';
import path from 'node:path';

const windows = process.platform === 'win32';

/** Absolute, also on Windows: there, a path such as \tools still depends on the current drive. */
export const isAbsolute = (file: string): boolean => windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(file) : file.startsWith('/');

function runnable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!windows) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (error) {
    // Programs from the Microsoft Store are links that can be started, but not read.
    return windows && (error as NodeJS.ErrnoException).code !== 'ENOENT' && fs.existsSync(path.dirname(file)) &&
      fs.readdirSync(path.dirname(file)).some(name => name.toLowerCase() === path.basename(file).toLowerCase());
  }
}

/** A program on PATH. Never one in the current directory, which may hold reviewed files (Windows looks there first). */
export function onPath(command: string, batch = true): string | null {
  let endings = [''];
  if (windows) {
    const known = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean);
    if (!known.includes(path.extname(command).toLowerCase())) endings = known.filter(ending => batch || !['.cmd', '.bat'].includes(ending));
  }
  const folders = isAbsolute(command) ? [''] : (process.env.PATH ?? '').split(path.delimiter).filter(isAbsolute);
  for (const folder of folders) {
    for (const ending of endings) {
      const file = folder ? path.join(folder, command + ending) : command + ending;
      if (runnable(file)) return file;
    }
  }
  return null;
}

/**
 * The full path of a program to start. Always start one by this: given a bare name, Windows takes a git.exe in the
 * directory it is started in, which may hold reviewed files. A batch file cannot be started without a shell.
 */
export function find(command: string): string {
  const file = onPath(command, false);
  if (!file) throw Object.assign(new Error(`${command} was not found on PATH`), { code: 'ENOENT', syscall: 'spawn' });
  return file;
}
