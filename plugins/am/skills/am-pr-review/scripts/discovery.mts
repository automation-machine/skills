// Repository context discovery. No context maps or third-party dependencies.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { find } from './programs.mts';
import { WORD, compare, inside, isDirectory, isFile, json, length, lines, posix, read, sorted, strip, write } from './text.mts';

const TEXT = new Set(['.md', '.mdx', '.rst', '.adoc', '.txt']);
const ENTRY = new Set(['agents.md', 'claude.md', 'readme.md', 'readme.rst', 'contributing.md', 'review.md', 'architecture.md',
  'reviewing.md']);
// Repository review checklists always govern the review. Discovery reads them from the target
// branch (base/), so a pull request cannot change the rules it is reviewed against.
const REVIEW_CHECKLISTS = ['.agents/instructions/global/61-review.md', '.agents/instructions/global/62-review-artifacts.md',
  '.agents/instructions/local/61-review.md'];
const LARGE = 1_000_000;
const NAME = `[${WORD}.-]+`;
const LINK = /\[[^\]]*\]\(<?([^\s)>]+)>?(?:\s+[^)]*)?\)/g;
const SPEC = new RegExp(`(?:${NAME}/)*openspec/changes/(?!archive/)(${NAME})`, 'gu');

export type Artifact = { path: string; kinds: string[]; historical: boolean; exists_in_head: boolean };
export type Discovery = {
  documents: string[]; priority: { path: string; reasons: string[] }[]; canonical_specs: string[];
  active_change_documents: string[]; missing_links: { from: string; target: string; reason: string }[];
  external_links: { from: string; url: string }[]; excluded_history: string[]; unread_documents: string[]; limitations: string[] };
export type Context = Discovery & { artifacts: Artifact[]; head_documents: string[]; checks: string[] };
export type OpenspecConfig = { config: string; store: string | null; planning_dirs: boolean; store_applies: boolean; references: string[] };

const parts = (file: string): string[] => file.split('/');
const git = (root: string, ...args: string[]): string =>
  execFileSync(find('git'), args, { cwd: root, encoding: 'utf8', maxBuffer: Infinity });

// ------------------------------------------------------------------ files in a snapshot

export const inventory = (root: string): string[] => git(root, 'ls-tree', '-rz', '--name-only', 'HEAD').split('\0').slice(0, -1);

/** The text of a file in the snapshot, or '' when it is large, missing, or a link that leads out of the snapshot. */
export function textFile(root: string, file: string): string {
  const full = path.join(root, file);
  // Documents are data. Never follow symlinks outside the review snapshot.
  if (!isFile(full) || !inside(fs.realpathSync.native(root), fs.realpathSync.native(full))) return '';
  return fs.statSync(full).size > LARGE ? '' : read(full);
}

/**
 * Documents that are symbolic links, with the path in the repository that each names ('' if outside it).
 *
 * Snapshots hold a link as a text file with the target's path, so only git knows that it is a link.
 */
export function linkedDocuments(root: string, docs: string[]): Map<string, string> {
  const links = new Set(git(root, 'ls-tree', '-rz', 'HEAD').split('\0').filter(entry => entry.startsWith('120000 '))
    .map(entry => entry.slice(entry.indexOf('\t') + 1)));
  const result = new Map<string, string>();
  for (const f of docs.filter(f => links.has(f))) {
    const full = path.join(root, f);
    const target = posix(fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.readlinkSync(full) : textFile(root, f));
    const file = path.posix.join(path.posix.dirname(f), target).replace(/(.)\/$/, '$1');
    result.set(f, target.startsWith('/') || file.startsWith('../') || file === '..' || file.includes(':') ? '' : file);
  }
  return result;
}

// ------------------------------------------------------------------ OpenSpec

/** Store ids from a `references:` list: `- id`, `- id: name`, or a flow list `[a, b]`. */
export function openspecReferences(text: string): string[] {
  const ids = new Set<string>();
  let block = false;
  for (const line of lines(text)) {
    const top = /^references:[ \t]*(.*)$/.exec(line);
    if (top) {
      const rest = top[1]!.split('#', 1)[0]!.trim();
      if (rest.startsWith('[')) return strip(rest, '[]').split(',').map(s => strip(s, ' \'"')).filter(Boolean);
      block = true;
    } else if (block) {
      if (line.trim() && !/^\s/.test(line)) break;
      const item = new RegExp(`^\\s*-\\s*['"]?(${NAME})['"]?\\s*(?:#.*)?$`, 'u').exec(line) ??
        new RegExp(`^\\s*(?:-\\s*)?id:\\s*['"]?(${NAME})`, 'u').exec(line);
      if (item) ids.add(item[1]!);
    }
  }
  return [...ids];
}

