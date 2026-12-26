// The catalog of checks: what each reviewer looks for, one row with a stable ID each, in checks/<review>.md.
import path from 'node:path';
import { SKILL_DIR } from './agents.mts';
import { read } from './text.mts';
import { Exit } from './workspace.mts';

export type Review = 'intent' | 'code';
export type Check = { id: string; name: string; lens: string; text: string; review: Review };
export const REVIEWS: Review[] = ['intent', 'code'];

/** The checks of one review, in the order of its file. */
export function checksOf(review: Review): Check[] {
  const rows = read(path.join(SKILL_DIR, 'checks', `${review}.md`)).split('\n').filter(line => /^\| `[A-Z]\d{3}` \|/.test(line));
  return rows.map(row => {
    const [id, name, lens, ...text] = row.slice(1, row.lastIndexOf('|')).split(' | ').map(cell => cell.trim());
    return { id: id!.replaceAll('`', ''), name: name!, lens: lens!, text: text.join(' | '), review };
  });
}

export const catalog = (): Check[] => REVIEWS.flatMap(checksOf);

/** The artifact checks, which the kinds of changed files activate. A finding may name one of these instead. */
export const artifactChecks = (): string[] => [...read(path.join(SKILL_DIR, 'reference', 'artifact-checks.md')).matchAll(/^\| `([a-z-]+)` \|/gm)]
  .map(match => match[1]!);

/** The IDs to leave out, from --skip-check and PR_REVIEW_SKIP_CHECKS. An unknown one is an error: a typo must not skip nothing silently. */
export function skipped(given: string[]): string[] {
  const ids = [...new Set(given.flatMap(value => value.split(',')).map(id => id.trim().toUpperCase()).filter(Boolean))].sort();
  const known = new Set(catalog().map(check => check.id)), unknown = ids.filter(id => !known.has(id));
  if (unknown.length) throw new Exit(`Unknown check ${unknown.join(', ')}. The checks are in checks/intent.md and checks/code.md.`, 2);
  return ids;
}

/** A review's checks as its prompt lists them: grouped by lens, each with its ID. */
export function renderChecks(review: Review, skip: string[] = []): string {
  const active = checksOf(review).filter(check => !skip.includes(check.id));
  const lenses = Map.groupBy(active, check => check.lens);
  return [...lenses].map(([lens, checks]) => `**${lens[0]!.toUpperCase()}${lens.slice(1)}.**\n\n` +
    checks.map(check => `- \`${check.id}\` ${check.name}: ${check.text}`).join('\n')).join('\n\n');
}

/** The name of a check for a report, or '' when the ID is not one. */
export function checkLabel(id: unknown): string {
  if (typeof id !== 'string') return '';
  const check = catalog().find(c => c.id === id.toUpperCase());
  return check ? `${check.id} ${check.name}` : artifactChecks().includes(id) ? id : '';
}
