// The command line.
import { parseArgs } from 'node:util';
import { Exit } from './workspace.mts';

type Flag = { name: string; help: string; value?: string; choices?: string[]; number?: true; default?: string | boolean; repeat?: true };

/** Every option. Without `value`, it is a switch. */
export const flags = (env: NodeJS.ProcessEnv = process.env): Flag[] => [
  { name: 'base', value: 'REF', help: "Base branch or ref. Default: the PR's base, or the remote's default branch." },
  { name: 'review-model', value: 'MODEL', help: 'Model for intent, code and rebuttal calls.' },
  { name: 'judge-model', value: 'MODEL', help: 'Model for judge calls.' },
  { name: 'effort', value: 'LEVEL', choices: ['low', 'medium', 'high', 'xhigh', 'max'], help: 'Effort for all stages.' },
  { name: 'head', value: 'REF', help: 'Review this local branch or ref (commits only) instead of the current checkout.' },
  { name: 'committed-only', help: 'Ignore uncommitted changes in the current checkout.' },
  { name: 'remote', value: 'NAME', default: 'origin', help: 'Git remote. Default: origin.' },
  { name: 'agent', value: 'NAME', default: env.PR_REVIEW_AGENT || 'auto', help: 'CLI for all stages: claude, codex, copilot, opencode, one ' +
    'you configured (see README.md), mock, or auto (the first of those four found on PATH). Default: auto.' },
  { name: 'intent-agent', value: 'NAME', help: 'CLI for the intent reviewer. Default: --agent.' },
  { name: 'code-agent', value: 'NAME', help: 'CLI for the code reviewer. Default: --agent.' },
  { name: 'judge-agent', value: 'NAME', help: 'CLI for the judge. Default: --agent. A different model is recommended.' },
  { name: 'check-agent', value: 'NAME', help: 'Test whether an agent can do its part in a review, and what it is kept from. Makes one short ' +
    'call to it.' },
  { name: 'code-review', value: 'WHICH', choices: ['auto', 'builtin', 'own'], default: env.PR_REVIEW_CODE_REVIEW || 'auto',
    help: "auto: the agent's own code reviewer where that is its default (Claude's /code-review), else the pipeline's. builtin: the agent's " +
      "own whenever it has one (also codex exec review). own: always the pipeline's. A failed one is replaced by the pipeline's. Default: auto." },
  { name: 'only', value: 'REVIEWER', choices: ['intent', 'code', 'external'], help: 'Run only one reviewer. external: no reviewer, only ' +
    'the judge on the review given with --external.' },
  { name: 'no-judge', help: 'With --only intent or --only code: do not judge the findings. The report lists them as not verified and ' +
    'gives no answer.' },
  { name: 'skip-check', value: 'ID', repeat: true, help: 'Leave a check out of this review, by its ID in checks/intent.md or ' +
    'checks/code.md; repeatable. $PR_REVIEW_SKIP_CHECKS adds a comma-separated list.' },
  { name: 'parallel', default: !['', '0', 'false'].includes(env.PR_REVIEW_PARALLEL ?? ''), help: 'Start the intent and code reviewers ' +
    'together: faster, but always pays for the code review. Default: intent first, and the code review is skipped when a confirmed, ' +
    'high-impact scope, broken-premise or violation finding shows the change is wrong, or when the intent review or its judge fails.' },
  { name: 'external', value: 'FILE', help: 'A file with another review to normalize and judge as well.' },
  { name: 'rounds', value: 'N', number: true, choices: ['1', '2'], default: '2', help: '1: judge once. 2: one rebuttal and re-judge round for ' +
    'uncertain findings. Default: 2.' },
  { name: 'judge-batch', value: 'N', number: true, default: env.PR_REVIEW_JUDGE_BATCH || '6', help: 'Findings per judge process. Default: 6.' },
  { name: 'description', value: 'FILE', help: "A description file you wrote, for local changes. Treated as the author's claims." },
  { name: 'timeout', value: 'SECONDS', number: true, default: env.PR_REVIEW_TIMEOUT || '900', help: 'Seconds per agent call. Default: 900.' },
  { name: 'max-time', value: 'SECONDS', number: true, default: env.PR_REVIEW_MAX_TIME || '1800', help: 'Seconds for all agent calls ' +
    'together, with their retries and waits, not counting preparation. When it is used up, running stages are stopped, the rest are ' +
    'not started and the report is incomplete. 0: no limit. Default: 1800.' },
  { name: 'retries', value: 'N', number: true, default: env.PR_REVIEW_RETRIES || '2', help: 'New attempts for an agent call that fails ' +
    'temporarily, such as on a rate limit or a network error. 0 turns this off. Default: 2.' },
  { name: 'max-parts', value: 'N', number: true, default: env.PR_REVIEW_MAX_PARTS || '8', help: 'Most code reviewers a large change is divided ' +
    'between; each one costs a full code review. 1 turns this off. Default: 8.' },
  { name: 'include-generated', help: 'Also review lockfiles and files that the target branch marks linguist-generated.' },
  { name: 'workdir', value: 'DIRECTORY', help: 'Where review workspaces are created. Default: $PR_REVIEW_WORKDIR or the temp directory.' },
  { name: 'keep-snapshots', help: 'Keep the base/, before/ and head/ checkouts in the work directory after the run.' },
  { name: 'prepare-only', help: 'Prepare snapshots and context without starting agents.' },
  { name: 'context-source', value: 'NAME=PATH@REF', repeat: true, help: 'Add an external documentation repository at an explicit revision; ' +
    'repeatable.' },
  { name: 'no-auto-context', help: "Do not add the repositories that the change's description, commits or documents name: neither checkouts " +
    'beside the reviewed repository (or under $PR_REVIEW_CONTEXT_ROOTS) nor temporary clones of same-owner GitHub repositories.' },
  { name: 'post-report', value: 'FILE', help: 'Post a previously presented, explicitly approved report; no new review.' },
  { name: 'approved-head', value: 'SHA', help: 'Exact reviewed head approved for posting with --post-report.' },
  { name: 'allow-incomplete', help: 'With --post-report: post an incomplete report, with its incomplete headline, when that was approved.' },
];

