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

for a in "$@"; do
  case "$a" in
    # --output and its abbreviations (git accepts unambiguous prefixes of long options).
    --o|--o=*|--ou*|--ext-diff|--textconv|--filters|--open-files-in-pager*|--paginate)
      echo "git-ro: option '$a' is not allowed in a review" >&2; exit 2 ;;
  esac
  # Options that read a file named by path, which may be anywhere on the machine.
  case "$sub:$a" in
    *:--no-index|*:--pathspec-from*|*:--exclude-from*|ls-files:-X*|blame:--cont*|blame:--ignore-revs-f*|blame:-S*|diff:-O*|log:-O*|show:-O*)
      echo "git-ro: option '$a' is not allowed in a review" >&2; exit 2 ;;
  esac
  # git diff compares two plain files, without --no-index too, as soon as one of them is outside the snapshot.
  if [[ "$sub" == diff ]]; then
    case "$a" in
      /*|[A-Za-z]:[/\\]*|\\*|..|../*|*/..|*/../*|..\\*|*\\..\\*)
        echo "git-ro: name paths relative to the snapshot and inside it, not '$a'" >&2; exit 2 ;;
    esac
  fi
  # cat-file accepts any unambiguous prefix of --textconv (from --t) and --filters (from --fi).
  # diff, log, show and blame accept no shortened form of them, and there --text is a real option.
  if [[ "$sub" == "cat-file" ]]; then
    case "$a" in
      --t*|--fi*) echo "git-ro: option '$a' is not allowed in a review" >&2; exit 2 ;;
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
