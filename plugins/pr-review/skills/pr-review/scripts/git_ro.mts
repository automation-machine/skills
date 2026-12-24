// Read-only git for review stages.
//
//   git_ro.mts [-C <snapshot>] <log|show|diff|blame|status|merge-base|rev-parse|ls-files|ls-tree|cat-file> [args]
//
// Takes the same arguments as git, limited to commands that read history. It refuses options that write files
// (--output), run programs (external diff, textconv, filters, pager) or read files outside the snapshot (--no-index and
// similar). Agents with permission rules may run only this, never git itself.
//
// <snapshot> is base, head, before or sources/<name> in the work directory (relative to it, or absolute). Without -C the
// current directory must be one of them. Git never discovers a repository by itself: GIT_DIR points at the snapshot's own
// .git, so a repository planted inside the PR's files (with an attacker-written config naming a textconv or gpg program)
// is never used.
//
// The pipeline installs this file and programs.mts in <work directory>/runner/.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { onPath } from './programs.mts';

// Only options known to be harmless, spelled in full. A list of forbidden ones would miss spellings: git accepts
// shortened long options (--con for blame --contents) and bundled short ones (-wS<file>). Not allowed are, among
// others, options that write a file (--output), run a program (--ext-diff, --textconv, --filters) or read a file
// anywhere on the machine (--no-index, --contents, --ignore-revs-file, --pathspec-from-file, -O, blame -S, ls-files -X).
const DIFF = `patch no-patch raw stat shortstat numstat dirstat summary compact-summary name-only name-status unified
    function-context inter-hunk-context minimal patience histogram diff-algorithm word-diff word-diff-regex color no-color
    color-words find-renames find-copies find-copies-harder no-renames diff-filter pickaxe-regex pickaxe-all
    ignore-all-space ignore-space-change ignore-space-at-eol ignore-blank-lines ignore-cr-at-eol text binary full-index
    abbrev relative no-relative no-prefix exit-code quiet cached staged merge-base no-ext-diff no-textconv`;
const LOG = DIFF + ` oneline format pretty abbrev-commit no-abbrev-commit follow all branches tags remotes graph decorate
    no-decorate first-parent merges no-merges reverse max-count skip since after until before author committer grep
    all-match invert-grep regexp-ignore-case extended-regexp fixed-strings perl-regexp date topo-order date-order
    author-date-order full-history simplify-merges ancestry-path left-right cherry-pick cherry-mark boundary no-walk source
    parents children cc`;
const DIFF_SHORT = '[abcimpqrstuvwzEFPRW]+|[0-9]+|n[0-9]*|U[0-9]+|[MCB][0-9]*%?|[SG].*';
/** For each command: long options, short options, and what is always added. */
const COMMANDS = new Map<string, [long: string, short: string, fixed: string[]]>([
  ['diff', [DIFF, DIFF_SHORT, ['--no-ext-diff', '--no-textconv']]],
  ['log', [LOG, DIFF_SHORT + '|L.*', ['--no-ext-diff', '--no-textconv']]],
  ['show', [LOG, DIFF_SHORT + '|L.*', ['--no-ext-diff', '--no-textconv']]],
  ['blame', ['porcelain line-porcelain incremental show-email show-name show-number root reverse first-parent abbrev date',
    '[bcefklnpstw]+|[MC][0-9]*|L.*', ['--no-textconv']]],
  ['status', ['short branch porcelain long untracked-files ignored renames no-renames', '[sbvz]+|u[a-z]*', []]],
  ['merge-base', ['all octopus independent is-ancestor fork-point', 'a', []]],
  ['rev-parse', ['verify quiet short abbrev-ref symbolic symbolic-full-name show-toplevel show-prefix is-shallow-repository', 'q', []]],
  ['ls-files', ['cached deleted modified others stage unmerged killed ignored exclude-standard full-name error-unmatch eol',
    '[cdmosuktviz]+', []]],
  ['ls-tree', ['name-only name-status object-only long full-name full-tree format abbrev', '[drtlz]+', []]],
  ['cat-file', ['batch batch-check batch-all-objects', '[tpse]', []]],
]);

class Refusal extends Error {}

function refuse(message: string): never {
  throw new Refusal(message);
}

function snapshot(work: string, name: string): string {
  try {
    const root = fs.realpathSync.native(path.resolve(work, name)); // an absolute name replaces the work directory
    const parts = path.relative(work, root).split(path.sep);
    const known = parts.length === 1 && ['base', 'head', 'before'].includes(parts[0]!) ||
      parts.length === 2 && parts[0] === 'sources' && parts[1] !== '..';
    if (known && fs.statSync(path.join(root, '.git')).isDirectory()) return root;
  } catch { /* it does not exist */ }
  return refuse(`-C must name a review snapshot (base, head, before or sources/<name>), not ${name}`);
}

/** Every argument is checked, also after "--": git may read that "--" as the value of the option before it. */
function check(command: string, long: string, short: string, args: string[]): void {
  const known = new Set(long.split(/\s+/)), shortOption = new RegExp(`^-(?:${short})$`, 's');
  for (const arg of args) {
    const allowed = arg.startsWith('--') ? arg === '--' || known.has(arg.slice(2).split('=', 1)[0]!)
      : !arg.startsWith('-') || shortOption.test(arg);
    if (!allowed) refuse(`option '${arg}' is not allowed in a review (write long options in full)`);
    // git diff compares two plain files, without --no-index too, as soon as one of them is outside the snapshot.
    // Windows reads / and \ alike, also mixed in one path. It looks for paths in option values too, so those are not exempt.
    if (command === 'diff') {
      const file = arg.replaceAll('\\', '/');
      if (file.startsWith('/') || /^[A-Za-z]:/.test(file) || file.split('/').includes('..')) {
        refuse(`name paths relative to the snapshot and inside it, not '${arg}'`);
      }
    }
  }
}

function main(args: string[]): number {
  const work = fs.realpathSync.native(path.dirname(import.meta.dirname));
  let name = process.cwd();
  if (args.length >= 2 && args[0] === '-C') [name, args] = [args[1]!, args.slice(2)];
  if (args[0] === '-C') refuse('use -C once');
  const root = snapshot(work, name);
  const [command = '', ...rest] = args;
  const allowed = COMMANDS.get(command) ?? refuse(`'git ${command}' is not allowed in a review`);
  const [long, short, fixed] = allowed;
  check(command, long, short, rest);
  const git = onPath('git', false) ?? refuse('git is not on PATH');

  // No repository discovery, no pager, hooks or fsmonitor, no signature programs, and no opportunistic index writes
  // from git status. safe.bareRepository is a second guard on git 2.38 and later.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_.*|PAGER)$/i.test(key)));
  Object.assign(env, { GIT_DIR: path.join(root, '.git'), GIT_WORK_TREE: root, GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', PAGER: 'cat' });
  const result = spawnSync(git, ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'safe.bareRepository=explicit', '-c', 'log.showSignature=false',
    // --format=%G? checks a signature: let it start a program that does nothing.
    ...['gpg', 'gpg.ssh', 'gpg.x509'].flatMap(program => ['-c', `${program}.program=false`]),
    command, ...fixed, ...rest], { cwd: root, env, stdio: 'inherit' });
  if (result.error) refuse(`git could not be started: ${result.error.message}`);
  return result.status ?? 1;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  process.stderr.write(`git-ro: ${error.message}\n`);
  process.exitCode = 2; // not process.exit(), which can crash Node on Windows while it still writes
}
