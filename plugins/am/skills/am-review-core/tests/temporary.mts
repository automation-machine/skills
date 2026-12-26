// A temporary directory per test, without the user's own agents and settings.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { removeTree } from '../scripts/processes.mts';
import { json, write } from '../scripts/text.mts';

export function temporary(t: TestContext): string {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review test-')));
  environment(t, Object.fromEntries(Object.keys(process.env).filter(k => k.startsWith('PR_REVIEW_')).map(k => [k, undefined])));
  environment(t, { PR_REVIEW_AGENTS_DIR: path.join(folder, 'agents') });
  t.after(() => assert.ok(removeTree(folder), `${folder} could not be deleted`));
  return folder;
}

const saved = new WeakMap<TestContext, Map<object, Set<string>>>();

/** Set a property until the test ends; undefined removes it. It gets back what it was before the test, however often it is set. */
export function replace<T extends object, K extends keyof T & string>(t: TestContext, object: T, key: K, value: T[K] | undefined): void {
  const objects = saved.get(t) ?? new Map<object, Set<string>>(), keys = objects.get(object) ?? new Set<string>();
  saved.set(t, objects.set(object, keys));
  const set = (v: T[K] | undefined) => { if (v === undefined) delete object[key]; else object[key] = v; };
  if (!keys.has(key)) {
    const before = object[key];
    t.after(() => set(before));
    keys.add(key);
  }
  set(value);
}

/** Set environment variables until the test ends; undefined removes one. */
export function environment(t: TestContext, values: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(values)) replace(t, process.env, key, value);
}

export const configure = (folder: string, name: string, fields: unknown): string =>
  write(path.join(folder, 'agents', `${name}.json`), typeof fields === 'string' ? fields : json(fields));

/** An agent that runs JavaScript, with the prompt file and the answer file as its arguments. */
export function fakeAgent(folder: string, code: string, fields: object = {}, name = 'fake'): string {
  const script = write(path.join(folder, `${name}.mjs`), `const [prompt, answer] = process.argv.slice(2);\n${code}`);
  configure(folder, name, { command: process.execPath, run: [script, '{prompt_file}', '{answer_file}'], ...fields });
  return name;
}

export const until = async (done: () => boolean, seconds = 15): Promise<boolean> => {
  for (const end = Date.now() + seconds * 1000; !done() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 50));
  return done();
};
