#!/usr/bin/env python3
"""Summarize historical review assessments; preserve uncertainty and provenance."""
import argparse
import json
from pathlib import Path


def evaluate(manifest, parent):
    adjudication_kind = manifest.get('adjudication_kind', 'human')
    if adjudication_kind not in ('human', 'model', 'mixed'):
        raise ValueError('adjudication_kind must be human, model or mixed')
    totals = dict(cases=0, known_defects=0, detected_defects=0, missed_defects=0,
                  true_findings=0, false_findings=0, true_findings_rejected_by_judge=0,
                  confirmed_true_findings=0, confirmed_false_findings=0,
                  unadjudicated_findings=0, unadjudicated_confirmed_findings=0, incomplete_reviews=0)
    elapsed, costs = [], []
    for case in manifest['cases']:
        report = json.loads((parent / case['report']).read_text(encoding='utf-8'))
        expected = set(case['expected_defects'])
        found = set()
        totals['cases'] += 1
        totals['known_defects'] += len(expected)
        totals['incomplete_reviews'] += not report.get('complete', False)
        for finding in report['findings']:
            judgment = case['judgments'].get(finding['uid'])
            if judgment is None:
                totals['unadjudicated_findings'] += 1
                totals['unadjudicated_confirmed_findings'] += finding['status'] == 'confirmed'
                continue
            if judgment['correct']:
                totals['true_findings'] += 1
                if finding['status'] in ('refuted', 'withdrawn'):
                    totals['true_findings_rejected_by_judge'] += 1
                if finding['status'] == 'confirmed':
                    totals['confirmed_true_findings'] += 1
                    if judgment.get('defect') in expected:
                        found.add(judgment['defect'])
            else:
                totals['false_findings'] += 1
                totals['confirmed_false_findings'] += finding['status'] == 'confirmed'
        totals['detected_defects'] += len(found)
        totals['missed_defects'] += len(expected - found)
        if report.get('elapsed_seconds') is not None:
            elapsed.append(report['elapsed_seconds'])
        if report.get('cost') is not None:
            costs.append(report['cost'])
    judged = totals['true_findings'] + totals['false_findings']
    totals['precision_on_adjudicated'] = totals['true_findings'] / judged if judged else None
    totals['precision'] = totals['precision_on_adjudicated'] if not totals['unadjudicated_findings'] else None
    confirmed = totals['confirmed_true_findings'] + totals['confirmed_false_findings']
    totals['precision_after_judge_on_adjudicated'] = totals['confirmed_true_findings'] / confirmed if confirmed else None
    totals['precision_after_judge'] = (totals['precision_after_judge_on_adjudicated']
                                       if not totals['unadjudicated_confirmed_findings'] else None)
    totals['recall_after_judge'] = totals['detected_defects'] / totals['known_defects'] if totals['known_defects'] else None
    totals['mean_elapsed_seconds'] = sum(elapsed) / len(elapsed) if elapsed else None
    totals['median_elapsed_seconds'] = sorted(elapsed)[len(elapsed) // 2] if elapsed else None
    totals['total_cost'] = sum(costs) if len(costs) == totals['cases'] else None
    totals['adjudication_kind'] = adjudication_kind
    totals['provisional'] = bool(totals['unadjudicated_findings'] or totals['incomplete_reviews']
                                 or adjudication_kind != 'human')
    return totals


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest', type=Path, help='Historical cases with human labels; see examples/benchmark.example.json')
    args = parser.parse_args()
    print(json.dumps(evaluate(json.loads(args.manifest.read_text(encoding='utf-8')), args.manifest.resolve().parent), indent=2))
