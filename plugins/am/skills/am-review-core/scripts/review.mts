// The review itself: which stages run, in which order, and what the command as a whole does.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as agents from './agents.mts';
import { check } from './check_agent.mts';
import { skipped } from './checks.mts';
import { intentStop, judge, matchProblems, normalizeFinding, rebuttal, settle, wrongChange, type Finding } from './findings.mts';
import { help, parse, type Options } from './options.mts';
import { prepare, refreshHead } from './prepare.mts';
import { Stopped, stopOnSignals } from './processes.mts';
import { fileCoverage, synthesize, type Results } from './report.mts';
import { Runner, all, pool } from './runner.mts';
import { length, read, sorted, write } from './text.mts';
import { Exit, Workspace, git, log, output, type Json } from './workspace.mts';

/** Code reviewers of a large change running at once. */
const PARALLEL_PARTS = 4;
const OWN = 'pipeline code-reviewer prompt';

// ------------------------------------------------------------------ the code review

/**
 * The code review: by the agent's own reviewer where it has one, else with the pipeline's prompt.
 *
 * choice: "auto" uses the agent's own reviewer when its configuration makes that the default, "builtin" whenever it
 * has one, and "own" never.
 */
async function codeStage(runner: Runner, agent: string, choice: Options['codeReview']): Promise<Json | null> {
  const { ws } = runner, configured = agents.load(agent).code_review;
  let native = configured?.label ? configured : undefined;
  if (choice === 'builtin' && !native) ws.warnings.push(`${agent} has no code reviewer of its own; used the pipeline's.`);
  // Replaced permission arguments may leave out what the agent's own reviewer needs.
  if (choice === 'own' || choice === 'auto' && (!native?.default || agents.variable(agent, 'ARGS'))) native = undefined;
  if (native?.run) {
    const data = await reviewCommand(runner, agent, native.label);
    if (data) {
      ws.codeMode = native.label;
      ws.filesUnstated = true;
      return data;
    }
    ws.warnings.push(`No result from ${native.label}; used the pipeline's own code reviewer.`);
    delete runner.stages.code; // the review below replaces the failed conversion, whatever its stages are called
    native = undefined;
  }
  ws.codeMode = native?.label ?? OWN;
  if (ws.partNote) ws.warnings.push(ws.partNote);
  if (ws.partGap) ws.contextGaps.push(ws.partGap);

  const reviewPart = async (part: number): Promise<Json | null> => {
    const stage = part ? `code-p${part}` : 'code';
    if (native) {
      const data = await runner.call(agent, stage, runner.prompt(agent, 'skill-review.md', stage, undefined, part), 'findings', 'skill');
      if (data) return data;
      for (const folder of ['prompts', 'out']) { // keep the failed attempt; the review below uses the same names
        const full = path.join(ws.dir, folder);
        for (const file of fs.readdirSync(full).filter(f => f.startsWith(stage + '.'))) {
          fs.renameSync(path.join(full, file), path.join(full, `skill-${file}`));
        }
      }
      ws.codeMode = `${native.label}, and the ${OWN} where that failed`;
      ws.warnings.push(`No result from ${native.label} (${stage}); used the pipeline's own code reviewer.`);
    }
    return runner.call(agent, stage, runner.prompt(agent, 'code-reviewer.md', stage, undefined, part), 'findings');
  };
  if (ws.parts.length < 2) return reviewPart(0);
  return mergeParts(ws, await pool(ws.parts.map((_, i) => i + 1), PARALLEL_PARTS, reviewPart));
}

/** One code review from the parts' answers. A failed part leaves its files unaccounted for, so it cannot be missed. */
export function mergeParts(ws: Workspace, answers: (Json | null)[]): Json | null {
  const done = answers.flatMap((data, i) => data ? [{ number: i + 1, data }] : []);
  if (!done.length) return null;
  const merged = { findings: [] as Json[], coverage: [] as Json[], sources: [] as unknown[], files_read: [] as string[],
    files_not_read: [] as Json[], missing_context: [] as unknown[], not_checked: [] as unknown[],
    summary: done.map(({ number, data }) => `Part ${number}: ${data.summary}`).join('\n') };
  for (const { number, data } of done) {
    const part = ws.parts[number - 1]!, covered = new Set(data.coverage.map((entry: Json) => entry.check));
    ws.incomplete.push(...[...part.checks, 'cross-artifact'].filter(name => !covered.has(name))
      .map(name => `code part ${number}: No coverage result for ${name}`));
    merged.findings.push(...data.findings.map((f: Json) => ({ ...f, id: `P${number}-${f.id}`, part: number })));
    merged.coverage.push(...data.coverage.map((entry: Json) => ({ ...entry, reason: `part ${number}: ${entry.reason}` })));
    // Only its own files: a reviewer cannot vouch for a file that belongs to another part.
    const seen = fileCoverage(part.files, data);
    merged.files_read.push(...seen.read);
    merged.files_not_read.push(...seen.not_read);
    for (const key of ['sources', 'missing_context', 'not_checked'] as const) {
      for (const item of data[key]) if (!merged[key].some(other => isDeepStrictEqual(other, item))) merged[key].push(item);
    }
  }
  return merged;
}

