// Canned agent answers, so the pipeline can be tested without a CLI or tokens. Use with: pr_review.mts --agent mock
import fs from 'node:fs';
import path from 'node:path';
import { json, lines, read } from './text.mts';
import type { Json } from './workspace.mts';

/** PR_REVIEW_MOCK_<NAME> changes how the agent behaves. */
const setting = (name: string): string | undefined => process.env[`PR_REVIEW_MOCK_${name}`] || undefined;

const DECISION = { question: 'Which source should the change follow?', options: [
  { option: 'Follow the decision record.', pros: 'No document changes.', cons: 'Mock cost.' },
  { option: 'Update the decision record.', pros: 'Mock benefit.', cons: 'Document churn.' }], recommended: 1,
  reason: 'The decision record is accepted and its premises hold.' };

/** Print the answer to a prompt file, and give the exit code. */
function answer(file: string): number {
  const prompt = read(file), repairing = file.endsWith('.repair.md');
  // A format repair re-answers the same stage; the mock then answers correctly unless told not to.
  const stage = path.basename(file, repairing ? '.repair.md' : '.md');
  const is = (name: string): boolean => setting(name) === stage;
  const say = (text: string, code = 0): number => { console.log(text); return code; };

  if (repairing && setting('REPAIR_FAILS')) return say('Mock repair: still no valid JSON.');
  if (prompt.includes('Invoke the `mock-review` skill') && setting('NO_SKILL')) return say('SKILL UNAVAILABLE');
  if (is('ERROR_OUTPUT_STAGE')) {
    return say('WARNING: sandbox setup\nError: failed to initialize client: Read-only file system (os error 30)');
  }
  if (is('OVERLOADED_ONCE_STAGE')) {
    const marker = path.join(path.dirname(file), `${stage}.overloaded`);
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, '');
      return say('API Error: 529 Overloaded', 1);
    }
  }
  if (is('FAIL_STAGE')) return 1;
  if (is('SLOW_STAGE')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000); // until the pipeline stops it
  if (is('MALFORMED_STAGE')) return say('{"findings": "invalid"}');

  const workdir = /Work directory: `([^`]+)`/.exec(prompt)![1]!;
  /** What this reviewer must account for: the whole change, or its part of a large one. */
  const files = () => lines(read(path.join(workdir, /every path in `([^`]+)`/.exec(prompt)?.[1] ?? 'meta/changed-files.txt')));
  const items = (): Json[] => {
    const input = /in `([^`]+\.json)`/.exec(prompt)?.[1];
    return input ? JSON.parse(read(input)).findings : [];
  };
  const reply = (value: Json): number => say(`Mock agent answer.\n\n\`\`\`json\n${json(value)}\n\`\`\``);
  const finding = (id: string, lens: string, type: string, impact: string, claim: string, extra: Json = {}): Json => {
    const check = ({ scope: 'I102', violation: 'I201', 'broken-premise': 'I202', 'doc-conflict': 'I203', question: 'I104',
      'evidence-gap': 'I301', drift: 'I402', bug: 'C101', maintainability: 'C302' } as Record<string, string>)[type] ?? null;
    const f: Json = { id, lens, check, type, impact, origin: 'introduced', file: files()[0] ?? null, line_start: 1, line_end: 3, claim,
      evidence: 'Mock evidence.', source: { path: null, section: null, kind: 'none', status: 'none' }, needs_decision: false,
      resolution: 'Mock resolution.', ...extra };
    if (f.needs_decision || ['broken-premise', 'doc-conflict', 'question'].includes(f.type)) f.decision ??= DECISION;
    return f;
  };

  const review = (summary: string, findings: Json[], extra: Json = {}): number => {
    const kinds: string[] = JSON.parse(read(path.join(workdir, 'meta', 'discovery.json'))).checks;
    const result: Json = { summary, findings, not_checked: [], ...extra,
      coverage: [...kinds, 'cross-artifact'].map(check => ({ check, status: 'pass', reason: 'Mock only.' })),
      // Another tool's review does not say what it read.
      sources: [], missing_context: [], files_not_read: [], files_read: prompt.includes('# Stage: normalize') ? [] : files() };
    if (is('OMIT_FILE_STAGE')) result.files_read.pop();
    if (is('UNREAD_FILE_STAGE')) result.files_not_read = [{ path: result.files_read.pop(), reason: 'Mock: generated file.' }];
    if (is('BAD_COVERAGE_STAGE')) result.coverage = [{ check: ['implementation'], status: 'pass', reason: 'Malformed identifier.' }];
    if (is('OMIT_COVERAGE_STAGE')) result.coverage = [];
    if (is('NOT_CHECKED_STAGE')) Object.assign(result.coverage[0], { status: 'not-checked', reason: 'Mock skipped this check.' });
    if (setting('EMPTY')) result.findings = [];
    if (stage === 'code' && setting('MAINTAINABILITY')) {
      result.findings = [finding('C1', 'maintainability', 'maintainability', setting('MAINTAINABILITY')!,
        'A third copy of retry classification requires coordinated maintenance.', {
          evidence: 'Mock: changing a supported error classification requires matching edits in three callers.',
          resolution: "Share classification while preserving each caller's retry policy." })];
    }
    if (is('BAD_FORMAT_STAGE') && !repairing) {
      Object.assign(result.findings[0], { type: 'conflict', impact: 'Prose instead of a level.' });
      delete result.findings[1].claim;
      // An old-style decision: plain option strings and no reason. The repair must complete it, not drop it.
      const asks = result.findings.find((f: Json) => f.decision);
      if (asks) asks.decision = { ...asks.decision, options: asks.decision.options.map((o: Json) => o.option), reason: undefined };
    }
    if (setting('SOURCES')) result.sources = JSON.parse(setting('SOURCES')!);
    if (setting('MISSING_CONTEXT')) result.missing_context = ['Governing external specification unavailable.'];
    return reply(result);
  };
  const verdicts = (verdict: (index: number) => string, reason: (verdict: string) => string): number =>
    reply({ verdicts: items().map((item, i) => ({ id: item.id, verdict: verdict(i), reason: reason(verdict(i)), how_verified: 'read-code',
      impact: item.impact, origin: item.origin, missing_evidence: verdict(i) === 'uncertain' ? 'A failing test.' : null })) });

  if (stage === 'intent') {
    return review('Mock intent review.', [
      finding('I1', 'evidence', 'evidence-gap', 'medium', 'AC-2 has no test that would fail if it broke.'),
      finding('I2', 'architecture', setting('I2_TYPE') ?? 'scope', 'high',
        'Adds an event replay mode that decision 007 and the requirement do not ask for.',
        { source: { path: 'docs/decisions/007.md', section: 'Decision', kind: 'normative', status: 'accepted' } }),
      finding('I3', 'documentation', 'doc-conflict', 'medium', 'README and decision 007 disagree on transport.', {
        file: null, line_start: null, line_end: null, decision: { question: 'Which transport should the README describe?', options: [
          { option: "Describe the decision's transport.", pros: 'Matches the accepted decision.', cons: 'README examples change.' },
          { option: 'Amend the decision to match the README.', pros: 'No README change.', cons: 'Reopens an accepted decision.' }],
        recommended: null, reason: 'Mock: neither source shows which transport is deployed.' } }),
    ], { not_checked: ['Mock: runtime behavior was not executed.'], acceptance_criteria: [
      { id: 'AC-1', status: 'met', evidence: 'Mock.' }, { id: 'AC-2', status: 'not-verifiable', evidence: 'No test found.' }] });
  }
  if (/^code(?:-p\d+)?$/.test(stage)) {
    return review('Mock code review.', [
      finding('C1', 'correctness', 'bug', 'high', 'Off-by-one drops the last item.'),
      finding('C2', 'correctness', 'bug', 'high', 'Off-by-one drops the last item of the list.', { line_start: 2, line_end: 2 }),
      finding('C3', 'security', 'bug', 'critical', 'Unvalidated path allows traversal.'),
      finding('C4', 'correctness', 'bug', 'low', 'Redundant null check.')]);
  }
  if (stage === 'external') {
    return review('Mock normalized external review.', [finding('X1', 'correctness', 'bug', 'medium', 'External: error is swallowed.')]);
  }
  if (stage.startsWith('judge-gate')) return verdicts(() => setting('GATE_VERDICT') ?? 'refuted', verdict => `Mock gate ${verdict}.`);
  if (stage.startsWith('judge-r1')) {
    const cycle = setting('CONFIRM_ALL') ? ['confirmed'] : ['confirmed', 'refuted', 'uncertain'];
    return verdicts(i => cycle[i % cycle.length]!, verdict => `Mock ${verdict}.`);
  }
  if (stage.startsWith('judge-r2')) return verdicts(() => 'confirmed', () => 'Mock: new evidence holds.');
  if (stage === 'judge-settle') {
    // By default the first question is settled with a change, the second as it is, and the rest go to the author.
    // "skip" leaves a question out of the answer.
    const kinds = (setting('SETTLE') ?? 'change,no-change').split(',');
    return reply({ settlements: items().map((item, i) => ({ item, kind: kinds[i] ?? 'ask' })).filter(({ kind }) => kind !== 'skip').map(({ item, kind }) => {
      const settled = kind !== 'ask';
      return { id: item.id, outcome: settled ? 'settled' : 'ask-author', option: settled ? 1 : null,
        answer: settled ? 'Mock: decision 007 already answers it.' : null, evidence: settled ? 'Mock: docs/decisions/007.md, section Decision.' : null,
        change_needed: settled ? kind === 'change' : null, resolution: kind === 'change' ? 'Mock: follow decision 007.' : null,
        missing: settled ? null : 'Mock: which transport is deployed; the owning team knows.' };
    }) });
  }
  if (stage === 'judge-duplicates') {
    const same = (setting('SAME') ?? '').split('|').filter(Boolean);
    const findings = items().filter(item => same.some(text => item.claim.includes(text))).map(item => item.id);
    return reply({ groups: findings.length > 1 ? [{ id: 'G1', findings, reason: 'Mock: one fix.' }] : [] });
  }
  if (stage.startsWith('rebuttal')) {
    return reply({ responses: items().map((item, i) => i ? { id: item.id, action: 'withdraw', evidence: 'Mock: cannot show it.' }
      : { id: item.id, action: 'add-evidence', evidence: 'Mock: test X fails on input Y.' }) });
  }
  return say(`Mock agent: unknown stage ${stage}`);
}

if (process.argv[2] === '--built-in-review') {
  console.log('Built-in review (mock)\n\n- src/app.py:2 [P1] Slicing drops one element too many when the list is short.');
} else {
  process.exitCode = answer(process.argv[2]!);
}
