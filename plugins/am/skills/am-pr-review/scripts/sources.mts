// Other repositories that govern the change: the ones the user gives, and the ones the change and its documents name.
import fs from 'node:fs';
import path from 'node:path';
import { discover, inventory, openspecConfigs } from './discovery.mts';
import { removeTree, run } from './processes.mts';
import { isAbsolute } from './programs.mts';
import { compare, isDirectory, json, sorted, strip, write } from './text.mts';
import { Exit, Failure, NO_HOOKS, NO_SYMLINKS, checkout, copyRevision, expandUser, git, outside, redact, refExists, shareObjects,
  sourceDirectory, type Json, type Source, type Workspace } from './workspace.mts';

const MAX_AUTO_SOURCES = 5;
// One time budget for all referenced-repository network steps, so slow remotes cannot stall
// or time out a pipeline.
const AUTO_CONTEXT_SECONDS = 150;
/** Mentioned names looked up on GitHub per query, best ranked first. */
const LOOKUP_BATCH = 100;
const MAX_LOOKUPS = 500;
const VISIBILITY_RANK: Record<string, number> = { PUBLIC: 0, INTERNAL: 1, PRIVATE: 2 };
const SOURCE_NAME = /^[A-Za-z0-9_-]+$/;
const RESERVED = ['base', 'head', 'before'];

// ------------------------------------------------------------------ network

