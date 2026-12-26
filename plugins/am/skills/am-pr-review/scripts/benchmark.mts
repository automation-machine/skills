// Summarize historical review assessments; preserve uncertainty and provenance.
//
//   node benchmark.mts <manifest>    historical cases with human labels; see examples/benchmark.example.json
import path from 'node:path';
import { json, read } from './text.mts';
import type { Json } from './workspace.mts';

export function evaluate(manifest: Json, folder: string): Json {
  const kind = manifest.adjudication_kind ?? 'human';
  if (!['human', 'model', 'mixed'].includes(kind)) throw new Error('adjudication_kind must be human, model or mixed');
  const totals = { cases: 0, known_defects: 0, detected_defects: 0, missed_defects: 0, true_findings: 0, false_findings: 0,
    true_findings_rejected_by_judge: 0, confirmed_true_findings: 0, confirmed_false_findings: 0, unadjudicated_findings: 0,
    unadjudicated_confirmed_findings: 0, incomplete_reviews: 0 };
  const elapsed: number[] = [], costs: number[] = [];
  for (const item of manifest.cases as Json[]) {
    const report: Json = JSON.parse(read(path.resolve(folder, item.report)));
    if (!Array.isArray(item.expected_defects)) throw new Error(`${item.report}: expected_defects must be a list`);
    const expected = new Set<string>(item.expected_defects), found = new Set<string>();
    totals.cases++;
    totals.known_defects += expected.size;
    if (!report.complete) totals.incomplete_reviews++;
    for (const { uid, status } of report.findings as Json[]) {
      const judgment: Json | undefined = item.judgments[uid], confirmed = Number(status === 'confirmed');
      if (!judgment) {
        totals.unadjudicated_findings++;
        totals.unadjudicated_confirmed_findings += confirmed;
      } else if (judgment.correct) {
        totals.true_findings++;
        totals.confirmed_true_findings += confirmed;
        if (status === 'refuted' || status === 'withdrawn') totals.true_findings_rejected_by_judge++;
        if (confirmed && expected.has(judgment.defect)) found.add(judgment.defect);
      } else {
        totals.false_findings++;
        totals.confirmed_false_findings += confirmed;
      }
    }
    totals.detected_defects += found.size;
    totals.missed_defects += expected.size - found.size;
    if (typeof report.elapsed_seconds === 'number') elapsed.push(report.elapsed_seconds);
    if (typeof report.cost === 'number') costs.push(report.cost);
  }
  const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);
  const share = (part: number, whole: number): number | null => whole ? part / whole : null;
  const precision = share(totals.true_findings, totals.true_findings + totals.false_findings);
  const afterJudge = share(totals.confirmed_true_findings, totals.confirmed_true_findings + totals.confirmed_false_findings);
  return { ...totals,
    precision_on_adjudicated: precision, precision: totals.unadjudicated_findings ? null : precision,
    precision_after_judge_on_adjudicated: afterJudge,
    precision_after_judge: totals.unadjudicated_confirmed_findings ? null : afterJudge,
    recall_after_judge: share(totals.detected_defects, totals.known_defects),
    mean_elapsed_seconds: share(sum(elapsed), elapsed.length), total_cost: costs.length === totals.cases ? sum(costs) : null,
    adjudication_kind: kind, provisional: Boolean(totals.unadjudicated_findings || totals.incomplete_reviews || kind !== 'human') };
}

if (import.meta.main) {
  const manifest = process.argv[2], usage = 'usage: benchmark.mts <manifest>';
  if (manifest === '-h' || manifest === '--help') {
    console.log(usage);
  } else if (manifest) {
    console.log(json(evaluate(JSON.parse(read(manifest)), path.dirname(path.resolve(manifest)))));
  } else {
    console.error(usage);
    process.exitCode = 2;
  }
}