/** The agent's own review command, whose free text a second call converts into findings. */
async function reviewCommand(runner: Runner, agent: string, label: string): Promise<Json | null> {
  const { ws } = runner, raw = path.join(ws.dir, 'meta', 'builtin-review.txt');
  runner.status(`code: running ${label}`);
  if (!await runner.runAgent('code (built-in)', 'review', agent, path.join(ws.dir, 'head'), ws.baseSha, raw)) return null;
  return runner.call(agent, 'code', runner.prompt(agent, 'normalize.md', 'code', raw), 'findings');
}

// ------------------------------------------------------------------ the whole review

/** The agent to use for --agent. A wrong name or configuration is reported before anything is started. */
function resolveAgent(name: string): string {
  if (name !== 'auto') return agents.load(name).name;
  const found = agents.AUTO.find(agents.installed);
  if (!found) throw new Exit(`No agent CLI (${agents.AUTO.join(', ')}) found on PATH. Install one, or use --agent mock to test.`);
  return found;
}

/** Report a wrong or missing agent now, not after minutes of preparation and review. */
function checkAgents(options: Options): void {
  options.agent = resolveAgent(options.agent);
  if (options.only && options.only !== 'code') options.codeAgent = undefined; // an agent that is not used need not be there
  if (options.only && options.only !== 'intent') options.intentAgent = undefined;
  if (options.noJudge) options.judgeAgent = undefined;
  for (const name of new Set([options.agent, options.intentAgent, options.codeAgent, options.judgeAgent])) {
    if (!name) continue;
    agents.tuning(agents.load(name), 'review');
    agents.requireProgram(name);
  }
}

/** Built-in reviewers change between CLI versions, so record them for comparing runs. */
async function cliVersions(names: string[]): Promise<Record<string, string>> {
  const known = names.filter(name => name !== 'mock' && agents.installed(name));
  return Object.fromEntries(await all(known.map(async name => [name, (await agents.version(name)).slice(0, 80)] as const)));
}

/** Run the stages and write the report. Gives the exit code. */
async function review(ws: Workspace, options: Options): Promise<number> {
  const started = performance.now(), runner = new Runner(ws, options.timeout, Math.max(0, options.retries), Math.max(0, options.maxTime));
  const warn = (warnings: string[]) => { for (const w of warnings) runner.status(`warning: ${w}`); };
  warn(ws.warnings);

  const reviewers: Record<string, string> = {};
  if (!options.only || options.only === 'intent') reviewers.intent = options.intentAgent || options.agent;
  if (!options.only || options.only === 'code') reviewers.code = options.codeAgent || options.agent;
  const judging = options.judgeAgent || options.agent;
  const used = sorted(new Set([...Object.values(reviewers), ...options.noJudge ? [] : [judging], ...options.external ? [options.agent] : []]));
  ws.versions = await cliVersions(used);
  const notes = used.flatMap(agents.notes);
  ws.warnings.push(...notes);
  warn(notes);

  const batch = Math.max(1, options.judgeBatch), results: Results = {}, findings: Finding[] = [];
  const collect = (stage: string, data: Json | null): void => {
    results[stage] = data;
    findings.push(...(data?.findings ?? []).map((raw: Json, i: number) => normalizeFinding(raw, stage, reviewers[stage] ?? options.agent, i + 1)));
  };
  const intent = () => runner.call(reviewers.intent!, 'intent', runner.prompt(reviewers.intent!, 'intent-reviewer.md', 'intent'), 'findings');

  let stopped = false;
  if (!options.parallel && reviewers.intent && reviewers.code) {
    // Intent first (the default, to save tokens): judge only the findings that say the change itself
    // is wrong. The code review runs only when the intent review went well; see intentStop().
    collect('intent', await intent());
    const candidates = findings.filter(wrongChange);
    if (candidates.length) {
      runner.status(`intent first: judging ${candidates.length} finding(s) that may mean the change is wrong`);
      await judge(runner, judging, candidates, 1, batch, true);
    }
    const { gate, reason } = intentStop(Boolean(results.intent), candidates);
    for (const f of gate) f.gated = true;
    if (reason) {
      stopped = true;
      runner.status(`intent first: code review skipped (${reason})`);
      ws.incomplete.push(`Code review skipped: ${reason} (or use --parallel to always run the code review)`);
      if (options.external) {
        ws.incomplete.push(`External review not judged: ${options.external} was skipped together with the code review`);
      }
      delete reviewers.code;
    }
  }

  const running: [stage: string, answer: Promise<Json | null>][] = [];
  if (reviewers.intent && !('intent' in results)) running.push(['intent', intent()]);
  if (reviewers.code) running.push(['code', codeStage(runner, reviewers.code, options.codeReview)]);
  if (options.external && !stopped) {
    running.push(['external', (async () => {
      const input = write(path.join(ws.dir, 'meta', 'external-review.txt'), read(options.external!));
      return runner.call(options.agent, 'external', runner.prompt(options.agent, 'normalize.md', 'external', input), 'findings');
    })()]);
  }
  const answers = await all(running.map(([, answer]) => answer));
  for (const [i, [stage]] of running.entries()) collect(stage, answers[i]!);
  runner.status(`collected ${findings.length} candidate finding(s)`);

  if (!options.noJudge) {
    await judge(runner, judging, findings.filter(f => f.status === 'unjudged'), 1, batch);
    if (options.rounds === 2) {
      const again = await rebuttal(runner, reviewers, findings);
      if (again.length) await judge(runner, judging, again, 2, batch);
    }
    // Confirmed questions and decisions are investigated before any goes to the author.
    await settle(runner, judging, findings);
    await matchProblems(runner, judging, findings);
  }

  await refreshHead(ws);
  ws.elapsedSeconds = Math.round((performance.now() - started) / 10) / 100;
  const taking = { ...reviewers, ...options.external && !stopped ? { external: options.agent } : {}, ...options.noJudge ? {} : { judge: judging } };
  const report = synthesize(runner, options, taking, results, findings);
  runner.status('report written');
  console.log(`REPORT ${report}`);
  if (!Object.values(results).some(Boolean)) return 1; // nothing was reviewed: a failed run, not a partial review
  return ws.incomplete.length ? 2 : 0;
}