export type Options = {
  target?: string; base?: string; reviewModel?: string; judgeModel?: string; effort?: string; head?: string; committedOnly: boolean;
  remote: string; agent: string; intentAgent?: string; codeAgent?: string; judgeAgent?: string; checkAgent?: string;
  codeReview: 'auto' | 'builtin' | 'own'; only?: 'intent' | 'code' | 'external'; noJudge: boolean; skipCheck: string[]; parallel: boolean; external?: string; rounds: number; judgeBatch: number;
  description?: string; timeout: number; maxTime: number; retries: number; maxParts: number; includeGenerated: boolean; workdir?: string;
  keepSnapshots: boolean; prepareOnly: boolean; contextSource: string[]; noAutoContext: boolean; postReport?: string; approvedHead?: string;
  allowIncomplete: boolean; stageSettings: Record<'review' | 'judge', { model: string | null; effort: string | null }> };

function wrap(text: string, indent: string, width = 100): string {
  let out = '', line = '';
  for (const word of text.split(' ')) {
    if (line && indent.length + line.length + word.length >= width) { out += indent + line + '\n'; line = ''; }
    line += (line && ' ') + word;
  }
  return out + indent + line + '\n';
}

export const help = (): string => 'usage: pr_review.mts [target] [options]\n\n' +
  wrap('Intent-aware review with independent reviewers and a blinded judge, each in a fresh agent process. See README.md.', '') +
  '\n  target\n' + wrap('PR number, #number or URL. Omit to review local changes.', '      ') + flags().map(f =>
    `  --${f.name}${f.value ? ` ${f.choices ? `{${f.choices.join(',')}}` : f.value}` : ''}\n` + wrap(f.help, '      ')).join('');

/** The options, or null when only the help was asked for. */
export function parse(args: string[]): Options | null {
  const known = flags();
  const fail = (message: string): never => { throw new Exit(`${message}\nRun with --help to see the options.`, 2); };
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { help: { type: 'boolean', short: 'h' }, ...Object.fromEntries(known.map(f =>
      [f.name, { type: f.value ? 'string' as const : 'boolean' as const, multiple: f.repeat ?? false }])) } });
  } catch (error) {
    return fail((error as Error).message.split('. ')[0]!);
  }
  if (parsed.values.help) return null;
  if (parsed.positionals.length > 1) fail(`Only one pull request can be reviewed at a time: ${parsed.positionals.join(' ')}`);
  const options: Record<string, unknown> = { target: parsed.positionals[0] };
  for (const f of known) {
    const value = (parsed.values as Record<string, unknown>)[f.name] ?? f.default ?? (f.repeat ? [] : f.value ? undefined : false);
    if (f.choices && value !== undefined && !f.choices.includes(value as string)) fail(`--${f.name} must be one of ${f.choices.join(', ')}`);
    if (f.number && !/^[+-]?\d+$/.test(value as string)) fail(`--${f.name} must be a whole number`);
    options[f.name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase())] = f.number ? Number(value) : value;
  }
  if (options.only === 'external' && !options.external) fail('--only external needs the review to judge: --external FILE');
  if (options.noJudge && options.only !== 'intent' && options.only !== 'code') fail('--no-judge needs --only intent or --only code');
  if (options.noJudge && options.external) fail('--no-judge cannot be used with --external: a review given to be checked needs the judge');
  const stage = (model: unknown) => ({ model: model ?? null, effort: options.effort ?? null });
  options.stageSettings = { review: stage(options.reviewModel), judge: stage(options.judgeModel) };
  return options as Options;
}
