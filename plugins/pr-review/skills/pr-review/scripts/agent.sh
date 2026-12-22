#!/usr/bin/env bash
# The only file that knows how to call each agent CLI. Every call is a new process,
# so every stage starts with an empty context.
#
#   agent.sh prompt <agent> <workdir>  <prompt-file> <output-file>   run one stage from a prompt file
#   agent.sh check  <agent> - - -                                    print what this machine keeps the agent from doing
#   agent.sh review <agent> <repo-dir> <base-ref>    <output-file>   run the CLI's own built-in code review
#
# <agent>: claude, codex, copilot or mock.
# Exit code 3 from "review" means the CLI has no headless built-in review.
#
# Environment overrides (models, permission arguments) are documented in README.md.
#
# Compatible with bash 3.2 (macOS): no mapfile, and empty arrays are expanded with ${a[@]+"${a[@]}"}.

set -euo pipefail

mode="$1"; agent="$2"; dir="$3"; arg="$4"; out="$5"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Read-only shell commands, defined once and translated per CLI below. Git runs only through
# git-ro.sh, which refuses options that write files or run programs (git --output, external diff).
# Deliberately excluded: git itself, rg (--pre runs a program), find (-delete, -exec) and anything
# that writes. Both CLIs deny output redirection such as "cat a > b" under these rules.
GIT_RO=("$here/git-ro.sh")
# The prompts name git-ro.sh as C:/..., while $here is /c/...; permission rules match the text of a command.
if [[ "${OS:-}" == Windows_NT ]]; then
  GIT_RO+=("$(cygpath -m "$here")/git-ro.sh")
fi
READ_ONLY_COMMANDS=("${GIT_RO[@]}" "ls" "cat" "grep" "head" "tail" "wc")

# The GitHub token is for the pipeline, not for a reviewer. Copilot may need it to sign in.
if [[ "$agent" != copilot ]]; then
  unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN
fi

perm=()
note=""
case "$agent" in
  claude)
    # --restricted: files outside the work directory cannot be read, and user and project settings are ignored.
    # --safe-mode and the variables below: no CLAUDE.md, memory, hooks, plugins or skills, neither the user's nor
    # one that the reviewed change brings along. "manual" with prompts "none" denies whatever is not allowed here.
    # --tools leaves out everything else, such as Write, Agent, and ReportFindings, which would replace the JSON
    # answer that the pipeline parses. Bash may run git-ro.sh, and read-only commands inside the work directory.
    perm=(--restricted --safe-mode --no-session-persistence --permission-mode manual --permission-prompts none
          --strict-mcp-config --mcp-config '{"mcpServers":{}}' --disable-slash-commands
          --allowedTools Read Grep Glob)
    # On Linux, Claude Code hides the token from commands with bubblewrap and socat, and cannot run any command when
    # they do not work. Then leave Bash out openly, rather than let commands see the token.
    if [[ "$(uname -s)" == Linux ]] && ! { command -v socat && bwrap --unshare-user --unshare-pid --ro-bind / / true; } > /dev/null 2>&1; then
      note="Claude reviewers cannot read Git history on this machine: bubblewrap and socat are missing or not allowed to run."
      perm+=(--tools "Read,Grep,Glob")
    else
      for c in "${GIT_RO[@]}"; do perm+=("Bash($c:*)"); done
      perm+=(--tools "Read,Grep,Glob,Bash")
    fi
    export CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1
    # Commands the reviewer runs do not get the sign-in token.
    export CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1
    ;;
  codex)
    perm=(--ignore-user-config --ignore-rules --ephemeral -c 'sandbox_mode="read-only"' -c 'approval_policy="never"')
    # Local Windows installations can block prompt reads in the legacy sandbox.
    # MXC keeps the reviewer read-only and remains overridable via PR_REVIEW_CODEX_ARGS.
    if [[ "${OS:-}" == Windows_NT ]]; then
      perm+=(-c 'windows.sandbox="mxc"')
    fi
    ;;
  copilot)
    perm=(--add-dir "$dir" --no-custom-instructions --disable-builtin-mcps)
    for c in "${READ_ONLY_COMMANDS[@]}"; do perm+=(--allow-tool "shell($c)"); done
    perm+=(--deny-tool write)
    ;;