/** Post a report that the user has seen and approved. */
async function post(ws: Workspace, options: Options): Promise<void> {
  const report = path.resolve(options.postReport!), data = JSON.parse(read(path.join(path.dirname(report), 'final.json')));
  if (!options.approvedHead || data.head !== options.approvedHead || !data.pr) {
    throw new Exit('Posting needs a PR report and --approved-head matching the approved report.');
  }
  if (createHash('sha256').update(fs.readFileSync(report)).digest('hex') !== data.report_sha256) {
    throw new Exit('Report changed since review; present and approve the revised report first.');
  }
  if (!data.complete && !options.allowIncomplete) {
    throw new Exit('Review is incomplete. Rerun it, or post it with its incomplete headline using --allow-incomplete if the user approved ' +
      'posting an incomplete report.');
  }
  ws.repo = path.resolve((await git(process.cwd(), 'rev-parse', '--show-toplevel')).trim());
  ws.pr = data.pr as Json;
  ws.headSha = data.head;
  const number = String(ws.pr.number), actual = JSON.parse(await output(['gh', 'pr', 'view', number, '--json', 'url'], ws.repo));
  if (actual.url !== ws.pr.url) throw new Exit('Report belongs to another repository.');
  await refreshHead(ws);
  if (ws.incomplete.length) throw new Exit(ws.incomplete.join('; '));
  if (length(read(report)) > 60_000) throw new Exit('Report exceeds GitHub comment limit; prepare a shorter report for approval.');
  await output(['gh', 'pr', 'review', number, '--comment', '--body-file', report], ws.repo);
}

/** Do what the command line asks for, and give the exit code. */
async function start(ws: Workspace, options: Options): Promise<{ code: number; status: string }> {
  if (options.reviewModel) process.env.PR_REVIEW_REVIEW_MODEL = options.reviewModel;
  if (options.judgeModel) process.env.PR_REVIEW_JUDGE_MODEL = options.judgeModel;
  if (options.effort) process.env.PR_REVIEW_EFFORT = options.effort;
  if (options.postReport) {
    await post(ws, options);
    return { code: 0, status: '' };
  }
  if (options.checkAgent) return { code: await check(options.checkAgent), status: '' };
  if (!options.prepareOnly) checkAgents(options);
  ws.skippedChecks = skipped([...options.skipCheck, process.env.PR_REVIEW_SKIP_CHECKS ?? '']);
  if (options.external) read(options.external); // a wrong path is an error now, not after the reviews
  await prepare(ws, options);
  if (options.prepareOnly) return { code: 0, status: 'PREPARED' };
  const code = await review(ws, options);
  return { code, status: code === 0 ? 'FINISHED' : code === 1 ? 'FAILED: no reviewer gave a result; the lines above say why'
    : 'INCOMPLETE: see report.md' };
}

export async function main(args: string[]): Promise<number> {
  stopOnSignals();
  const ws = new Workspace();
  let options: Options | null = null, status = 'FAILED', code = 1;
  try {
    options = parse(args);
    if (!options) {
      console.log(help());
      return 0;
    }
    ({ code, status } = await start(ws, options));
  } catch (error) {
    if (error instanceof Exit) {
      code = error.code;
      console.error(error.message);
    } else if (error instanceof Stopped) {
      log(error.message);
    } else {
      status = `FAILED: ${error instanceof Error ? error.message : error}`.split('\n')[0]!;
      console.error(error instanceof agents.AgentError ? error.message : error);
    }
  } finally {
    if (ws.dir) {
      const left = status === 'PREPARED' || options?.keepSnapshots ? [] : ws.cleanup();
      const warnings = left.map(copy => `warning: could not delete snapshot ${copy}; delete it yourself`);
      warnings.forEach(log);
      fs.appendFileSync(path.join(ws.dir, 'status.txt'), [...warnings, status].map(line => line + '\n').join(''));
    }
  }
  return code;
}
