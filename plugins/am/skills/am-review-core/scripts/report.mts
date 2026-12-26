// The report: which files were read, the recommendation, report.md and final.json.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as agents from './agents.mts';
import { catalog, checkLabel } from './checks.mts';
import { isObject } from './contract.mts';
import { DISPOSITIONS, deduplicate, disposition, location, reportOrder, type Disposition, type Finding } from './findings.mts';
import type { Options } from './options.mts';
import type { Runner } from './runner.mts';
import { inside, isDirectory, isFile, json, lines, posix, read, sorted, write } from './text.mts';
import type { Json, Workspace } from './workspace.mts';

const MAX_OPTIONAL = 5;
const text = (value: unknown): string => String(value ?? '').trim();
const oneSpace = (value: unknown): string => text(value).split(/\s+/).join(' ');

// ------------------------------------------------------------------ files read

export type Coverage = { read: string[]; not_read: { path: string; reason: string }[]; unaccounted: string[] };

/**
 * Which changed files a reviewer says it read, left unread with a reason, or did not mention at all.
 *
 * This is the reviewer's own account. It exposes a file that was passed over, not one that was read badly.
 */
export function fileCoverage(changed: string[], data: Json): Coverage {
  const known = new Set(changed);
  /** The changed file meant, also when written as a workspace path such as head/src/app.py. */
  const name = (file: string): string => {
    if (known.has(file)) return file;
    const plain = file.trim().replaceAll('\\', '/').replace(/^\.\//, ''), short = plain.replace(/^(?:head|before)\//, '');
    return known.has(short) ? short : plain;
  };
  const unread = new Map<string, string>((data.files_not_read ?? []).map((entry: Json) => [name(entry.path), entry.reason]));
  const seen = new Set((data.files_read ?? []).map(name));
  return { read: changed.filter(p => seen.has(p) && !unread.has(p)),
    not_read: changed.filter(p => unread.has(p)).map(p => ({ path: p, reason: unread.get(p)! })),
    unaccounted: changed.filter(p => !seen.has(p) && !unread.has(p)) };
}

// ------------------------------------------------------------------ findings

/** Markdown code that the text cannot break out of; the PR author chooses the file names. */
export function codeSpan(content: string): string {
  const line = lines(content).join(' ');
  if (!line.includes('`')) return `\`${line}\``;
  const fence = '`'.repeat(Math.max(...line.match(/`+/g)!.map(run => run.length)) + 1);
  return `${fence} ${line} ${fence}`;
}

export const some = (paths: string[], limit = 10): string =>
  paths.slice(0, limit).map(codeSpan).join(', ') + (paths.length > limit ? ` and ${paths.length - limit} more` : '');

/** What was collapsed into this finding on an agent's word, so that the author can see it. */
const alsoReported = (f: Json): string[] => (f.also_reported_as ?? []).flatMap((other: Json) =>
  [`Also reported as: ${codeSpan(other.location)}${other.note}: ${oneSpace(other.claim)}`, '']);

const sourceLine = ({ source }: Json): string[] => source?.path
  ? [`Source: \`${source.path}\`${source.section ? ` § ${source.section}` : ''} (${source.status ?? 'unknown'}).`, ''] : [];

/** Lead with the question a human answers and its options; the supporting detail is folded away. */
export function renderDecision(f: Json, labels: string[]): string {
  const decision: Json = isObject(f.decision) ? f.decision : {};
  const claim = text(f.claim), question = text(decision.question || claim), reason = text(decision.reason), { recommended } = decision;
  const options: Json[] = (Array.isArray(decision.options) ? decision.options : []).map((o: unknown) => isObject(o) ? o : { option: o }).filter((o: Json) => text(o.option));
  const out = [`### Decide: ${question}`, '', `${codeSpan(location(f))} (${labels.join(', ')})`, ''];
  if (claim && claim !== question) out.push(claim, '');
  if (options.length) {
    for (const [index, o] of options.entries()) {
      out.push(`${index + 1}. ${text(o.option)}${index + 1 === recommended ? ' (recommended)' : ''}`);
      if (text(o.pros)) out.push(`   - Pros: ${text(o.pros)}`);
      if (text(o.cons)) out.push(`   - Cons: ${text(o.cons)}`);
    }
    out.push('');
    if (reason) out.push((recommended ? 'Recommendation: ' : 'No recommendation: ') + reason, '');
  } else if (f.resolution) {
    out.push(text(f.resolution), '');
  }
  if (text(f.settlement?.missing)) out.push(`Not settled by the available information: ${text(f.settlement.missing)}`, '');
  const detail = [text(f.evidence), '', ...sourceLine(f)];
  if (detail.some(Boolean)) out.push('<details><summary>Why this needs a decision</summary>', '', ...detail, '</details>', '');
  return [...out, ...alsoReported(f)].join('\n').trimEnd() + '\n';
}

export function renderFinding(f: Json): string {
  const labels: string[] = [f.impact];
  if (checkLabel(f.check)) labels.push(checkLabel(f.check));
  if (f.status !== 'confirmed') labels.push('unverified');
  if (f.origin === 'pre-existing') labels.push('pre-existing');
  if (f.disposition === 'decision-needed') return renderDecision(f, [...labels, f.type.replaceAll('-', ' ')]);
  const claim = text(f.claim), settlement: Json | null = f.settled && isObject(f.settlement) ? f.settlement : null;
  const question = text(isObject(f.decision) && f.decision.question || claim);
  if (settlement && f.settled === 'no-change') {
    return [`### ${codeSpan(location(f))}: ${question}`, '', text(settlement.answer), '', text(settlement.evidence), '', ...alsoReported(f)]
      .join('\n').trimEnd() + '\n';
  }
  const out = [`### [${labels.join(', ')}] ${codeSpan(location(f))}: ${claim}`, ''];
  if (settlement) out.push(`Settled from the available information: ${question} ${text(settlement.answer)}`, '', text(settlement.evidence), '');
  // Keep actionable evidence intact; remove repeated fields rather than truncate prose.
  const seen = new Set([claim, '']);
  for (const value of [text(f.evidence), text(settlement?.resolution || f.resolution)]) {
    if (!seen.has(value)) out.push(value, '');
    seen.add(value);
  }
  out.push(...sourceLine(f), ...alsoReported(f));
  if (f.status === 'uncertain' && f.missing_evidence) out.push(`To verify: ${text(f.missing_evidence)}`, '');
  return out.join('\n').trimEnd() + '\n';
}

// ------------------------------------------------------------------ report.md

export type Groups = Record<Disposition, Json[]>;

/**
 * The one headline, shared by report.md and final.json: yes or no, then the remark.
 *
 * An approval reached despite gaps the reviewers judged around says so, so the gaps cannot be missed. One reviewer alone
 * (--only) answers for its own review, never for the change as a whole.
 */
export function approvalRecommendation(groups: Groups, incomplete: string[], only?: string, limitations: string[] = []): string {
  let { passed, remark } = approval(groups, incomplete, only);
  if (incomplete.length && !remark.startsWith('The review is incomplete')) remark = `The review is incomplete. ${remark}`;
  else if (limitations.length && passed) remark += ' Limitations apply; see below.';
  if (!only) return `Can be approved: ${passed ? 'yes' : 'no'}. ${remark}`;
  const others = only === 'intent' ? 'The code review was' : only === 'code' ? 'The intent review was' : 'The intent and code reviews were';
  return `The ${only} review passed: ${passed ? 'yes' : 'no'}. ${remark} ${others} not run, ` +
    'so this does not say whether the change can be approved.';
}

/** The headline of a review whose findings no judge has checked: a count, and no answer. */
export function unjudgedHeadline(count: number, incomplete: string[], only?: string): string {
  return `${incomplete.length ? 'The review is incomplete. ' : ''}The ${only} review found ${count} finding${count === 1 ? '' : 's'}, not verified: ` +
    'no judge has checked them, so some may be wrong, and this does not say whether the change can be approved.';
}

/**
 * Whether what was reviewed passed, whether the change can be approved, and the remark that goes with the answer.
 *
 * The two differ only with one reviewer alone: its review can pass, but the change cannot be approved on it.
 */
export function approval(groups: Groups, incomplete: string[], only?: string): { approvable: boolean; passed: boolean; remark: string } {
  const no = (remark: string) => ({ approvable: false, passed: false, remark });
  const yes = (remark: string) => ({ approvable: !only, passed: true, remark });
  const questions = groups['decision-needed'].length, ask = `${questions} open question${questions === 1 ? '' : 's'}`;
  if (groups.blocking.length) return no(`Fix the blockers${questions ? ` and answer the ${ask}` : ''} first.`);
  if (questions) return no(`The author must answer ${ask} first: the available information does not settle ${questions === 1 ? 'it' : 'them'}.`);
  if (incomplete.length) return no('The review is incomplete.');
  if (groups.noted.some(f => f.status !== 'confirmed' && ['high', 'critical'].includes(f.impact))) {
    return no('Verify the serious unverified concerns first.');
  }
  if (groups['should-fix'].length) return yes('Nonblocking issues remain.');
  return yes(groups.optional.length ? 'Only optional nits remain.' : 'No blocking issues found.');
}

const UNJUDGED = 'Findings (not verified)';
const HEADINGS: Record<Disposition, string> = { 'decision-needed': 'Questions for the author (answer before merge)', blocking: 'Must fix',
  'should-fix': 'Should fix (nonblocking)', optional: 'Nits (optional, nonblocking)', noted: 'Notes (unverified or pre-existing)',
  settled: 'Questions settled from the available information (no change needed)' };
const COUNTED: [Disposition, one: string, more: string][] = [['blocking', 'blocker', 'blockers'],
  ['decision-needed', 'question for the author', 'questions for the author'], ['should-fix', 'recommended fix', 'recommended fixes'],
  ['optional', 'nit', 'nits'], ['noted', 'note', 'notes'], ['settled', 'settled question', 'settled questions']];

export function renderReport(title: string, head: string, groups: Groups, incomplete: string[], limitations: string[], only?: string,
  context: string[] = [], filesRead = '', judged = true): string {
  const total = DISPOSITIONS.reduce((sum, d) => sum + groups[d].length, 0);
  const breakdown = COUNTED.filter(([d]) => groups[d].length)
    .map(([d, one, more]) => `${groups[d].length} ${groups[d].length === 1 ? one : more}`).join(', ');
  const out = [`# Review: ${title}`, ''];
  if (judged) out.push(`**${approvalRecommendation(groups, incomplete, only, limitations)}**`, '',
    `${total} ${total === 1 ? 'finding' : 'findings'}${breakdown && ': ' + breakdown}.`, '');
  else out.push(`**${unjudgedHeadline(total, incomplete, only)}**`, '');
  for (const d of DISPOSITIONS) {
    const items = groups[d], shown = d === 'optional' ? items.slice(0, MAX_OPTIONAL) : items;
    if (items.length) out.push(`## ${judged ? HEADINGS[d] : UNJUDGED}`, '', ...shown.map(renderFinding));
    if (shown.length < items.length) out.push(`${items.length - shown.length} further nits retained in final.json.`, '');
  }
  for (const [heading, items] of [['Limitations', limitations], ['Review context', context]] as const) {
    if (items.length) out.push(`## ${heading}`, '', ...[...new Set(items)].map(item => `- ${item}`), '');
  }
  if (filesRead) out.push(filesRead, '');
  out.push(`Static review; tests were not run. Reviewed head: \`${head}\`. Recommendation only.`, '');
  return out.join('\n');
}

// ------------------------------------------------------------------ final.json

/** Identifies the version of the skill: everything that decides what a review does. */
export function skillDigest(): string {
  const files = sorted(fs.readdirSync(agents.SKILL_DIR, { recursive: true, encoding: 'utf8' }).map(posix)
    .filter(p => /\.(?:md|mts|json)$/.test(p) && !/(?:^|\/)tests\//.test(p)));
  const digest = createHash('sha256');
  for (const file of files) digest.update(file + '\0').update(fs.readFileSync(path.join(agents.SKILL_DIR, file)));
  return digest.digest('hex');
}

/** The models that the CLIs say they used. Codex does. */
function observedModels(ws: Workspace): Record<string, string> {
  const out = path.join(ws.dir, 'out'), models: Record<string, string> = {};
  for (const file of isDirectory(out) ? sorted(fs.readdirSync(out)).filter(f => f.endsWith('.log')) : []) {
    const model = /^model:\s+([\w.:-]+)/m.exec(read(path.join(out, file)))?.[1];
    if (model) models[file] = model;
  }
  return models;
}

/** The review's results by reviewer: intent, code, external. */
export type Results = Record<string, Json | null>;

/** Add what the reviewers did not cover to what makes the review incomplete, and give the gaps that they judged around. */
function gapsIn(ws: Workspace, results: Results, files: Record<string, Coverage>): string[] {
  const answered = Object.entries(results).filter((entry): entry is [string, Json] => entry[1] !== null);
  // Gaps a reviewer judged around, as a human reviewer would. A gap that could hide a serious
  // problem is raised as a high-impact question finding, which holds approval on its own.
  const gaps = [...ws.contextGaps];
  for (const [stage, data] of Object.entries(results)) {
    if (data) gaps.push(...(data.missing_context ?? []).map((item: string) => `${stage}: ${item}`));
    else ws.incomplete.push(`${stage} reviewer unavailable`);
  }
  for (const stage of ['intent', 'code']) {
    if (!results[stage]) continue;
    const covered = new Set((results[stage].coverage ?? []).map((entry: Json) => entry.check));
    ws.incomplete.push(...[...ws.context.checks ?? [], 'cross-artifact'].filter(check => !covered.has(check))
      .map(check => `${stage}: No coverage result for ${check}`));
  }
  for (const [stage, data] of answered) {
    gaps.push(...(data.coverage ?? []).filter((entry: Json) => entry.status === 'not-checked')
      .map((entry: Json) => `${stage}: ${entry.check}: ${entry.reason}`));
  }
  const changed = ws.changedFiles.length;
  for (const [stage, seen] of Object.entries(files)) {
    if (stage === 'code' && ws.filesUnstated && seen.unaccounted.length) {
      // A built-in reviewer has no such list to fill in, so its silence does not mean that it skipped a file.
      gaps.push(`code: ${ws.codeMode} did not state that it read ${seen.unaccounted.length} of ${changed} changed files`);
    } else if (seen.unaccounted.length) {
      ws.incomplete.push(`${stage}: ${seen.unaccounted.length} of ${changed} changed files not accounted for: ${some(seen.unaccounted)}`);
    }
    gaps.push(...[...Map.groupBy(seen.not_read, entry => oneSpace(entry.reason))]
      .map(([reason, entries]) => `${stage}: not read: ${some(entries.map(e => e.path))}: ${reason}`));
  }
  const roots = new Map(['base', 'head', 'before'].map(name => [name, path.join(ws.dir, name)]));
  for (const s of ws.contextSources) roots.set(s.name, path.join(ws.dir, s.snapshot));
  for (const [, data] of answered) {
    for (const source of data.sources ?? []) {
      const file = source.path.split('#')[0], root = roots.get(source.revision), cited = root && path.resolve(root, file);
      if (cited && inside(root, cited) && isFile(cited)) continue;
      // A pipeline input such as meta/checks.txt is not a governing source, so nothing is missing.
      const input = path.resolve(ws.dir, file);
      if (inside(ws.dir, input) && isFile(input) && ![...roots.values()].some(r => inside(r, input))) continue;
      ws.incomplete.push(`Cited governing source unavailable: ${source.path} (${source.revision})`);
    }
  }
  return gaps;
}

/** Write report.md and final.json, and give the report's path. */
export function synthesize(runner: Runner, options: Options, reviewers: Record<string, string>, results: Results, findings: Finding[]): string {
  const { ws } = runner;
  for (const f of findings) f.disposition = disposition(f);
  const surviving = deduplicate(findings.filter(f => f.disposition)).sort(reportOrder);
  const having = (d: Disposition) => surviving.filter(f => f.disposition === d);
  const groups: Groups = { 'decision-needed': having('decision-needed'), blocking: having('blocking'), 'should-fix': having('should-fix'),
    optional: having('optional'), noted: having('noted'), settled: having('settled') };
  if (runner.outOfTime) {
    ws.incomplete.push(`The review's time limit of ${runner.maxTime}s was reached, so the stages listed as failed were stopped or not started ` +
      '(raise it with --max-time, or use --parallel)');
  }
  ws.incomplete.push(...Object.entries(runner.stages).filter(([, status]) => status === 'failed').map(([stage]) => `${stage} failed`));
  const unjudged = findings.filter(f => f.judge_failed).length;
  if (unjudged) {
    ws.incomplete.push(`${unjudged} of ${findings.length} findings were not judged because a judge stage failed; they are shown as unverified`);
  }
  const files: Record<string, Coverage> = {};
  for (const stage of ['intent', 'code']) if (results[stage]) files[stage] = fileCoverage(ws.changedFiles, results[stage]);
  const gaps = gapsIn(ws, results, files);
  const read = Object.entries(files).map(([stage, seen]) => `${stage} ${seen.read.length} of ${ws.changedFiles.length}`).join(', ');

  // Audit exclusions and successful repairs stay in final.json. Unavailable required
  // checks and governing context already are in ws.incomplete.
  const limitations = [...ws.incomplete, ...gaps];
  const context = ws.warnings.filter(w => !w.startsWith('Merged PR:') && !w.includes('answer broke the output format'));
  const report = write(path.join(ws.dir, 'report.md'), renderReport(ws.title, ws.headSha, groups, ws.incomplete, limitations, options.only,
    context, read && `Changed files read, as stated by each reviewer: ${read}.`, !options.noJudge));
  const settings = sorted(new Set(Object.values(reviewers))).filter(name => name !== 'mock')
    .map(name => ({ name, ...agents.tuning(agents.load(name)) }));
  write(path.join(ws.dir, 'final.json'), json({
    base_tree: ws.baseTree, head_tree: ws.headTree, stage_settings: options.stageSettings,
    target: ws.title, base: ws.baseRef, base_sha: ws.baseSha, head: ws.headSha, merge_base: ws.mergeBase,
    complete: !ws.incomplete.length, incomplete_reasons: ws.incomplete, limitations: gaps,
    stages: runner.stages, retries: runner.retried,
    context_sources: ws.contextSources, context_errors: ws.contextErrors, artifact_checks: ws.context.checks ?? [],
    changed_files: ws.changedFiles, generated_files: ws.generatedFiles, file_coverage: files, parts: ws.parts,
    freshness: ws.freshness, skill_digest: ws.skillVersion || skillDigest(), elapsed_seconds: ws.elapsedSeconds,
    // The model and effort each CLI gets, so runs on different CLIs can be compared.
    configured_models: Object.fromEntries(settings.map(s => [s.name, s.model || 'CLI default'])),
    configured_effort: Object.fromEntries(settings.map(s => [s.name, s.effort || 'CLI default'])),
    observed_models: observedModels(ws), cost: null, report_sha256: createHash('sha256').update(fs.readFileSync(report)).digest('hex'),
    checks: { active: catalog().map(c => c.id).filter(id => !ws.skippedChecks.includes(id)), skipped: ws.skippedChecks },
    pr: ws.pr, judged: !options.noJudge, mode: options.only ? 'single reviewer' : options.parallel ? 'parallel' : 'intent-first',
    intent_gate: findings.filter(f => f.gated).map(f => f.uid),
    agents: reviewers, code_review: ws.codeMode, cli_versions: ws.versions, rounds: options.rounds,
    approval_recommendation: options.noJudge ? unjudgedHeadline(surviving.length, ws.incomplete, options.only)
      : approvalRecommendation(groups, ws.incomplete, options.only, limitations),
    approvable: !options.noJudge && approval(groups, ws.incomplete, options.only).approvable,
    // Whether what was reviewed passed; null when no judge checked the findings.
    review_passed: options.noJudge ? null : approval(groups, ws.incomplete, options.only).passed,
    finding_counts: Object.fromEntries(DISPOSITIONS.map(d => [d, groups[d].length])),
    warnings: ws.warnings, events: runner.events, results, findings,
  }));
  return report;
}
