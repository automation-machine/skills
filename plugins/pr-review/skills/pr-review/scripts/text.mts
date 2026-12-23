// Text handled the same way on every system, and for every language that people write in.
import fs from 'node:fs';
import path from 'node:path';

/** Letters, digits and _ of any script; `\w` and `\b` in JavaScript know only ASCII. Use with the u flag, inside []. */
export const WORD = String.raw`\p{L}\p{N}_`;

/** Compare by code point. JavaScript's own < compares UTF-16 units, which puts emoji before some letters. */
export function compare(a: string, b: string): number {
  for (let i = 0; ;) {
    const x = a.codePointAt(i), y = b.codePointAt(i);
    if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? -1 : 1;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
  }
}

export const sorted = (items: Iterable<string>): string[] => [...items].sort(compare);

/** The number of characters; .length counts an emoji as two. */
export function length(text: string): number {
  let pairs = 0;
  for (let i = 0; i < text.length - 1; i++) {
    if ((text.charCodeAt(i) & 0xfc00) === 0xd800 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { pairs++; i++; }
  }
  return text.length - pairs;
}

/** Lines without their ends, however they end. */
export function lines(text: string): string[] {
  const found = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (found.at(-1) === '') found.pop();
  return found;
}

/** Remove these characters from both ends. */
export function strip(text: string, characters: string): string {
  let start = 0, end = text.length;
  while (start < end && characters.includes(text[start]!)) start++;
  while (end > start && characters.includes(text[end - 1]!)) end--;
  return text.slice(start, end);
}

/** Bytes as text, with \n between lines. Invalid UTF-8 becomes U+FFFD. */
export const decode = (bytes: Buffer): string => bytes.toString('utf8').replace(/\r\n?/g, '\n');

export const read = (file: string): string => decode(fs.readFileSync(file));

export function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

export const json = (value: unknown): string => JSON.stringify(value, null, 2);

export const posix = (file: string): string => process.platform === 'win32' ? file.replaceAll('\\', '/') : file;

export function isFile(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

export function isDirectory(file: string): boolean {
  try { return fs.statSync(file).isDirectory(); } catch { return false; }
}

/** Whether a path is this directory or lies in it. Compares names only; resolve links first. */
export function inside(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
