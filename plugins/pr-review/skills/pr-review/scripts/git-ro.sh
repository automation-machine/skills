#!/usr/bin/env bash
# Read-only git for review stages. Takes the same arguments as git, limited to commands that read
# history, and refuses options that write files (--output) or run programs (external diff, textconv,
# filters, pager), or that read files outside the snapshot (--no-index and similar). Claude and Copilot reviewers may run only this, never git itself; see agent.sh.
#
#   git-ro.sh [-C <snapshot>] <log|show|diff|blame|status|merge-base|rev-parse|ls-files|ls-tree|cat-file> [args]
#
# <snapshot> is base, head, before or sources/<name> in the work directory (relative to it, or absolute).
# Without -C the current directory must be one of them. Git never discovers a repository by itself:
# GIT_DIR points at the snapshot's own .git, so a repository planted inside the PR's files (with an
# attacker-written config naming a textconv or gpg program) is never used.
#
# Installed by pr_review.py as <work directory>/runner/git-ro.sh. Compatible with bash 3.2 (macOS).

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ws="$(dirname "$here")"

dir="$PWD"
if [[ $# -ge 2 && "$1" == "-C" ]]; then
  dir="$2"; shift 2
  # Absolute is /path, or C:/path and C:\path in Git Bash.
  [[ "$dir" == /* || "$dir" == [A-Za-z]:[/\\]* ]] || dir="$ws/$dir"
fi
[[ "${1:-}" == "-C" ]] && { echo "git-ro: use -C once" >&2; exit 2; }
root="$(cd "$dir" 2> /dev/null && pwd -P)" || { echo "git-ro: no such directory: $dir" >&2; exit 2; }
case "$root" in
  "$ws/base"|"$ws/head"|"$ws/before") ;;
  "$ws/sources/"*) [[ "${root#"$ws/sources/"}" != */* ]] || root="" ;;
  *) root="" ;;
esac
if [[ -z "$root" || ! -d "$root/.git" ]]; then
  echo "git-ro: -C must name a review snapshot (base, head, before or sources/<name>), not $dir" >&2; exit 2
fi

sub="${1:-}"
[[ $# -gt 0 ]] && shift
case "$sub" in
  log|show|diff|blame|status|merge-base|rev-parse|ls-files|ls-tree|cat-file) ;;
  *) echo "git-ro: 'git $sub' is not allowed in a review" >&2; exit 2 ;;
esac

# Only options known to be harmless, spelled in full. A list of forbidden ones would miss spellings: git accepts
# shortened long options (--con for blame --contents) and bundled short ones (-wS<file>). Not allowed are, among
# others, options that write a file (--output), run a program (--ext-diff, --textconv, --filters) or read a file
# anywhere on the machine (--no-index, --contents, --ignore-revs-file, --pathspec-from-file, -O, blame -S, ls-files -X).
diff_long=" patch no-patch raw stat shortstat numstat dirstat summary compact-summary name-only name-status unified
 function-context inter-hunk-context minimal patience histogram diff-algorithm word-diff word-diff-regex color no-color
 color-words find-renames find-copies find-copies-harder no-renames diff-filter pickaxe-regex pickaxe-all
 ignore-all-space ignore-space-change ignore-space-at-eol ignore-blank-lines ignore-cr-at-eol text binary full-index
 abbrev relative no-relative no-prefix exit-code quiet cached staged merge-base no-ext-diff no-textconv "
log_long=" oneline format pretty abbrev-commit no-abbrev-commit follow all branches tags remotes graph decorate no-decorate
 first-parent merges no-merges reverse max-count skip since after until before author committer grep all-match invert-grep
 regexp-ignore-case extended-regexp fixed-strings perl-regexp date topo-order date-order author-date-order full-history
 simplify-merges ancestry-path left-right cherry-pick cherry-mark boundary no-walk source parents children cc "
diff_short='^-([abcimpqrstuvwzEFPRW]+|[0-9]+|n[0-9]*|U[0-9]+|[MCB][0-9]*%?|[SG].*)$'
case "$sub" in
  diff)       long="$diff_long"; short="$diff_short" ;;
  log|show)   long="$diff_long$log_long"; short="${diff_short%)$}|L.*)$" ;;
  blame)      long=" porcelain line-porcelain incremental show-email show-name show-number root reverse first-parent abbrev date "
              short='^-([bcefklnpstw]+|[MC][0-9]*|L.*)$' ;;
  status)     long=" short branch porcelain long untracked-files ignored renames no-renames "; short='^-([sbvz]+|u[a-z]*)$' ;;
  merge-base) long=" all octopus independent is-ancestor fork-point "; short='^-a$' ;;
  rev-parse)  long=" verify quiet short abbrev-ref symbolic symbolic-full-name show-toplevel show-prefix is-shallow-repository "
              short='^-q$' ;;
  ls-files)   long=" cached deleted modified others stage unmerged killed ignored exclude-standard full-name error-unmatch eol "
              short='^-([cdmosuktviz]+)$' ;;
  ls-tree)    long=" name-only name-status object-only long full-name full-tree format abbrev "; short='^-([drtlz]+)$' ;;
  cat-file)   long=" batch batch-check batch-all-objects "; short='^-[tpse]$' ;;
esac
long="$(printf '%s' "$long" | tr '\n' ' ')"

# Every argument is checked, also after "--": git may read that "--" as the value of the option before it.
for a in "$@"; do
  ok=1
  case "$a" in
    --)  ;;
    --*) name="${a#--}"; name="${name%%=*}"
         [[ -n "$name" && "$name" != *" "* && "$long" == *" $name "* ]] || ok="" ;;
    -*)  [[ "$a" =~ $short ]] || ok="" ;;
  esac
  [[ -n "$ok" ]] || { echo "git-ro: option '$a' is not allowed in a review (write long options in full)" >&2; exit 2; }
  # git diff compares two plain files, without --no-index too, as soon as one of them is outside the snapshot.
  # Windows reads / and \ alike, also mixed in one path.
  if [[ "$sub" == diff ]]; then
    case "${a//\\//}" in
      /*|[A-Za-z]:*|..|../*|*/..|*/../*)
        echo "git-ro: name paths relative to the snapshot and inside it, not '$a'" >&2; exit 2 ;;
    esac
  fi
done

extra=()
case "$sub" in
  diff|log|show) extra=(--no-ext-diff --no-textconv) ;;
  blame)         extra=(--no-textconv) ;;
esac

# No repository discovery, no pager, hooks or fsmonitor, no signature programs, and no opportunistic
# index writes from git status. safe.bareRepository is a second guard on git 2.38 and later.
export GIT_DIR="$root/.git" GIT_WORK_TREE="$root" GIT_OPTIONAL_LOCKS=0 GIT_PAGER=cat PAGER=cat
cd "$root"
exec git --no-pager -c core.fsmonitor=false -c core.hooksPath=/dev/null -c safe.bareRepository=explicit \
  -c log.showSignature=false "$sub" ${extra[@]+"${extra[@]}"} "$@"
