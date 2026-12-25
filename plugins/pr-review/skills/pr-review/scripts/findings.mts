// What happens to a finding: the judge, the rebuttal, the merge policy, and collapsing what was reported twice.
import { createHash } from 'node:crypto';
import { DECISION_TYPES, IMPACTS, ORIGINS, TYPES, VERDICTS, isObject } from './contract.mts';
import type { Runner } from './runner.mts';
import type { Json } from './workspace.mts';

/** An agent's finding, with what the pipeline knows about it. */
export type Finding = Json & { uid: string; stage: string; agent: string; type: string; impact: string; origin: string;
  needs_decision: boolean; status: string; history: string[]; disposition?: Disposition | null };

const PUBLIC_FIELDS = ['lens', 'type', 'impact', 'origin', 'file', 'line_start', 'line_end', 'claim', 'evidence', 'source', 'needs_decision',
  'resolution', 'decision'];

export type Disposition = 'decision-needed' | 'blocking' | 'should-fix' | 'optional' | 'noted' | 'settled';
/** In report order. */
export const DISPOSITIONS: Disposition[] = ['decision-needed', 'blocking', 'should-fix', 'optional', 'noted', 'settled'];

const serious = (f: Json): boolean => f.impact === 'high' || f.impact === 'critical';

export function normalizeFinding(raw: Json, stage: string, agent: string, index: number): Finding {
  const pick = (field: string, allowed: string[], otherwise: string): string => {
    const value = String(raw[field] ?? '').toLowerCase();
    return allowed.includes(value) ? value : otherwise;
  };
  return { ...raw, uid: `${stage}:${raw.id || index}`, stage, agent, type: pick('type', TYPES, 'question'),
    impact: pick('impact', IMPACTS, 'low'), origin: pick('origin', ORIGINS, 'introduced'), needs_decision: Boolean(raw.needs_decision),
    source: raw.source || {}, status: 'unjudged', history: [] };
}

/** The view of a finding another stage gets: no reviewer identity, a fresh ID. */
export const blind = (f: Json, id: string, extra: Json = {}): Json =>
  ({ id, ...Object.fromEntries(PUBLIC_FIELDS.map(field => [field, f[field] ?? null])), ...extra });

/** An order that says nothing about who wrote a finding, and that is the same each time for the same change. */
export function shuffled(findings: Finding[], seed: string): Finding[] {
  const key = (f: Finding): string => createHash('sha256').update(`${seed} ${f.uid}`).digest('hex');
  return findings.map(f => ({ f, key: key(f) })).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0).map(({ f }) => f);
}

const numbered = (letter: string, findings: Finding[]): Map<string, Finding> => new Map(findings.map((f, i) => [`${letter}${i + 1}`, f]));
const sameKeys = (a: Map<string, unknown>, b: Map<string, unknown>): boolean => a.size === b.size && [...a.keys()].every(key => b.has(key));
const byId = (items: Json[]): Map<string, Json> => new Map(items.map(item => [String(item.id), item]));

/** Shuffle, blind and batch findings; one fresh judge per batch; record verdicts. */
export async function judge(runner: Runner, agent: string, findings: Finding[], round: number, batch: number, gate = false): Promise<void> {
  const label = gate ? 'intent gate' : `judge round ${round}`, prefix = gate ? 'judge-gate' : `judge-r${round}`;
  const order = shuffled(findings, runner.ws.headSha + prefix), given = new Map<string, Map<string, Finding>>();
  for (let start = 0; start < order.length; start += batch) {
    given.set(`${prefix}-b${start / batch + 1}`, numbered('J', order.slice(start, start + batch)));
  }
  const answers = await runner.fanOut('judge.md', 'verdicts', [...given].map(([stage, ids]) =>
    ({ agent, stage, items: [...ids].map(([id, f]) => blind(f, id)) })));
  for (const [stage, data] of answers) {
    const ids = given.get(stage)!, verdicts = byId(data?.verdicts ?? []);
    if (!sameKeys(verdicts, ids)) runner.stages[stage] = 'failed';
    for (const [id, f] of ids) {
      const v = verdicts.get(id);
      if (!v) {
        Object.assign(f, { status: 'uncertain', judge_failed: true,
          judge_reason: data ? 'The judge returned no verdict.' : `Not verified: ${stage} failed.` });
        f.history.push(`${label}: no verdict`);
        continue;
      }
      Object.assign(f, { judge_failed: false, status: VERDICTS.includes(v.verdict) ? v.verdict : 'uncertain',
        judge_reason: v.reason ?? null, how_verified: v.how_verified ?? null, missing_evidence: v.missing_evidence ?? null });
      for (const [field, allowed] of [['impact', IMPACTS], ['origin', ORIGINS]] as const) {
        const value = String(v[field] ?? '').toLowerCase();
        if (allowed.includes(value) && value !== f[field]) {
          f.history.push(`${field} ${f[field]} -> ${value} (${label})`);
          f[field] = value;
        }
      }
      f.history.push(`${label}: ${f.status}`);
    }
  }
}