/**
 * Store routing per openspec/ directory, following OpenSpec's own root resolution.
 *
 * OpenSpec (src/core/project-config.ts, classifyOpenSpecDir) uses a project's own root when
 * openspec/specs/ or openspec/changes/ is a directory, even an empty or archive-only one, and
 * then ignores the `store:` pointer. In a git snapshot a directory exists exactly when it
 * holds a tracked file. A directory that is itself a store checkout does not count.
 * `references:` lists stores consulted as read-only upstream context; they never change the root.
 * config.yml is read only when config.yaml is absent.
 */
export function openspecConfigs(root: string, files: string[]): OpenspecConfig[] {
  const known = new Set(files);
  const configs = files.filter(f => /(?:^|\/)openspec\/config\.ya?ml$/.test(f));
  const links = configs.length ? linkedDocuments(root, configs) : new Map<string, string>();
  const result: OpenspecConfig[] = [];
  for (const f of configs) {
    const folder = path.posix.dirname(f);
    if (f.endsWith('.yml') && known.has(`${folder}/config.yaml`)) continue;
    const planning = ['specs', 'changes'].some(d => !known.has(`${folder}/${d}/.openspec-store/store.yaml`) &&
      files.some(x => x.startsWith(`${folder}/${d}/`)));
    const target = links.get(f) ?? f, text = known.has(target) ? textFile(root, target) : '';
    // Not the m flag: it would also match after U+2028.
    const store = new RegExp(`(?<![^\\n])store:[ \\t]*['"]?(${NAME})`, 'u').exec(text)?.[1] ?? null;
    result.push({ config: f, store, planning_dirs: planning, store_applies: store !== null && !planning, references: openspecReferences(text) });
  }
  return result;
}

// ------------------------------------------------------------------ what a path is

export function historical(file: string): boolean {
  const p = parts(file.toLowerCase()), pos = p.indexOf('openspec');
  // A capability named archive is still current; only the change archive is historical.
  if (pos >= 0) return p[pos + 1] === 'changes' && p[pos + 2] === 'archive';
  return p.some((part, i) => ['archive', 'archives', 'archived', 'historical'].includes(part) &&
    (i === 0 || ['docs', 'doc', 'documentation', 'adr', 'decisions', 'notes'].includes(p[i - 1]!)));
}

export function document(file: string): boolean {
  const lower = file.toLowerCase(), suffix = path.posix.extname(lower);
  return TEXT.has(suffix) || ['.yaml', '.yml'].includes(suffix) && parts(lower).some(p => ['openspec', 'instructions'].includes(p));
}

const INFRASTRUCTURE = ['helm', 'charts', 'k8s', 'kubernetes', 'terraform', 'terragrunt', 'deploy', 'deployments', 'workflows'];
const CODE = ['.java', '.kt', '.kts', '.py', '.go', '.rs', '.ts', '.tsx', '.js', '.jsx', '.sql', '.proto'];

/** The kinds of artifact that a path is; they select the checks. */
export function classify(file: string): string[] {
  const lower = file.toLowerCase(), name = path.posix.basename(lower), suffix = path.posix.extname(lower), p = parts(lower);
  const under = (...names: string[]) => p.some(part => names.includes(part));
  const kinds = new Set<string>();
  if (TEXT.has(suffix)) kinds.add('documentation');
  if (under('openspec')) {
    if (under('specs')) kinds.add('specification');
    if (under('changes')) kinds.add('proposal');
  }
  if (['.tf', '.tfvars', '.hcl'].includes(suffix) || under(...INFRASTRUCTURE) || /^(?:dockerfile|docker-compose|compose\.)/.test(name) ||
    name === 'deployments.yaml') kinds.add('infrastructure');
  if (!TEXT.has(suffix) && (p.some(part => !['openspec', 'specs'].includes(part) && /(?:^|[-_])(?:tests?|specs?)(?:[-_]|$)/.test(part)) ||
    /(?:test|tests|spec)\.[^.]+$/.test(name) || suffix === '.feature')) kinds.add('tests');
  if (['agents.md', 'claude.md', 'review.md', 'codeowners'].includes(name) || under('instructions', 'skills')) kinds.add('governance');
  if (!kinds.size || CODE.includes(suffix)) kinds.add('implementation');
  return sorted(kinds);
}

// ------------------------------------------------------------------ search terms

