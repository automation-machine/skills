// Resolve provider model families from an explicit available-model catalog.
//
// Claude aliases track its native catalog. For other hosts a catalog is required
// for a floating family; exact IDs remain usable without catalog discovery.
import os from 'node:os';
import path from 'node:path';
import { compare, isFile, read } from './text.mts';

/** What Codex has written down about the models it may use. */
function codexCatalog(): string[] {
  const cache = path.join(os.homedir(), '.codex', 'models_cache.json');
  if (!isFile(cache)) return [];
  try {
    const { models } = JSON.parse(read(cache));
    return models.map((model: { slug?: unknown } | null) => model?.slug).filter((slug: unknown) => typeof slug === 'string');
  } catch {
    return [];
  }
}

export function resolveModel(cli: string, model: string, catalog?: string[]): string {
  if (!['sonnet', 'opus', 'sol'].includes(model) || cli === 'claude') return model;
  // Version components are 1-2 digits; an 8-digit date snapshot suffix only breaks ties,
  // so claude-sonnet-4-5 outranks claude-sonnet-4-20250514.
  const pattern = model === 'sol' ? /^gpt-(\d{1,2}(?:\.\d{1,2})*)-sol$/
    : new RegExp(String.raw`^claude-${model}-(\d{1,2}(?:[.\-]\d{1,2})*)(?:-(\d{8}))?$`);
  const newest = (catalog ?? (cli === 'codex' ? codexCatalog() : [])).flatMap(name => {
    const match = pattern.exec(name);
    return match ? [{ name, version: match[1]!.split(/[.-]/).map(Number), date: Number(match[2] ?? 0) }] : [];
  }).sort((a, b) => {
    const at = a.version.findIndex((part, i) => part !== b.version[i]);
    const order = at < 0 ? a.version.length - b.version.length : a.version[at]! - (b.version[at] ?? -1);
    return order || a.date - b.date || compare(a.name, b.name);
  }).at(-1);
  if (!newest) throw new Error(`${cli}: cannot resolve latest ${model}; supply a model catalog or an exact model`);
  return newest.name;
}