/** One chance per reviewer to add the evidence the judge asked for, or withdraw. Gives the findings to judge again. */
export async function rebuttal(runner: Runner, reviewers: Record<string, string>, findings: Finding[]): Promise<Finding[]> {
  const groups = Map.groupBy(findings.filter(f => f.status === 'uncertain' && !f.judge_failed && Object.hasOwn(reviewers, f.stage)), f => f.stage);
  const given = new Map([...groups].map(([name, group]) => [`rebuttal-${name}`, { agent: reviewers[name]!, ids: numbered('R', group) }]));
  const answers = await runner.fanOut('rebuttal.md', 'responses', [...given].map(([stage, { agent, ids }]) => ({ agent, stage,
    items: [...ids].map(([id, f]) => blind(f, id, { judge_reason: f.judge_reason ?? null, missing_evidence: f.missing_evidence ?? null })) })));
  const again: Finding[] = [];
  for (const [stage, data] of answers) {
    const { ids } = given.get(stage)!, responses: Json[] = data?.responses ?? [];
    if (data && !sameKeys(byId(responses), ids)) runner.stages[stage] = 'failed';
    for (const r of responses) {
      const f = ids.get(String(r.id));
      if (!f) continue;
      if (r.action === 'withdraw') {
        Object.assign(f, { status: 'withdrawn', withdraw_reason: r.evidence ?? null });
        f.history.push('rebuttal: withdrawn');
      } else if (r.evidence) {
        f.evidence = `${f.evidence ?? ''}\n\nAdditional evidence (rebuttal): ${r.evidence}`;
        f.history.push('rebuttal: evidence added');
        again.push(f);
      }
    }
  }
  return again;
}

// ------------------------------------------------------------------ open questions

/**
 * Confirmed questions and decisions: one fresh agent settles those that the available information answers, so that
 * only the rest go to the author. A question without a valid answer stays open.
 */
export async function settle(runner: Runner, agent: string, findings: Finding[]): Promise<void> {
  const open = findings.filter(f => disposition(f) === 'decision-needed');
  if (!open.length) return;
  const stage = 'judge-settle', ids = numbered('S', open); // agents.mts gives judge* stages the judge's model
  const data = (await runner.fanOut('settle.md', 'settlements', [{ agent, stage,
    items: [...ids].map(([id, f]) => blind(f, id, { judge_reason: f.judge_reason ?? null })) }])).get(stage);
  const answers = byId(data?.settlements ?? []);
  if (data && !sameKeys(answers, ids)) runner.stages[stage] = 'failed';
  for (const [id, f] of ids) {
    const a = answers.get(id);
    if (!a) {
      f.history.push('settle: no answer');
    } else if (a.outcome === 'ask-author') {
      f.settlement = { outcome: 'ask-author', missing: a.missing };
      f.history.push('settle: ask the author');
    } else {
      const options = isObject(f.decision) && Array.isArray(f.decision.options) ? f.decision.options.length : 0;
      f.settled = a.change_needed ? 'change' : 'no-change';
      f.settlement = { outcome: 'settled', option: a.option >= 1 && a.option <= options ? a.option : null, answer: a.answer,
        evidence: a.evidence, resolution: a.change_needed ? a.resolution : null };
      f.history.push(`settle: settled, ${a.change_needed ? 'change needed' : 'no change needed'}`);
    }
  }
}

// ------------------------------------------------------------------ the merge policy