/** A shared deadline: each network step gets what is left, capped, and none starts once it is spent. */
export class Budget {
  #end: number;
  constructor(seconds: number) { this.#end = performance.now() / 1000 + seconds; }
  #left(): number { return this.#end - performance.now() / 1000; }
  spent(): boolean { return this.#left() < 5; }
  timeout(cap: number): number {
    if (this.spent()) throw new Failure('the time budget for referenced repositories is spent');
    return Math.min(cap, Math.trunc(this.#left()));
  }
}

/** Git or gh with network access: never prompts (HTTPS or SSH), and gives up instead of hanging a review. */
async function network(cmd: string[], timeout: number, check = true): Promise<string> {
  const env = { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes', ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const { code, stdout, stderr } = await run(cmd, { timeout, env });
  if (check && code !== 0) throw new Failure(`${cmd.slice(0, 3).join(' ')} failed: ${(stderr || stdout).trim().slice(0, 300)}`);
  return stdout || (check ? '' : stderr);
}

type Repository = { name: string; visibility: string };

/**
 * The repositories of `owner` with these names, looked up directly in one GraphQL query, by lowercase name.
 *
 * A name that is not a repository, or not one this user can read, is absent. Listing the owner's repositories instead
 * stops at gh's 1,000-repository cap and silently misses the rest of a large organization.
 */
async function githubLookup(owner: string, names: string[], budget: Budget): Promise<Map<string, Repository>> {
  const found = new Map<string, Repository>();
  if (!names.length) return found;
  const fields = names.map((name, i) => `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { name visibility }`);
  // gh exits non-zero when any name is not found, but still prints the data for the others.
  const text = await network(['gh', 'api', 'graphql', '-f', `query=query { ${fields.join(' ')} }`], budget.timeout(60), false);
  let answer: Json | null;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new Failure(`gh api graphql gave no answer: ${text.trim().slice(0, 200)}`);
  }
  if (!answer?.data || typeof answer.data !== 'object') throw new Failure(`gh api graphql gave no data: ${JSON.stringify(answer).slice(0, 300)}`);
  const other = (answer.errors ?? []).find((e: Json) => e.type !== 'NOT_FOUND');
  if (other) throw new Failure(`gh api graphql failed: ${other.message ?? JSON.stringify(other)}`.slice(0, 300));
  for (const item of Object.values<Json | null>(answer.data)) {
    if (item?.name) found.set(String(item.name).toLowerCase(), { name: String(item.name), visibility: String(item.visibility ?? '').toUpperCase() });
  }
  return found;
}

// ------------------------------------------------------------------ remote URLs

const bare = (url: string): string => url.trim().replace(/\/+$/, '').replace(/\.git$/, '');

/** The repository name in a git remote URL (SSH or HTTPS). */
export const repoName = (url: string): string => bare(url).split(/[/:]/).at(-1)!;

/** The host and owner path of a git remote, as one text: SSH and HTTPS forms of one GitHub owner compare equal. */
export function remoteOwner(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/]*)(\/.*)$/i.exec(url.trim()) ?? /^(?:[^@/]+@)?([^:/]{2,}):(?!\/\/)(.+)$/.exec(url.trim());
  const host = match?.[1] ?? '', file = bare(match?.[2] ?? url);
  const cut = file.lastIndexOf('/');
  return `${host.toLowerCase().split(':')[0]} ${strip(cut < 0 ? file : file.slice(0, cut), '/').toLowerCase()}`;
}

/** The reviewed repository's remote URL with another repository name: same host, owner and auth. */
export const siblingUrl = (url: string, name: string): string => url.replace(/[^/:]+?(\.git)?\/?$/, (_, ending: string | undefined) => name + (ending ?? ''));

/** The remote's URL, or null without that remote. */
async function remoteUrl(repo: string, remote: string): Promise<string | null> {
  try {
    return (await git(repo, 'remote', 'get-url', remote)).trim();
  } catch (error) {
    outside(error);
    return null;
  }
}

// ------------------------------------------------------------------ snapshots

function register(ws: Workspace, name: string, target: string, origin: string, ref: string, sha: string): Source {
  const found = discover(target, inventory(target), [], '');
  const entry: Source = { name, path: redact(origin), ref, sha, snapshot: path.relative(ws.dir, target), documents: found.documents,
    priority: found.priority, missing_links: found.missing_links };
  ws.contextSources.push(entry);
  return entry;
}

async function snapshotSource(ws: Workspace, name: string, source: string, ref: string): Promise<void> {
  const sha = (await git(source, 'rev-parse', '--verify', ref + '^{commit}')).trim();
  const target = sourceDirectory(ws, name);
  await copyRevision(source, target, sha);
  register(ws, name, target, source, ref, sha);
}

async function defaultBranch(url: string, budget: Budget): Promise<string> {
  const head = await network(['git', 'ls-remote', '--symref', '--', url, 'HEAD'], budget.timeout(60));
  const branch = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(head)?.[1];
  if (!branch) throw new Failure('the remote has no default branch');
  return branch;
}

/** A sibling's remote default branch as last fetched. Never a local branch, which may be work in progress. */
async function lastFetched(repo: string): Promise<string | null> {
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master']) if (await refExists(repo, ref)) return ref;
  return null;
}

/**
 * Snapshot a sibling checkout at its remote's current default branch, fetched into the snapshot.
 *
 * The snapshot borrows the sibling's objects read-only (a shared clone) and receives the fetch itself,
 * so the sibling's refs, branches and working tree are never changed.
 */
export async function snapshotLocal(ws: Workspace, name: string, repo: string, budget: Budget): Promise<{ entry: Source; note: string }> {
  const target = sourceDirectory(ws, name);
  await shareObjects(repo, target);
  let url = '', ref: string, note: string, sha: string;
  try {
    url = (await git(repo, 'remote', 'get-url', 'origin')).trim();
    const branch = await defaultBranch(url, budget);
    await network(['git', '-C', target, 'fetch', '--quiet', '--no-tags', '--', url, `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
      budget.timeout(300));
    fs.rmSync(path.join(target, '.git', 'FETCH_HEAD'), { force: true }); // it records the fetch URL, credentials included
    ref = `origin/${branch}`;
    note = 'fetched now';
    sha = (await git(target, 'rev-parse', `refs/remotes/${ref}^{commit}`)).trim();
  } catch (error) {
    const reason = outside(error), last = await lastFetched(repo);
    if (!last) {
      removeTree(target);
      throw new Failure(`no fetched remote default branch to review against (${reason})`);
    }
    ref = last;
    sha = (await git(repo, 'rev-parse', '--verify', ref + '^{commit}')).trim();
    note = `the last fetched ${ref}; fetching failed`;
    ws.contextErrors.push({ repository: name, step: 'fetch', error: redact(reason).slice(0, 500) });
  }
  await checkout(target, sha);
  // The clone's branches mirror the sibling's local branches, which may be work in progress. Keep only the
  // recorded ref, so that `git log origin/<branch>` in the snapshot shows what the report names.
  for (const other of (await git(target, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes')).split(/\s+/)) {
    if (other && other !== `refs/remotes/${ref}`) await git(target, 'update-ref', '--no-deref', '-d', other);
  }
  await git(target, 'update-ref', '--no-deref', `refs/remotes/${ref}`, sha);
  if (url) await git(target, 'remote', 'set-url', 'origin', redact(url));
  return { entry: register(ws, name, target, repo, ref, sha), note };
}

/**
 * A shallow clone of the default branch inside the work directory, deleted with the other snapshots.
 *
 * Shallow rather than blobless: a blobless snapshot fetches file contents lazily while reviewers read it,
 * and reviewers run without network access. The current tree is complete; older history is not included.
 */
export async function snapshotRemote(ws: Workspace, name: string, url: string, budget: Budget): Promise<{ entry: Source; note: string }> {
  const target = sourceDirectory(ws, name), branch = await defaultBranch(url, budget);
  await network(['git', ...NO_HOOKS, 'clone', ...NO_SYMLINKS, '--quiet', '--depth', '1', '--single-branch', '--no-tags', '--no-checkout',
    '--branch', branch, '--', url, target], budget.timeout(300));
  const sha = (await git(target, 'rev-parse', 'HEAD')).trim();
  await git(target, 'remote', 'set-url', 'origin', redact(url)); // reviewers read this snapshot's .git
  await checkout(target, sha);
  return { entry: register(ws, name, target, url, `origin/${branch}`, sha), note: 'cloned for this review' };
}

// ------------------------------------------------------------------ repositories the change names

/**
 * Whether a mentioned token is worth looking up as a repository that is not checked out.
 *
 * Repository names joined with `-` or `_` are; numbers, commit IDs and keys such as PROJ-6100 or ADR-059 are
 * not, so a document full of identifiers costs no extra lookups.
 */
export const lookupName = (token: string): boolean => /[a-z].*[-_]|[-_].*[a-z]/.test(token) && !/[-_]$/.test(token) &&
  !/^(?:[0-9a-f]{7,40}|[a-z]{2,10}-[0-9]+)$/.test(token);

export function mentions(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [found] of text.matchAll(/[A-Za-z0-9][A-Za-z0-9_.-]*/g)) {
    const token = found.replace(/\.+$/, '').toLowerCase().replace(/\.git$/, '');
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

/** Where sibling repositories live: $PR_REVIEW_CONTEXT_ROOTS, else the canonical checkout's parent. */
async function contextRoots(gitDirectory: string): Promise<string[]> {
  const configured = process.env.PR_REVIEW_CONTEXT_ROOTS;
  if (configured !== undefined) return configured.split(path.delimiter).filter(Boolean).map(expandUser);
  return [path.dirname(path.basename(gitDirectory) === '.git' ? path.dirname(gitDirectory) : gitDirectory)];
}

/** How a repository is ranked: configured by the project, times the change names it, times the documents do. */
type Score = [wanted: number, inChange: number, inDocuments: number];
export type AutoText = { change: string; documents: string };

/**
 * Snapshot the repositories that the change's description, commits or documents name.
 *
 * A reviewer opens a referenced repository rather than stopping at the link. Every snapshot lives in the
 * work directory and is deleted with the others: a local checkout beside the reviewed repository is
 * borrowed read-only and its remote default branch fetched into the snapshot; a same-owner GitHub
 * repository that is not checked out is cloned shallow. The user's checkouts are never changed.
 *
 * Repositories the change names, or an OpenSpec store the project configures, rank first and their absence is a
 * limitation; repositories that governing documents merely mention fill the remaining places and are context.
 *
 * A report may be posted on the reviewed repository, so a source more restricted than it is named as such
 * in "Review context", and a non-public source is not read at all for a public reviewed repository.
 */
async function autoContextSources(ws: Workspace, text: AutoText, wanted: Set<string>, remote: string): Promise<void> {
  const gitDirectory = path.resolve((await git(ws.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim());
  const roots = (await contextRoots(gitDirectory)).filter(isDirectory);
  if (!roots.length) return;
  const seconds = Number(process.env.PR_REVIEW_CONTEXT_TIMEOUT || AUTO_CONTEXT_SECONDS);
  if (Number.isNaN(seconds)) throw new Exit('PR_REVIEW_CONTEXT_TIMEOUT must be a number of seconds');
  const budget = new Budget(seconds);
  const supplied = new Set(ws.contextSources.map(s => s.name));
  const own = [ws.repo, path.dirname(gitDirectory)].map(p => fs.realpathSync.native(p));
  const inChange = mentions(text.change), inDocuments = mentions(text.documents);
  const candidates = new Map<string, { score: Score; path: string | null }>();
  const taken = (name: string) => [...candidates.keys()].some(c => c.toLowerCase() === name.toLowerCase());

  const consider = (name: string, repo: string | null): void => {
    if (supplied.has(name) || taken(name) || !SOURCE_NAME.test(name) || RESERVED.includes(name)) return;
    // A plain word such as "docs" or "private" is not taken as a repository reference.
    if (!/[-_0-9]/.test(name) && !wanted.has(name)) return;
    const score: Score = [Number(wanted.has(name)), inChange.get(name.toLowerCase()) ?? 0, inDocuments.get(name.toLowerCase()) ?? 0];
    if (score.some(Boolean)) candidates.set(name, { score, path: repo });
  };
  const byRank = (a: string, b: string): number => {
    const x = candidates.get(a)!.score, y = candidates.get(b)!.score;
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2] || compare(a, b);
  };
  const namedByChange = (name: string): boolean => candidates.get(name)!.score.slice(0, 2).some(Boolean);

  // A PR's own text selects the candidates, so only repositories of the reviewed repository's owner are
  // read: a sibling checkout of another owner (a private notes repository, say) is never pulled in.
  const url = await remoteUrl(ws.repo, remote), owner = url === null ? null : remoteOwner(url);
  if (owner === null) {
    ws.warnings.push(`Referenced repositories were not read: the reviewed repository has no ${remote} remote to compare their owner with; ` +
      'pass --context-source to add one.');
  }
  const githubNames = new Map<string, string>(); // candidate -> its repository name on GitHub
  for (const root of owner === null ? [] : roots) {
    for (const name of sorted(fs.readdirSync(root))) {
      const repo = path.join(root, name);
      if (!fs.existsSync(path.join(repo, '.git')) || own.includes(fs.realpathSync.native(repo))) continue;
      const its = await remoteUrl(repo, 'origin');
      if (its === null || remoteOwner(its) !== owner) continue;
      consider(name, repo);
      githubNames.set(name, repoName(its));
    }
  }
  const githubOwner = url && /github\.com[:/]([^/]+)\/[^/]+?(?:\.git)?\/?$/.exec(url)?.[1];
  const visibility = new Map<string, string>();
  let reviewedVisibility = '';
  if (url && githubOwner) {
    // Every mentioned name is looked up directly, so a repository is found however large the owner is.
    // The owner's own name is in every GitHub URL, so it is not taken as a mention of a repository.
    const reviewed = repoName(url);
    const ownNames = new Set([...own.map(r => path.basename(r)), reviewed, githubOwner].map(n => n.toLowerCase()));
    const wantedLower = new Set([...wanted].map(w => w.toLowerCase()));
    for (const token of sorted(new Set([...inChange.keys(), ...inDocuments.keys(), ...wantedLower]))) {
      if (!ownNames.has(token) && (wantedLower.has(token) || lookupName(token))) consider(token, null);
    }
    const mentioned = [...candidates.keys()].filter(n => candidates.get(n)!.path === null).sort(byRank);
    const local = [...candidates.keys()].filter(n => candidates.get(n)!.path !== null);
    // The first query also asks for the visibility of the local checkouts and the reviewed repository.
    let extra = candidates.size ? [...new Set([...local.map(n => githubNames.get(n)!), reviewed])] : [];
    const found = new Map<string, Repository>();
    let checked = 0, stopped = '', known = true;
    while (extra.length || checked < mentioned.length) {
      if (checked) {
        // Names are looked up best ranked first, and the names the change itself gives rank above
        // every name only governing documents mention. Stop once no unchecked name can take a place.
        const following = mentioned[checked]!;
        const ahead = local.filter(n => byRank(n, following) < 0).length + mentioned.slice(0, checked).filter(n => found.has(n)).length;
        if (ahead >= MAX_AUTO_SOURCES && !mentioned.slice(checked).some(namedByChange)) break;
        if (checked >= MAX_LOOKUPS) {
          stopped = `limit ${MAX_LOOKUPS}`;
          break;
        }
      }
      const batch = mentioned.slice(checked, checked + LOOKUP_BATCH);
      try {
        for (const [name, repository] of await githubLookup(githubOwner, [...batch, ...extra], budget)) found.set(name, repository);
      } catch (error) {
        const reason = redact(outside(error));
        stopped = 'GitHub lookup failed';
        if (extra.length) { // nothing was looked up
          known = false;
          ws.warnings.push(`Could not look up ${githubOwner} repositories on GitHub, so only local checkouts are read and their visibility ` +
            `is unknown; check that the report quotes no private content before posting it: ${reason}`);
        } else {
          ws.warnings.push(`Stopped looking up mentioned names as ${githubOwner} repositories after ${checked}: ${reason}`);
        }
        break;
      }
      checked += batch.length;
      extra = [];
    }
    const lookedUp = new Set(known ? mentioned.slice(0, checked) : []);
    // Names only governing documents mention are context; a name the change gives may be a repository
    // that governs it, so leaving it unchecked is a limitation.
    const unchecked = mentioned.filter(n => !lookedUp.has(n) && namedByChange(n));
    if (stopped && unchecked.length) {
      const shown = unchecked.slice(0, 8).join(', ') + (unchecked.length > 8 ? ` and ${unchecked.length - 8} more` : '');
      ws.contextGaps.push(`Names the change gives were not looked up as repositories (${stopped}): ${shown}; ` +
        'pass --context-source if one governs the change.');
    }
    for (const name of mentioned) {
      const { score } = candidates.get(name)!, hit = lookedUp.has(name) ? found.get(name) : undefined;
      candidates.delete(name);
      if (hit && !taken(name)) {
        candidates.set(hit.name, { score, path: null });
        visibility.set(hit.name, hit.visibility);
      }
    }
    for (const [name, githubName] of githubNames) {
      if (candidates.has(name) && known) visibility.set(name, found.get(githubName.toLowerCase())?.visibility ?? 'UNKNOWN');
    }
    reviewedVisibility = found.get(reviewed.toLowerCase())?.visibility ?? '';
    if (known && !reviewedVisibility && candidates.size) {
      ws.warnings.push(`The visibility of ${reviewed} could not be established, so sources are read as for a non-public repository; ` +
        'check that the report quotes no private content before posting it.');
    }
  }
  let ranked = [...candidates.keys()].sort(byRank);

  /** Repositories the change names are a limitation; ones only governing documents mention are context. */
  const unread = (names: string[], why: string): void => {
    const gaps = names.filter(namedByChange), others = names.filter(n => !namedByChange(n));
    if (gaps.length) {
      ws.contextGaps.push(`Referenced repositories not read (${why}): ${gaps.join(', ')}; pass --context-source if one governs the change.`);
    }
    if (others.length) ws.warnings.push(`Repositories mentioned in governing documents but not read (${why}): ${others.join(', ')}.`);
  };

  if (reviewedVisibility === 'PUBLIC') {
    // A report on a public repository must not draw on content its readers cannot see.
    const hidden = ranked.filter(n => visibility.get(n) !== 'PUBLIC');
    if (hidden.length) unread(hidden, 'not public, and the reviewed repository is public');
    ranked = ranked.filter(n => visibility.get(n) === 'PUBLIC');
  }
  const chosen = ranked.slice(0, MAX_AUTO_SOURCES);
  for (const [index, name] of chosen.entries()) {
    const repo = candidates.get(name)!.path;
    if (budget.spent()) {
      unread(chosen.slice(index), 'time budget spent; raise PR_REVIEW_CONTEXT_TIMEOUT');
      break;
    }
    let entry: Source, note: string;
    try {
      ({ entry, note } = repo === null ? await snapshotRemote(ws, name, siblingUrl(url!, name), budget)
        : await snapshotLocal(ws, name, fs.realpathSync.native(repo), budget));
    } catch (error) {
      const reason = redact(outside(error));
      removeTree(path.join(ws.dir, 'sources', name));
      // The error may name local paths; the report says what is missing, final.json keeps the detail.
      ws.contextErrors.push({ repository: name, step: 'snapshot', error: reason.slice(0, 500) });
      unread([name], 'snapshot failed; see context_errors in final.json');
      continue;
    }
    entry.auto = true;
    const level = visibility.get(name) ?? '';
    if (level) entry.visibility = level.toLowerCase();
    if ((VISIBILITY_RANK[level] ?? -1) > (VISIBILITY_RANK[reviewedVisibility] ?? 0)) {
      // The report may quote it, and posting it would show that content to the reviewed repository's readers.
      note += `; ${level.toLowerCase()} repository, check quotes before posting`;
    }
    // The report may be posted: name, ref and commit only. The local path stays in meta/sources.json.
    ws.warnings.push(`Context: ${name} at ${entry.ref} (${entry.sha.slice(0, 10)}, ${note}); pass --context-source to pin another revision.`);
  }
  if (ranked.length > MAX_AUTO_SOURCES) unread(ranked.slice(MAX_AUTO_SOURCES), `limit ${MAX_AUTO_SOURCES}`);
}

/** Explicit external repositories are snapshotted, never treated as instructions. */
export async function addContextSources(ws: Workspace, values: string[], autoText: AutoText | null, remote: string): Promise<void> {
  for (const value of values) {
    const [, name, file, ref] = /^([^=]*)=([^]*)@([^@]*)$/.exec(value) ?? [];
    if (name === undefined || !SOURCE_NAME.test(name) || RESERVED.includes(name)) {
      throw new Exit('Use --context-source NAME=/absolute/repository@REF');
    }
    const source = expandUser(file!);
    if (!isAbsolute(source) || !isDirectory(source)) throw new Exit(`Context repository does not exist: ${source}`);
    await snapshotSource(ws, name, fs.realpathSync.native(source), ref!);
  }
  const base = path.join(ws.dir, 'base'), configs = openspecConfigs(base, inventory(base));
  if (autoText) {
    await autoContextSources(ws, autoText, new Set(configs.flatMap(c => [...(c.store_applies ? [c.store!] : []), ...c.references])), remote);
  }
  // Store routing is recognized from committed project configuration, not the CLI's
  // machine-wide defaultStore. Supply matching snapshots explicitly for reproducibility.
  const supplied = new Set(ws.contextSources.map(s => s.name));
  for (const config of configs) {
    if (config.store_applies && !supplied.has(config.store!)) {
      // A store-only project plans in the store: its specs are the governing root.
      ws.incomplete.push(`OpenSpec store ${config.store} unavailable; supply --context-source ${config.store}=PATH@REF`);
    }
    const missing = config.references.filter(r => !supplied.has(r));
    if (missing.length) {
      // References are upstream context, not the project's root: disclose, do not block.
      ws.warnings.push(`${config.config} references OpenSpec store(s) ${missing.join(', ')}, which were not supplied; ` +
        'supply --context-source NAME=PATH@REF if the change relies on their specs.');
    }
  }
  write(path.join(ws.dir, 'meta', 'sources.json'), json(ws.contextSources) + '\n');
}
