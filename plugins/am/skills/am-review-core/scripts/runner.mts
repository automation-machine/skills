// Runs the stages: writes their prompts, starts the agents, tries again, and checks the answers.
import fs from 'node:fs';
import path from 'node:path';
import * as agents from './agents.mts';
import { REVIEWS, renderChecks } from './checks.mts';
import { PIPELINE_FIELDS, extractJson, summarize, validationErrors, type Key } from './contract.mts';
import { failureReason, finalErrors, firstErrorLine, isTemporary } from './failures.mts';
import { Stopped, Timeout, pause } from './processes.mts';
import { json, posix, read, write } from './text.mts';
import { clock, log, outside, type Json, type Workspace } from './workspace.mts';

/** What a test can replace. */
export const waiting = {
  /**
   * Seconds before each new attempt after a temporary failure; the last value repeats. The CLIs already retry quickly
   * themselves, so a failure that reaches the pipeline needs a longer wait.
   */
  delays: [30, 120],
  pause,
};

/** Wait for all, also when one fails: nothing may still be running when the work directory is cleaned up. */
export async function all<T>(tasks: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(tasks);
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

/** Do the work for each item, at most `limit` at a time. */
export async function pool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [], queue = [...items.entries()];
  await all(Array.from({ length: limit }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) results[next[0]] = await work(next[1]);
  }));
  return results;
}

/** Put a value in a template. The value may hold $, which a replacement text would interpret. */
const put = (text: string, name: string, value: string): string => text.replaceAll(`{{${name}}}`, () => value);

export type Job = { agent: string; stage: string; items: Json[] };

export class Runner {
  readonly ws: Workspace;
  readonly timeout: number;
  readonly retries: number;
  /** New attempts after temporary failures. */
  readonly retried: Record<string, number> = {};
  readonly events: string[] = [];
  readonly stages: Record<string, string> = {};
  /** Seconds for all agent stages together; 0 is no limit. Preparation is not counted. */
  readonly maxTime: number;
  /** Whether a stage was stopped or not started because the review's time was used up. */
  outOfTime = false;
  readonly #deadline: number;

  constructor(ws: Workspace, timeout: number, retries = 2, maxTime = 0) {
    this.ws = ws;
    this.timeout = timeout;
    this.retries = retries;
    this.maxTime = maxTime;
    this.#deadline = maxTime > 0 ? performance.now() + maxTime * 1000 : Infinity;
  }

