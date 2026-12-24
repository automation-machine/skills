// The README's Mermaid flows must match the code. When one of these fails, update the diagram or the code so that they agree.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { SKILL_DIR } from '../scripts/agents.mts';
import { DECISION_TYPES, IMPACTS, ORIGINS, TYPES } from '../scripts/contract.mts';
import { GATE_TYPES, disposition, wrongChange } from '../scripts/findings.mts';
import { flags } from '../scripts/options.mts';
import { renderDecision } from '../scripts/report.mts';
import { lines, read, sorted } from '../scripts/text.mts';

const README = read(path.join(SKILL_DIR, 'README.md'));
const BLOCKS = [...README.matchAll(/```mermaid\n([^]*?)```/g)].map(match => match[1]!);
const prompt = (name: string): string => read(path.join(SKILL_DIR, 'prompts', name));

const NODE = String.raw`(\w+)(?:\["(.*?)"\]|\{"(.*?)"\}|\(\("(.*?)"\)\))?`;
const EDGE = new RegExp(String.raw`^\s*${NODE}\s*(?:-->|-\.->)\s*(?:\|"?(.*?)"?\|\s*)?${NODE}\s*$`);

/** Node labels and outgoing edges of the Mermaid block that contains `marker`. */
function flow(marker: string) {
  const labels = new Map<string, string>(), edges = new Map<string, { label: string; to: string }[]>();
  for (const line of lines(BLOCKS.find(block => block.includes(marker))!).slice(1)) {
    const m = EDGE.exec(line.replace(' & ', ' '));
    if (!m) continue;
    const from = m[1]!, to = m[6]!;
    for (const [node, label] of [[from, m[2] || m[3] || m[4]], [to, m[7] || m[8] || m[9]]] as const) if (label) labels.set(node, label);
    edges.set(from, [...edges.get(from) ?? [], { label: m[5] ?? '', to }]);
  }
  return { labels, edges, label: (part: string) => [...labels.values()].find(text => text.includes(part))! };
}
const words = (text: string, vocabulary: string[]): string[] =>
  sorted(new Set((text.match(/[a-z_-]+/g) ?? []).filter(word => vocabulary.includes(word))));

test('the disposition diagram gives the same as the code for every finding', () => {
  const { labels, edges, label } = flow('F["Judged finding"]');
  const results: Record<string, string | null> = { 'Kept in final.json': null, Noted: 'noted', 'Noted as unverified': 'noted',
    'Needs a human decision': 'decision-needed', Blocking: 'blocking', 'Should fix': 'should-fix', Optional: 'optional' };
  type Shape = Parameters<typeof disposition>[0];
  const walk = (f: Shape): string | null => {
    let node = edges.get('F')![0]!.to;
    for (let out = edges.get(node); out; out = edges.get(node)) {
      const question = labels.get(node)!;
      const key = question === 'Status' ? f.status : question === 'Origin' ? f.origin : question === 'Impact' ? f.impact
        : f.needs_decision || words(question, TYPES).includes(f.type) ? 'yes' : 'no';
      node = out.find(edge => edge.label.split(/,|\bor\b/).some(part => part.trim() === key))!.to;
    }
    const end = labels.get(node)!.split('<br/>')[0]!;
    assert.ok(end in results, end);
    return results[end]!;
  };
  for (const status of ['confirmed', 'refuted', 'uncertain', 'withdrawn']) for (const type of TYPES) for (const needs_decision of [false, true]) {
    for (const origin of ORIGINS) for (const impact of IMPACTS) {
      const f = { status, type, needs_decision, origin, impact };
      assert.equal(walk(f), disposition(f), JSON.stringify(f));
    }
  }
  assert.deepEqual(words(label('needs_decision'), TYPES), sorted(DECISION_TYPES));
});

test('the main flow', () => {
  const { labels, edges } = flow('I["Intent reviewer'), gate = labels.get('G')!;
  const scope = { stage: 'intent', type: 'scope', impact: 'critical', origin: 'introduced' };
  assert.deepEqual(words(gate, TYPES), sorted(GATE_TYPES));
  assert.deepEqual(words(gate, IMPACTS), sorted(IMPACTS.filter(impact => wrongChange({ ...scope, impact }))));
  assert.match(gate, /introduced/);
  assert.ok(!wrongChange({ ...scope, origin: 'pre-existing' }) && !wrongChange({ ...scope, stage: 'code' }));
  assert.ok(edges.get('I')!.some(edge => edge.to === 'J1')); // intent findings reach the judge
  assert.match(README, /--rounds 2 \(default\)/);
  assert.equal(flags({}).find(f => f.name === 'rounds')!.default, '2');
});

test('the question flow', () => {
  const { label } = flow('Search the workspace first'), decision = label('Decision finding'), report = label('report.md');
  assert.deepEqual(words(decision, TYPES), sorted(DECISION_TYPES));
  assert.match(decision, /needs_decision/);
  // The rule to answer first is for reviewers only.
  assert.match(prompt('reviewer-output.md'), /Answer questions before asking them\./);
  assert.doesNotMatch(prompt('finding-format.md'), /Answer questions before asking them\./);
  // Conversion and repair keep questions.
  for (const text of [prompt('normalize.md'), README]) assert.match(text, /Not stated in the external review\./);
  assert.match(prompt('repair.md'), /Never drop a question or decision/);
  const option = (text: string) => ({ option: text, pros: 'P.', cons: 'C.' });
  const shown = renderDecision({ claim: 'Why.', evidence: 'E.', file: 'a.py', line_start: 1, line_end: 1, source: {},
    decision: { question: 'Keep it?', options: [option('Yes.'), option('No.')], recommended: 1, reason: 'R.' } }, ['medium']);
  for (const phrase of ['Decide:', 'Recommendation:', 'Why this needs a decision']) assert.ok(report.includes(phrase) && shown.includes(phrase), phrase);
});

test('every option in a flow exists', () => {
  const known = flags({}), named = new Set(BLOCKS.join('\n').match(/--[a-z][a-z-]+/g));
  assert.ok(named.size);
  assert.deepEqual([...named].filter(name => !known.some(f => `--${f.name}` === name)), []);
  assert.ok(known.find(f => f.name === 'code-review')!.choices!.includes('builtin'));
});