/** Derived from verification, type, origin and impact, never judged by a model. */
export function disposition(f: Pick<Finding, 'status' | 'type' | 'needs_decision' | 'origin' | 'impact'> & { settled?: string | null }): Disposition | null {
  if (f.status === 'refuted' || f.status === 'withdrawn') return null;
  if (f.status !== 'confirmed') return 'noted';
  if (f.needs_decision || DECISION_TYPES.includes(f.type)) {
    // A question that the available information settled is no longer the author's to answer: it is closed when the
    // change is right as it is, and an ordinary finding when the change must follow the answer.
    if (f.settled === 'no-change') return 'settled';
    if (f.settled !== 'change') return 'decision-needed';
  }
  if (f.origin === 'pre-existing') return 'noted';
  return serious(f) ? 'blocking' : f.impact === 'medium' ? 'should-fix' : 'optional';
}

// Findings that the change should not exist in this form, or that it breaks accepted documentation and rules.
// A violation stops the review too: the author settles it (fix the code or amend the decision) before the code
// review is paid for. The cost: in a benchmark case, stopping on violations lost a high-impact code defect, which
// now surfaces only in the review after the violation is resolved (or with --parallel).
export const GATE_TYPES = ['scope', 'broken-premise', 'violation'];

/** Intent-first gate: an introduced, high-impact finding that the change itself is wrong. */
export const wrongChange = (f: Pick<Finding, 'stage' | 'type' | 'impact' | 'origin'>): boolean =>
  f.stage === 'intent' && GATE_TYPES.includes(f.type) && serious(f) && f.origin === 'introduced';

/**
 * After the intent review and the gate's judge: the confirmed gate findings, and why the code review is skipped.
 *
 * The code review runs only when the intent review went well: it answered, and every finding that could stop the
 * review was judged and none was confirmed. A failed stage stops the review as well, so that a new run pays for the
 * failed stage only.
 */
export function intentStop(answered: boolean, candidates: Finding[]): { gate: Finding[]; reason: string | null } {
  if (!answered) return { gate: [], reason: 'the intent review failed, so intent is not established; run the review again' };
  const ids = (found: Finding[]): string => found.map(f => f.id).join(', ');
  const gate = candidates.filter(f => f.status === 'confirmed' && wrongChange(f));
  if (gate.length) return { gate, reason: `resolve the confirmed intent finding(s) ${ids(gate)} first, then review again` };
  const failed = candidates.filter(f => f.judge_failed);
  if (failed.length) return { gate, reason: `the judge failed on the intent finding(s) ${ids(failed)} that may stop the review; run the review again` };
  return { gate, reason: null };
}

// ------------------------------------------------------------------ duplicates