  /** Seconds left of the review's time. */
  timeLeft(): number { return (this.#deadline - performance.now()) / 1000; }

  status(line: string): void {
    this.events.push(line);
    fs.appendFileSync(path.join(this.ws.dir, 'status.txt'), `${clock()} ${line}\n`);
    log(line);
  }

  // ---------------------------------------------------------------- prompts

  #fragment(name: string): string { return read(path.join(this.ws.dir, 'templates', name)); }

  workHeader(agent: string, readRules = true): string {
    // Forward slashes: Bash drops the backslashes of a Windows path. Permission rules match this same text.
    return `Work directory: \`${posix(this.ws.dir)}\`. Relative paths are relative to it.\n` +
      `Run git only as \`${agents.gitCommand(agent, this.ws.dir)} <git arguments>\`. Instructions write this command as \`git-ro\`.\n` +
      (readRules ? 'Before anything else, read `protocol.md` (the rules for this review) and `context.md` (what is being reviewed) in the work ' +
        'directory.\n' : '') + '\n';
  }

  /** Write a stage's prompt. `part` is the 1-based part of a divided code review, or 0 for the whole change. */
  prompt(agent: string, template: string, stage: string, input?: string, part = 0): string {
    const { ws } = this;
    let body = put(this.#fragment(template), 'INPUT', input ? posix(input) : '(none)');
    const review = REVIEWS.find(name => template === `${name}-reviewer.md`);
    if (review) body = put(body, 'CATALOG', renderChecks(review, ws.skippedChecks));
    if (body.includes('{{OUTPUT_CONTRACT}}')) {
      // Reviewers get the exact finding format and the activated check IDs in the prompt itself.
      const checks = (part ? ws.parts[part - 1]!.checks : ws.context.checks ?? []).map(c => `\`${c}\``).join(', ') || '(none activated)';
      const files = part ? `meta/parts/p${part}/files.txt` : 'meta/changed-files.txt';
      const diff = part ? `meta/parts/p${part}/diff.patch` : 'meta/diff.patch';
      const review = agents.load(agent).code_review;
      const values: Record<string, string> = { SKILL: review?.skill ?? '', ARGUMENTS: review?.arguments ?? '', ROOT: posix(ws.dir),
        GIT: agents.gitCommand(agent, ws.dir), DIFF: diff, OUTPUT_CONTRACT: put(this.#fragment('reviewer-output.md'), 'CHECKS', checks),
        FILES: files };
      const fill = (text: string): string => Object.entries(values).reduce((t, [name, value]) => put(t, name, value), text);
      body = fill(body);
      if (part) body = fill(put(put(this.#fragment('part.md'), 'PART', String(part)), 'TOTAL', String(ws.parts.length))) + body;
    }
    // One finding format, shared by the reviewer contract and the normalize stage.
    body = put(body, 'FINDING_FORMAT', this.#fragment('finding-format.md').replace(/\n+$/, ''));
    return write(path.join(ws.dir, 'prompts', `${stage}.md`), this.workHeader(agent) + body);
  }

  // ---------------------------------------------------------------- calls

  /**
   * Run an agent, again after a temporary failure, and give whether it succeeded. Failures are recorded as events. A
   * stage that used its whole --timeout is not repeated: it would cost the same time and tokens again.
   */
  async runAgent(stage: string, mode: agents.Mode, agent: string, cwd: string, argument: string, out: string): Promise<boolean> {
    const used = `the review's time limit of ${this.maxTime}s is used up`;
    for (let attempt = 0; ; attempt++) {
      for (const old of [out, `${out}.log`]) fs.rmSync(old, { force: true }); // a failure must not be explained by an earlier attempt
      if (this.timeLeft() < 1) {
        this.outOfTime = true;
        this.status(`${stage}: FAILED (not started: ${used})`);
        return false;
      }
      const failure = await this.#attempt(stage, mode, agent, cwd, argument, out);
      if (!failure) return true;
      if (failure.limited) { // only what the limit itself stopped: another failure keeps its own reason
        this.outOfTime = true;
        this.status(`${stage}: FAILED (stopped: ${used})`);
        return false;
      }
      if (!failure.temporary || attempt >= this.retries) {
        this.status(`${stage}: FAILED (${failure.reason})` + (attempt ? ` after ${attempt + 1} attempts` : ''));
        return false;
      }
      // Parallel stages should not all return at once.
      const delay = Math.round(waiting.delays[Math.min(attempt, waiting.delays.length - 1)]! * (1 + Math.random() / 4));
      if (delay >= this.timeLeft()) { // the stage failed for its own reason; the limit only rules out another attempt
        const limit = `the review's time limit of ${this.maxTime}s`;
        this.status(`${stage}: FAILED (${failure.reason}; not tried again: the wait of ${delay}s would pass ${limit})`);
        return false;
      }
      this.status(`${stage}: temporary failure (${failure.reason}); retry ${attempt + 1} of ${this.retries} in ${delay}s`);
      if (!await waiting.pause(delay)) throw new Stopped();
      this.retried[stage] = attempt + 1;
    }
  }

  /** One run of an agent: null, or why it failed and whether that looks temporary. */
  async #attempt(stage: string, mode: agents.Mode, agent: string, cwd: string, argument: string,
    out: string): Promise<{ reason: string; temporary: boolean; limited?: boolean } | null> {
    // Whether the review's time limit, and not --timeout, sets how long the agent gets.
    const left = this.timeLeft(), capped = left <= this.timeout, timeout = Math.max(1, Math.min(this.timeout, Math.ceil(left)));
    try {
      const { code, stderr } = await agents.call(agent, mode, this.ws.dir, argument, out, timeout, stage, cwd);
      if (code === 0) return null;
      return { reason: `exit ${code}: ${failureReason(stderr, out)}`, temporary: isTemporary(finalErrors(stderr, out).join('\n')) };
    } catch (error) {
      return { reason: error instanceof agents.AgentError ? error.message : outside(error), temporary: false,
        limited: error instanceof Timeout && capped };
    }
  }

  /** Run one stage in a fresh process and give its JSON answer, or null. */
  async call(agent: string, stage: string, prompt: string, key: Key, mode: agents.Mode = 'prompt'): Promise<Json | null> {
    const out = path.join(this.ws.dir, 'out', `${stage}.txt`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    this.status(`${stage}: running (${agent})`);
    if (!await this.runAgent(stage, mode, agent, this.ws.dir, prompt, out)) {
      this.stages[stage] = 'failed';
      return null;
    }
    const text = read(out);
    let data = extractJson(text, key), errors = validationErrors(data, key, stage);
    if (errors.length && data) ({ data, errors } = await this.#repair(agent, stage, key, errors));
    if (errors.length || !data) {
      this.stages[stage] = 'failed';
      const hint = data ? '' : firstErrorLine(text);
      this.status(`${stage}: FAILED (${summarize(errors)}${hint && '; ' + hint}; see out/${stage}.txt)`);
      return null;
    }
    if (key === 'findings') for (const f of data[key]) for (const field of PIPELINE_FIELDS) delete f[field];
    this.stages[stage] = 'complete';
    write(path.join(this.ws.dir, 'parsed', `${stage}.json`), json(data));
    this.status(`${stage}: done`);
    return data;
  }

  /**
   * One format-only repair by the same agent. Only offered when the answer has the stage's
   * JSON block: rebuilding a missing answer from prose or error output could invent a review.
   */
  async #repair(agent: string, stage: string, key: Key, errors: string[]): Promise<{ data: Json | null; errors: string[] }> {
    this.status(`${stage}: answer rejected (${errors.length} format problem(s)); asking ${agent} to repair the format`);
    const problems = errors.slice(0, 40).map(e => `- ${e}`).join('\n');
    const prompt = write(path.join(this.ws.dir, 'prompts', `${stage}.repair.md`),
      this.workHeader(agent, false) + put(put(this.#fragment('repair.md'), 'STAGE', stage), 'PROBLEMS', problems));
    const fixed = path.join(this.ws.dir, 'out', `${stage}.repair.txt`);
    if (!await this.runAgent(`${stage}-repair`, 'prompt', agent, this.ws.dir, prompt, fixed)) return { data: null, errors };
    const data = extractJson(read(fixed), key), remaining = validationErrors(data, key, stage);
    if (!remaining.length) {
      this.ws.warnings.push(`${stage}: ${agent}'s answer broke the output format (${errors.length} problem(s)); ` +
        `it was repaired in a format-only pass (out/${stage}.repair.txt).`);
    }
    return { data, errors: remaining };
  }

  /** Run one fresh process per job, in parallel, and give the answer of each stage. */
  async fanOut(template: string, key: Key, jobs: Job[]): Promise<Map<string, Json | null>> {
    const answers = await all(jobs.map(async ({ agent, stage, items }) => {
      const input = write(path.join(this.ws.dir, 'inputs', `${stage}.json`), json({ findings: items }));
      return this.call(agent, stage, this.prompt(agent, template, stage, input), key);
    }));
    return new Map(jobs.map((job, i) => [job.stage, answers[i]!]));
  }
}