// Search terms are identifiers, not prose: a changed file's name, and from the description,
// commits and diff lines only `quoted` words, snake_case, dotted.keys, camelCase, PascalCase and
// names written as calls or definitions (`widget(`). Plain words such as "with" or "from" would
// select nearly every document.
const IDENTIFIER = new RegExp('`([^`\\s\\x1c-\\x1f\\x85]{4,})`' +
  `|(?<![${WORD}])([A-Za-z][A-Za-z0-9]*(?:[_.][A-Za-z0-9]+)+` +
  '|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*' +
  `|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)(?![${WORD}])` +
  `|(?<![${WORD}])([A-Za-z_][A-Za-z0-9_]{4,})\\(`, 'gu');
const COMMON_CALLS = new Set(['print', 'append', 'format', 'range', 'assert', 'equals', 'value', 'values', 'items', 'build',
  'close', 'apply', 'write', 'split', 'strip', 'lower', 'upper', 'super', 'string', 'length', 'isinstance',
  'sorted', 'filter', 'update', 'remove', 'insert', 'start', 'should', 'expect', 'describe', 'equal']);
const GENERIC_TERMS = new Set(['readme', 'index', 'main', 'test', 'tests', 'spec', 'specs', 'tasks', 'proposal', 'design',
  'build', 'config', 'changes', 'openspec', 'github', 'agents', 'claude', 'package', 'init',
  'settings', 'values', 'chart', 'application', 'java', 'src']);
const MAX_TERMS = 300;
const MAX_TERM_MATCHES = 40;

const stem = (file: string): string => path.posix.basename(file, path.posix.extname(file));

export function searchTerms(changed: string[], claims: string): string[] {
  const found = changed.map(stem);
  for (const [, quoted, name, call] of claims.matchAll(IDENTIFIER)) {
    if (call === undefined) found.push((quoted ?? name)!);
    else if (!COMMON_CALLS.has(call.toLowerCase())) found.push(call);
  }
  const terms = new Set(found.map(t => strip(t, '.').toLowerCase()));
  // Longer identifiers are more specific; keep a bounded set.
  return [...terms].filter(t => length(t) >= 4 && !GENERIC_TERMS.has(t.replace(/\.[^.]*$/s, '')))
    .sort((a, b) => length(b) - length(a) || compare(a, b)).slice(0, MAX_TERMS);
}

// ------------------------------------------------------------------ discovery

/** Decode %xx. Unlike decodeURIComponent, this accepts what is not valid. */
const unquote = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, bytes => Buffer.from(bytes.replaceAll('%', ''), 'hex').toString('utf8'));

