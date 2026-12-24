// Before the review: find the change, copy it into the work directory, and collect what the reviewers need to know.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as agents from './agents.mts';
import { classify, historical, prepareContext, textFile } from './discovery.mts';
import { isTemporary } from './failures.mts';
import type { Options } from './options.mts';
import { Stopped } from './processes.mts';
import { onPath } from './programs.mts';
import { skillDigest, some } from './report.mts';
import { waiting } from './runner.mts';
import { fileDiffs, generatedPaths, planParts } from './scope.mts';
import { addContextSources } from './sources.mts';
import { isFile, json, length, lines, read, sorted, write } from './text.mts';
import { Exit, NO_HOOKS, attempt, clock, copyRevision, git, gitBytes, log, outside, output, refExists, type Workspace } from './workspace.mts';

const INSTRUCTION_FILES =
  /(?:^|\/)(?:AGENTS|CLAUDE|REVIEW)\.md$|^\.agents\/|^\.claude\/|^\.codex\/|^\.github\/(?:copilot-instructions\.md|agents\/|skills\/)/;

// ------------------------------------------------------------------ what to review

export function parseTarget(target: string | undefined): number | null {
  if (!target) return null;
  const number = (/\/pull\/(\d+)/.exec(target) ?? /^#?(\d+)$/.exec(target))?.[1];
  if (!number) throw new Exit(`'${target}' is not a pull request number or URL. To review a local branch, use --head ${target}.`);
  return Number(number);
}

/** A PR number always matches; a URL must name this PR, though it may point at a tab such as /files. */
export function samePrUrl(target: string, url: string): boolean {
  const given = /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+/.exec(target)?.[0];
  return !given || given.toLowerCase() === url.replace(/\/+$/, '').toLowerCase();
}

async function detectBase(repo: string, remote: string): Promise<string> {
  const { code, stdout } = await attempt(['git', 'symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`], repo);
  if (code === 0) return stdout.trim().replace('refs/remotes/', '');
  for (const ref of [`${remote}/main`, `${remote}/master`, 'main', 'master']) if (await refExists(repo, ref)) return ref;
  throw new Exit('Could not detect the base branch. Pass --base <branch>.');
}

/** Fetch a pull request, and give its description. */
async function resolvePr(ws: Workspace, options: Options, number: number): Promise<string> {
  if (!onPath('gh')) {
    throw new Exit('Pull request mode needs the GitHub CLI (gh). Without it, check out the branch and run without a PR number.');
  }
  const { repo } = ws, { remote } = options;
  const pr = ws.pr = JSON.parse(await output(['gh', 'pr', 'view', String(number), '--json',
    'number,title,body,baseRefName,headRefOid,url,isDraft,author,state,mergeCommit'], repo));
  if (!samePrUrl(options.target!, pr.url)) throw new Exit('PR URL does not match the repository selected by this checkout.');
  const base = options.base || pr.baseRefName;
  log(`Fetching ${remote}/${base} and PR #${number}`);
  await git(repo, 'fetch', '--quiet', '--no-tags', remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`);
  await git(repo, 'fetch', '--quiet', '--no-tags', remote, `pull/${number}/head`);
  ws.headSha = (await git(repo, 'rev-parse', 'FETCH_HEAD')).trim();
  ws.baseRef = `${remote}/${base}`;
  const merge = pr.mergeCommit?.oid;
  if (pr.state === 'MERGED' && merge && !options.base) {
    // The current base tip already contains this PR and later fixes; governing context and
    // defect attribution must come from the base as it was when the PR merged.
    if (!await refExists(repo, merge)) await git(repo, 'fetch', '--quiet', '--no-tags', remote, merge);
    ws.baseRef = `${merge}^1`;
    ws.warnings.push(`Merged PR: reviewed against ${remote}/${base} as it was at the merge (first parent of ${merge.slice(0, 10)}), ` +
      'not its current tip. Pass --base to override.');
  }
  ws.label = `pr${number}`;
  if (ws.headSha !== pr.headRefOid) throw new Exit('PR head moved while fetching. Retry to capture a consistent snapshot.');
  if (pr.isDraft) ws.warnings.push('The pull request is a draft.');
  return `# ${pr.title}\n\nURL: ${pr.url}\nAuthor: ${pr.author?.login ?? 'unknown'}\n\n${pr.body || '(no description)'}\n`;
}

/** Find the local change, and give its description. */
async function resolveLocal(ws: Workspace, options: Options): Promise<string> {
  const { repo } = ws, head = options.head || 'HEAD';
  if (!await refExists(repo, head)) throw new Exit(`Head '${head}' not found.`);
  ws.headSha = (await git(repo, 'rev-parse', head)).trim();
  ws.baseRef = options.base || await detectBase(repo, options.remote);
  if (!await refExists(repo, ws.baseRef)) {
    const remote = `${options.remote}/${ws.baseRef}`;
    if (!await refExists(repo, remote)) throw new Exit(`Base '${ws.baseRef}' not found.`);
    ws.baseRef = remote;
  }
  const dirty = options.head === undefined && (await git(repo, 'status', '--porcelain')).trim() !== '';
  ws.snapshot = dirty && !options.committedOnly;
  if (dirty && options.committedOnly) {
    ws.warnings.push('The working tree has uncommitted changes; they were not reviewed (--committed-only).');
  }
  ws.label = options.head || (await git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).trim();
  if (options.description) return read(options.description);
  return `# Local changes on ${ws.label}\n\nNo pull request description. Treat commit messages as the author's claims.\n`;
}

/** Whether the pull request still has the head that was reviewed. */
export async function refreshHead(ws: Workspace, ask = (cmd: string[]) => output(cmd, ws.repo)): Promise<void> {
  if (!ws.pr) return;
  for (const wait of [5, 15, 0]) { // a hiccup here must not cost a finished review
    try {
      const { headRefOid } = JSON.parse(await ask(['gh', 'pr', 'view', String(ws.pr.number), '--json', 'headRefOid']));
      ws.freshness = headRefOid === ws.headSha ? 'current' : 'changed';
      if (ws.freshness === 'changed') ws.incomplete.push('PR head changed during review; review the new head before posting.');
      return;
    } catch (error) {
      if (!(error instanceof SyntaxError) && isTemporary(outside(error)) && wait) {
        if (!await waiting.pause(wait)) throw new Stopped();
        continue;
      }
      ws.freshness = 'unavailable';
      ws.incomplete.push('Could not recheck the current PR head.');
      return;
    }
  }
}

// ------------------------------------------------------------------ the change

/**
 * Copy staged, unstaged and untracked changes into head/ and commit them there.
 *
 * The commit exists only in the review's detached snapshot, on no branch. The
 * user's working tree, index and branches are not touched.
 */
export async function snapshotUncommitted(ws: Workspace): Promise<void> {
  const head = path.join(ws.dir, 'head');
  const change = (what: string, args: string[], input: Buffer | string): void => {
    try {
      gitBytes(head, args, input);
    } catch (error) {
      throw new Exit(`Could not ${what}:\n${outside(error)}\nUse --committed-only to review commits only.`);
    }
  };
  const patch = gitBytes(ws.repo, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', 'HEAD']);
  if (patch.toString('latin1').trim()) {
    change('copy uncommitted changes into the review snapshot', ['apply', '--index', '--binary', '--whitespace=nowarn'], patch);
  }
  const links: string[] = [], copied: string[] = [];
  for (const file of gitBytes(ws.repo, ['ls-files', '--others', '--exclude-standard', '-z']).toString().split('\0').filter(Boolean)) {
    const source = path.join(ws.repo, file), target = path.join(head, file);
    if (file.includes('\ufffd') && !fs.existsSync(source)) throw new Exit(`The name of this untracked file is not UTF-8: ${file}`);
    const info = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!info) continue; // deleted since Git listed it
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (info.isSymbolicLink()) {
      fs.writeFileSync(target, fs.readlinkSync(source, { encoding: 'buffer' }));
      links.push(file);
    } else if (isFile(source)) {
      fs.copyFileSync(source, target);
      copied.push(file);
    }
  }
  // By name, also when head/ would ignore them: the user's repository has decided that they are not ignored.
  if (copied.length) {
    change('add untracked files to the review snapshot',
      ['--literal-pathspecs', 'add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], copied.join('\0'));
  }
  // head/ holds links as text; record the untracked ones as links ("apply --index" did so for the others).
  for (const file of links) {
    const blob = (await git(head, 'hash-object', '-w', '--no-filters', '--', file)).trim();
    await git(head, 'update-index', '--add', '--cacheinfo', `120000,${blob},${file}`);
  }
  if (!(await git(head, 'status', '--porcelain')).trim()) {
    ws.snapshot = false;
    return;
  }
  await git(head, ...NO_HOOKS, '-c', 'user.name=pr-review', '-c', 'user.email=pr-review@localhost', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '--no-verify', '-m', 'pr-review snapshot of uncommitted changes');
  const original = ws.headSha;
  ws.headSha = (await git(head, 'rev-parse', 'HEAD')).trim();
  ws.warnings.push(`Includes uncommitted changes (staged, unstaged and untracked) on top of ${original.slice(0, 10)}, ` +
    `reviewed as snapshot ${ws.headSha.slice(0, 10)}. Your working tree was not modified.`);
}

/** The paths of each entry in `git diff --name-status -z`, unquoted: [path], or [old, new] for a rename or copy. */
export function changedEntries(nameStatus: string): string[][] {
  const fields = nameStatus.split('\0'), entries: string[][] = [];
  for (let i = 0; i < fields.length && fields[i];) {
    const count = /^[RC]/.test(fields[i]!) ? 2 : 1;
    entries.push(fields.slice(i + 1, i + 1 + count));
    i += 1 + count;
  }
  return entries;
}

/**
 * The path as reviewers see it: itself, or a JSON string when a line break or control character would split it.
 *
 * A path that starts with a quote is written as JSON too, so that no two paths look the same.
 */
export const oneLine = (file: string): string => /^(?!")(?:[^\p{C}\p{Z}]| )*$/u.test(file) ? file
  : JSON.stringify(file).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

const checksFor = (paths: string[]): string[] => sorted(new Set(paths.filter(p => !historical(p)).flatMap(classify)));

type Change = { name: string; paths: string[]; diff: string };

/** Divide a large change between several code reviewers. */
function planReview(ws: Workspace, changes: Change[], maxParts: number): void {
  const { parts, oversized } = planParts(changes.map(c => [c.name, length(c.diff)]), maxParts), byName = new Map(changes.map(c => [c.name, c]));
  ws.parts = parts.map(files => ({ files, checks: checksFor(files.flatMap(name => byName.get(name)!.paths)) }));
  const count = changes.reduce((sum, c) => sum + c.diff.split('\n').length - 1, 0);
  const size = `${changes.length} files, ${count.toLocaleString('en-US')} lines of diff`;
  if (parts.length > 1) {
    for (const [index, names] of parts.entries()) {
      const folder = path.join(ws.dir, 'meta', 'parts', `p${index + 1}`);
      write(path.join(folder, 'files.txt'), names.map(name => name + '\n').join(''));
      write(path.join(folder, 'diff.patch'), names.map(name => byName.get(name)!.diff).join(''));
    }
    ws.partNote = `Large change (${size}): the code review was divided into ${parts.length} parts. ` +
      'Problems that span parts are easier to miss; smaller pull requests get a better review.';
  }
  if (oversized) {
    ws.partGap = `The change is larger than one reviewer can read closely (${size} in ${parts.length} part${parts.length > 1 ? 's' : ''}), ` +
      'so problems are easier to miss. Split the pull request, or raise --max-parts if it is at its limit.';
  }
}

// Git quotes and escapes non-ASCII paths by default ("s\303\270g.md"), which names no real file.
const DIFF = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--submodule=short'];

/** Write the change's files and diff to meta/, without generated files, and give all its paths and its whole diff. */
async function describeChange(ws: Workspace, options: Options): Promise<{ changed: string[]; patch: string }> {
  const meta = path.join(ws.dir, 'meta'), head = path.join(ws.dir, 'head'), span = [ws.mergeBase, ws.headSha];
  write(path.join(meta, 'files.txt'), await git(head, ...DIFF, '--name-status', ...span));
  write(path.join(meta, 'diffstat.txt'), await git(head, ...DIFF, '--stat', ...span));
  const entries = changedEntries(await git(head, 'diff', '--name-status', '-z', ...span));
  const changed = [...new Set(entries.flat())]; // including the old path of a rename
  const diffs = fileDiffs(gitBytes(head, [...DIFF, ...span]), entries,
    entry => gitBytes(head, [...DIFF, ...span, '--', ...entry.map(p => `:(literal)${p}`)]));
  const changes: Change[] = entries.map((paths, i) => ({ name: oneLine(paths.at(-1)!), paths, diff: diffs[i]! })); // a renamed file counts once
  const { declared, lockfiles } = options.includeGenerated ? { declared: new Set<string>(), lockfiles: new Set<string>() }
    : generatedPaths(path.join(ws.dir, 'base'), changed);
  // A rename is left out only when both its paths are generated. A change of generated files alone is reviewed.
  const generated = (c: Change) => c.paths.every(p => declared.has(p) || lockfiles.has(p)), all = changes.every(generated);
  const kept = changes.filter(c => all || !generated(c)), leftOut = changes.filter(c => !all && generated(c));
  ws.changedFiles = kept.map(c => c.name);
  write(path.join(meta, 'changed-files.txt'), ws.changedFiles.map(name => name + '\n').join(''));
  write(path.join(meta, 'diff.patch'), kept.map(c => c.diff).join(''));
  if (leftOut.length) {
    ws.generatedFiles = leftOut.map(c => c.name);
    write(path.join(meta, 'generated-files.txt'), ws.generatedFiles.map(name => name + '\n').join(''));
    write(path.join(meta, 'diff-generated.patch'), leftOut.map(c => c.diff).join(''));
    const marked = (c: Change) => c.paths.every(p => declared.has(p));
    const locked = leftOut.filter(c => !marked(c)).map(c => c.name), others = leftOut.filter(marked).map(c => c.name);
    if (locked.length) {
      // They decide which dependencies get installed, so an approval must not look as if it covered them.
      ws.contextGaps.push(`Lockfiles not reviewed (${locked.length}): ${some(locked)}. Check that the dependency changes are expected, ` +
        'or pass --include-generated.');
    }
    if (others.length) {
      ws.warnings.push(`Generated files not reviewed (${others.length}): ${some(others)}. Pass --include-generated to review them.`);
    }
  }
  planReview(ws, kept, options.maxParts);
  return { changed, patch: diffs.join('') };
}

// ------------------------------------------------------------------ all of it

/** Capture immutable review copies without adding worktrees to the source repository. */
export async function prepare(ws: Workspace, options: Options): Promise<void> {
  ws.repo = path.resolve((await git(process.cwd(), 'rev-parse', '--show-toplevel')).trim());
  const number = parseTarget(options.target);
  const description = number === null ? await resolveLocal(ws, options) : await resolvePr(ws, options, number);
  ws.baseSha = (await git(ws.repo, 'rev-parse', ws.baseRef)).trim();
  ws.mergeBase = (await git(ws.repo, 'merge-base', ws.baseSha, ws.headSha)).trim();
  if (ws.mergeBase === ws.headSha && !ws.snapshot && !options.prepareOnly) {
    throw new Exit(`Nothing to review: no commits or uncommitted changes that are not in ${ws.baseRef}.`);
  }

  const root = path.resolve(options.workdir || process.env.PR_REVIEW_WORKDIR || path.join(os.tmpdir(), 'pr-review'));
  const label = ws.label.replace(/[^A-Za-z0-9._-]/gu, '-') + (ws.snapshot ? '-wip' : '');
  fs.mkdirSync(root, { recursive: true });
  ws.dir = fs.realpathSync.native(fs.mkdtempSync(path.join(root, `${ws.name}-${label}-`)));
  // Announced before the slow part, so that the caller can follow status.txt from the start.
  write(path.join(ws.dir, 'status.txt'), `${clock()} preparing snapshots and context\n`);
  console.log(`WORKDIR ${ws.dir}`);
  const meta = path.join(ws.dir, 'meta'), base = path.join(ws.dir, 'base'), head = path.join(ws.dir, 'head');
  ws.skillVersion = skillDigest();
  const copy = (from: string, to: string): void => {
    const target = path.join(ws.dir, to);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(agents.SKILL_DIR, from), target);
  };
  for (const name of fs.readdirSync(path.join(agents.SKILL_DIR, 'prompts'))) copy(`prompts/${name}`, `templates/${name}`);
  agents.installGitRo(path.join(ws.dir, 'runner'));

  for (const [name, sha] of [['base', ws.baseSha], ['head', ws.headSha], ['before', ws.mergeBase]] as const) {
    ws.copies.push(path.join(ws.dir, name));
    await copyRevision(ws.repo, path.join(ws.dir, name), sha);
  }
  if (ws.snapshot) await snapshotUncommitted(ws);

  const commits = await git(head, 'log', '--no-color', '--format=%h %s%n%n%b%n---', `${ws.mergeBase}..${ws.headSha}`);
  write(path.join(meta, 'description.md'), description);
  write(path.join(meta, 'commits.txt'), commits);
  const { changed, patch } = await describeChange(ws, options);
  // Changed identifier lines help find documentation the PR makes stale.
  const identifiers = lines(patch).filter(line => /^[+-]/.test(line) && !/^(?:\+\+\+|---)/.test(line)).map(line => line.slice(1)).join('\n');
  const context = prepareContext(base, head, changed, `${description}\n${commits}\n${identifiers}`, meta);
  ws.context = context;
  context.checks = sorted(new Set(ws.parts.flatMap(part => part.checks)));
  // Prose selects referenced repositories: the description, commits, governing documents and changed
  // documents. Code diffs are left out; their hyphenated identifiers (docker-compose) are not references.
  await addContextSources(ws, options.contextSource, options.noAutoContext ? null : {
    change: [description, commits, ...context.head_documents.map(d => textFile(head, d))].join('\n'),
    documents: [...context.external_links.map(link => link.url), ...context.priority.map(item => textFile(base, item.path))].join('\n'),
  }, options.remote);
  ws.baseTree = (await git(base, 'rev-parse', 'HEAD^{tree}')).trim();
  ws.headTree = (await git(head, 'rev-parse', 'HEAD^{tree}')).trim();
  write(path.join(meta, 'preparation.json'), json({ base_sha: ws.baseSha, head: ws.headSha, merge_base: ws.mergeBase,
    skill_digest: ws.skillVersion, changed_files: ws.changedFiles.length, generated_files: ws.generatedFiles, parts: ws.parts,
    missing_context: ws.incomplete, limitations: ws.contextGaps, warnings: ws.warnings, context_errors: ws.contextErrors }) + '\n');

  let checks = 'Local review: no CI results available.\n';
  if (ws.pr) {
    const { stdout, stderr } = await attempt(['gh', 'pr', 'checks', String(ws.pr.number)], ws.repo);
    checks = stdout || stderr || 'No checks reported.\n';
  }
  write(path.join(meta, 'checks.txt'), checks);

  const touched = changed.filter(p => INSTRUCTION_FILES.test(p));
  if (touched.length) {
    ws.warnings.push(`The change modifies agent instruction files (${touched.join(', ')}). They were reviewed as content; ` +
      'governing versions come from base/. Some CLIs may still load instruction files under head/.');
  }

  copy('reference/protocol.md', 'protocol.md');
  for (const name of ['reference/artifact-checks.md', 'reference/maintainability.md']) copy(name, name);
  write(path.join(ws.dir, 'context.md'), ['# What is being reviewed', '',
    `- ${ws.title} in repository \`${ws.name}\``,
    `- Base: \`${ws.baseRef}\` at \`${ws.baseSha}\` in \`base/\``,
    `- Head: \`${ws.headSha}\` in \`head/\`${ws.snapshot ? ' (snapshot including uncommitted changes)' : ''}`,
    `- Merge base: \`${ws.mergeBase}\``, '',
    '`before/` is the merge-base snapshot for attributing introduced regressions; base/ is current target policy.',
    'Read meta/context-start.md, meta/artifacts.json, and meta/sources.json before selecting relevant source files.',
    'The workspace layout and the rules are in `protocol.md`.', ''].join('\n'));
}