esac

if [[ "$mode" == check ]]; then
  [[ -z "$note" ]] || echo "$note"
  exit 0
fi

upper="$(printf '%s' "$agent" | tr '[:lower:]' '[:upper:]')"
override_var="PR_REVIEW_${upper}_ARGS"
model_var="PR_REVIEW_${upper}_MODEL"
effort_var="PR_REVIEW_${upper}_EFFORT"
if [[ -n "${!override_var:-}" ]]; then
  read -r -a perm <<< "${!override_var}"
fi
# Stage overrides apply to all judge batches/gates and to reviewer rebuttals.
role=REVIEW
[[ "${PR_REVIEW_STAGE:-}" == judge* ]] && role=JUDGE
stage_model_var="PR_REVIEW_${role}_MODEL"
resolved_model="${!stage_model_var:-${!model_var:-}}"
# Model and effort live outside perm, so a PR_REVIEW_*_ARGS override cannot drop them.
tune=()
if [[ -n "$resolved_model" ]]; then
  case "$agent" in
    codex) tune=(-m "$resolved_model") ;;
    *)     tune=(--model "$resolved_model") ;;
  esac
fi
effort="${PR_REVIEW_EFFORT:-${!effort_var:-}}"
[[ -z "$effort" && "$agent" == codex ]] && effort=high
if [[ -n "$effort" ]]; then
  [[ "$effort" =~ ^[a-z]+$ ]] || { echo "Invalid $effort_var: $effort" >&2; exit 2; }
  case "$agent" in
    claude)  tune+=(--effort "$effort") ;;
    codex)   tune+=(-c "model_reasoning_effort=\"$effort\"") ;;
    copilot) tune+=(--reasoning-effort "$effort") ;;
  esac
fi

require() {
  command -v "$1" > /dev/null || { echo "$1 CLI not found on PATH" >&2; exit 127; }
}

cd "$dir"
exec < /dev/null  # the prompt is an argument; a CLI must not wait for more input

case "$mode:$agent" in
  prompt:claude)
    require claude
    claude -p "Read the file $arg and follow its instructions exactly." --output-format text \
      ${perm[@]+"${perm[@]}"} ${tune[@]+"${tune[@]}"} > "$out"
    ;;
  prompt:codex)
    require codex
    codex exec --skip-git-repo-check -C "$dir" ${perm[@]+"${perm[@]}"} ${tune[@]+"${tune[@]}"} \
      --output-last-message "$out" "Read the file $arg and follow its instructions exactly." > "$out.log" 2>&1
    [[ -s "$out" ]] || cp "$out.log" "$out"
    ;;
  prompt:copilot)
    require copilot
    # --silent: only the agent's answer, without the tool transcript and usage stats.
    copilot -p "Read the file $arg and follow its instructions exactly." --silent \
      ${perm[@]+"${perm[@]}"} ${tune[@]+"${tune[@]}"} > "$out"
    ;;
  prompt:mock)
    "${PR_REVIEW_PYTHON:-python3}" "$here/mock_agent.py" "$arg" > "$out"
    ;;

  review:claude)
    # PR-oriented plugin, not a validated local snapshot adapter.
    exit 3
    ;;
  review:codex)
    require codex
    codex exec review --base "$arg" ${perm[@]+"${perm[@]}"} ${tune[@]+"${tune[@]}"} > "$out" 2> "$out.log"
    ;;
  review:mock)
    printf 'Built-in review (mock)\n\n- src/app.py:2 [P1] Slicing drops one element too many when the list is short.\n' > "$out"
    ;;
  review:*)
    exit 3
    ;;

  *)
    echo "Usage: agent.sh prompt|review claude|codex|copilot|mock <dir> <arg> <output-file>" >&2
    exit 2
    ;;
esac

[[ -s "$out" ]] || { echo "$agent produced no output" >&2; exit 1; }