const STOPWORDS = new Set(['the', 'a', 'an', 'is', 'are', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'this', 'that', 'it', 'be', 'by', 'with']);
const words = (text: unknown): Set<string> =>
  new Set((String(text ?? '').toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter(word => !STOPWORDS.has(word)));
/** A line number, also when the agent wrote it as text; else NaN, which is in no range. */
const line = (value: unknown): number => typeof value === 'number' || typeof value === 'string' && value.trim() ? Math.trunc(Number(value)) : NaN;

/** Same file, overlapping lines, same type and similar claim. Location alone is not enough. */
export function duplicates(a: Json, b: Json): boolean {
  if (!a.file || a.file !== b.file || a.type !== b.type) return false;
  const from = [line(a.line_start), line(b.line_start)] as const;
  const to = [line(a.line_end || from[0]), line(b.line_end || from[1])] as const;
  const left = words(a.claim), right = words(b.claim);
  return from[0] <= to[1] && from[1] <= to[0] && left.size > 0 && right.size > 0 &&
    left.intersection(right).size / left.union(right).size >= 0.5;
}

/** Sort findings that have a disposition as the report lists them. */
export const reportOrder = (a: Json, b: Json): number => DISPOSITIONS.indexOf(a.disposition) - DISPOSITIONS.indexOf(b.disposition) ||
  IMPACTS.indexOf(b.impact) - IMPACTS.indexOf(a.impact) || Number(a.status !== 'confirmed') - Number(b.status !== 'confirmed');

/** Whether dropping f as a duplicate of kept, which ranks at least as high, loses nothing the author must act on. */
export function absorbs(kept: Json, f: Json): boolean {
  if (f.status !== 'confirmed' && serious(f)) {
    // An unverified serious concern holds approval on its own: only a blocker or an equal concern covers it.
    return kept.disposition === 'blocking' || kept.status !== 'confirmed' && IMPACTS.indexOf(kept.impact) >= IMPACTS.indexOf(f.impact);
  }
  if (f.status === 'confirmed' && kept.status !== 'confirmed') return false;
  // A decision does not replace a confirmed defect.
  return kept.disposition !== 'decision-needed' || f.disposition === 'decision-needed' || f.disposition === 'noted';
}

/** Who wrote a finding: a stage, or one part of a divided code review. */
const reviewer = (f: Json): string => `${f.stage} ${f.part ?? ''}`;

export function location(f: Json): string {
  if (!f.file) return 'general';
  const { line_start: start, line_end: end } = f;
  return f.file + (start ? `:${start}` : '') + (start && end && end !== start ? `-${end}` : '');
}

/**
 * Collapse duplicates into the one that weighs most in the report, never into a mere note.
 *
 * Findings in one `same_problem` group are worded differently, so only an agent's comparison says that they are
 * the same. Such a group takes one finding from each reviewer: a reviewer that listed two problems meant two.
 */
export function deduplicate<T extends Json>(findings: T[]): T[] {
  type Group = [stays: T, ...covered: T[]];
  const similar: Group[] = [];
  for (const f of [...findings].sort(reportOrder)) {
    const same = similar.find(([stays]) => duplicates(stays, f) && absorbs(stays, f));
    if (same) same.push(f);
    else similar.push([f]);
  }
  const kept: Group[] = [];
  for (const group of similar) { // still in report order; a group moves as a whole, so what it covers does not reappear
    const [f] = group, writers = new Set(group.map(reviewer));
    const same = f.same_problem && kept.find(k => k[0].same_problem === f.same_problem && group.every(x => absorbs(k[0], x)) &&
      !k.some(x => writers.has(reviewer(x))));
    if (!same) {
      kept.push(group);
      continue;
    }
    same.push(...group);
    const note = (f.status !== 'confirmed' ? ' (unverified)' : '') + (f.origin === 'pre-existing' ? ' (pre-existing)' : '');
    const other = { uid: f.uid, location: location(f), claim: f.claim ?? null, note }, stays: Json = same[0];
    stays.also_reported_as = [...stays.also_reported_as ?? [], other];
  }
  for (const [f, ...covered] of kept) if (covered.length) (f as Json).also_reported_by = covered.map(x => x.uid);
  return kept.map(([f]) => f);
}

/**
 * Ask a fresh agent which findings of different reviewers are one problem in different words.
 *
 * It only marks groups; deduplicate() decides what may be collapsed. Without an answer the report is complete,
 * but may list a problem twice.
 */
export async function matchProblems(runner: Runner, agent: string, findings: Finding[]): Promise<void> {
  for (const f of findings) f.disposition = disposition(f);
  const left = deduplicate(findings.filter(f => f.disposition).map(f => ({ ...f }))); // copies: this is not the final result
  if (!left.some((a, i) => left.slice(i + 1).some(b => reviewer(a) !== reviewer(b) && absorbs(a, b)))) return;
  const stage = 'judge-duplicates'; // agents.mts gives judge* stages the judge's model
  const originals = new Map(findings.map(f => [f.uid, f]));
  const ids = numbered('D', shuffled(left, runner.ws.headSha + stage).map(f => originals.get(f.uid)!));
  const data = (await runner.fanOut('duplicates.md', 'groups', [{ agent, stage, items: [...ids].map(([id, f]) => blind(f, id)) }])).get(stage);
  if (!data) {
    runner.stages[stage] = 'skipped';
    runner.ws.warnings.push("The reviewers' findings could not be compared; the same problem may be listed twice.");
    return;
  }
  for (const [index, group] of (data.groups as Json[]).entries()) {
    for (const id of group.findings) {
      const f = ids.get(id);
      if (f) Object.assign(f, { same_problem: index + 1, same_problem_reason: group.reason });
    }
  }
}