/** Inventory everything; rank a bounded reading list without discarding the rest. */
export function discover(root: string, files: string[], changed: string[], claims = ''): Discovery {
  const docs = files.filter(f => document(f) && !historical(f));
  const known = new Set(files), links = linkedDocuments(root, docs);
  const contents = new Map(docs.map(f => [f, links.has(f) ? '' : textFile(root, f)]));
  const reasons = new Map<string, Set<string>>();
  const missing: Discovery['missing_links'] = [], external: Discovery['external_links'] = [];
  const select = (file: string, why: string): void => {
    if (contents.has(file)) reasons.set(file, (reasons.get(file) ?? new Set()).add(why));
  };

  for (const f of REVIEW_CHECKLISTS) select(f, 'repository review checklist entry point; apply every check');
  for (const f of docs) {
    const folder = path.posix.dirname(f);
    if (ENTRY.has(path.posix.basename(f).toLowerCase()) && (folder === '.' || changed.some(c => c.startsWith(folder + '/')))) {
      select(f, 'repository or affected-module entry point');
    }
    if (changed.includes(f)) select(f, 'changed document; compare its base and proposed versions');
  }

  // Discover links from trusted entry points, then from the documents they name.
  const visited = new Set<string>();
  for (let next = sorted(reasons.keys()); next.length; next = sorted([...reasons.keys()].filter(f => !visited.has(f)))) {
    for (const f of next) {
      visited.add(f);
      if (links.has(f)) { // what governs is the document it names
        for (const why of [...reasons.get(f)!]) select(links.get(f)!, `${why} (through the link ${f})`);
      }
      for (const [, written] of contents.get(f)!.matchAll(LINK)) {
        const target = unquote(written!.split('#', 1)[0]!);
        if (!target) continue;
        const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(target)?.[1]!.toLowerCase();
        if (scheme) {
          if (scheme === 'http' || scheme === 'https') external.push({ from: f, url: target });
          continue;
        }
        const full = target.startsWith('/') ? path.resolve(root, './' + target) : path.resolve(root, path.posix.dirname(f), target);
        if (!inside(root, full)) {
          missing.push({ from: f, target, reason: 'outside snapshot' });
          continue;
        }
        const file = posix(path.relative(root, full)) || '.';
        if (historical(file)) continue;
        if (isDirectory(full)) {
          for (const name of ['README.md', 'README.rst', 'AGENTS.md']) select(path.posix.join(file, name), 'linked catalog from ' + f);
        } else if (known.has(file)) {
          select(file, 'linked from ' + f);
        } else {
          missing.push({ from: f, target, reason: 'not in target revision' });
        }
      }
    }
  }

  // Rank unlinked material by changed names and identifiers, including stale docs. Each document
  // is lowercased once; the documents matching the most terms are listed, up to a cap.
  const terms = searchTerms(changed, claims), hits = new Map<string, number>();
  for (const [f, body] of contents) {
    const text = (f + '\n' + body).toLowerCase(), count = terms.filter(term => text.includes(term)).length;
    if (count) hits.set(f, count);
  }
  const ranked = [...hits.keys()].sort((a, b) => hits.get(b)! - hits.get(a)! || compare(a, b));
  for (const f of ranked.slice(0, MAX_TERM_MATCHES)) select(f, 'matches affected path, identifier, or stated change');
  const unlisted = ranked.length - MAX_TERM_MATCHES;
  const specs = docs.filter(f => f.includes('openspec/specs/')), active = docs.filter(f => f.includes('openspec/changes/'));
  const linkedChanges = [...(claims + '\n' + changed.join('\n')).matchAll(SPEC)].map(match => match[1]);
  for (const f of active) {
    if (linkedChanges.some(id => `/${f}`.includes(`/changes/${id}/`))) select(f, 'linked active OpenSpec change');
  }
  const has = (f: string, text: string) => [...reasons.get(f)!].some(why => why.includes(text));
  const rank = (f: string) => [has(f, 'entry point'), has(f, 'linked active'), f.includes('openspec/specs/')].map(first => first ? 0 : 1);
  const ranks = new Map([...reasons.keys()].map(f => [f, rank(f)]));
  const priority = [...reasons.keys()].sort((a, b) => {
    const [x, y] = [ranks.get(a)!, ranks.get(b)!];
    return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]! || compare(a, b);
  });
  const unread = docs.filter(f => {
    const full = path.join(root, f);
    return links.has(f) && !contents.has(links.get(f)!) || isFile(full) && fs.statSync(full).size > LARGE;
  });
  return {
    documents: docs, priority: priority.map(f => ({ path: f, reasons: sorted(reasons.get(f)!) })),
    canonical_specs: specs, active_change_documents: active, missing_links: missing, external_links: external,
    excluded_history: files.filter(f => document(f) && historical(f)), unread_documents: unread,
    limitations: [
      ...(specs.length ? [] : ['No canonical OpenSpec specs found; use available intent without inventing requirements.']),
      ...(unlisted > 0 ? [`${unlisted} more document(s) match changed identifiers but were left off the reading list; ` +
        'search the inventory if needed.'] : []),
      ...unread.map(f => `Not read automatically (symlink or oversized): ${f}`)] };
}

/** Find the context of a change, and write it to meta/. */
export function prepareContext(base: string, head: string, changed: string[], claims: string, meta: string): Context {
  const baseFiles = inventory(base), headFiles = inventory(head);
  // Deleted and renamed source paths must also participate in discovery.
  const found = discover(base, baseFiles, changed, claims);
  const artifacts = changed.map(f => ({ path: f, kinds: classify(f), historical: historical(f), exists_in_head: fs.existsSync(path.join(head, f)) }));
  const info: Context = { ...found, artifacts,
    head_documents: headFiles.filter(f => document(f) && !historical(f) && changed.includes(f)),
    checks: sorted(new Set(artifacts.filter(a => !a.historical).flatMap(a => a.kinds))) };
  write(path.join(meta, 'discovery.json'), json(info) + '\n');
  write(path.join(meta, 'artifacts.json'), json(artifacts) + '\n');
  write(path.join(meta, 'files-index.txt'), baseFiles.join('\n') + '\n');
  write(path.join(meta, 'docs-index.txt'), info.documents.join('\n') + '\n');
  write(path.join(meta, 'context-start.md'),
    '# Context discovery\n\nRead the entry points, then select relevant documents progressively. ' +
    'This is a reading order, not an obligation to load every document, except that every ' +
    'repository review checklist listed below must be read and applied. ' +
    'Search docs-index.txt and files-index.txt for more context.\n\n' +
    info.priority.map(item => `- \`${item.path}\`: ${item.reasons.join('; ')}`).join('\n') +
    '\n\n## Limitations\n\n' + info.limitations.map(s => '- ' + s).join('\n') +
    '\n\nMissing and external links are listed in discovery.json. ' +
    'Determine which govern this change. Referenced repositories found locally or cloned are in sources/ ' +
    '(see meta/sources.json); record governing sources that remain unavailable in missing_context.\n');
  return info;
}
