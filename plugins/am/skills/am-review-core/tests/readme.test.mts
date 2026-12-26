// The README's Mermaid flows must match the code. When one of these fails, update the diagram or the code so that they agree.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { SKILL_DIR } from '../scripts/agents.mts';
import { DECISION_TYPES, IMPACTS, ORIGINS, TYPES } from '../scripts/contract.mts';
import { GATE_TYPES, disposition, intentStop, wrongChange, type Finding } from '../scripts/findings.mts';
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
    'Question for the author': 'decision-needed', Settled: 'settled', Blocking: 'blocking', 'Should fix': 'should-fix', Optional: 'optional' };
  type Shape = Parameters<typeof disposition>[0];
  const walk = (f: Shape): string | null => {
    let node = edges.get('F')![0]!.to;
    for (let out = edges.get(node); out; out = edges.get(node)) {
      const question = labels.get(node)!;
      const key = question === 'Status' ? f.status : question === 'Origin' ? f.origin : question === 'Impact' ? f.impact
        : question.startsWith('Settled') ? f.settled === 'change' ? 'change needed' : f.settled ? 'no change needed' : 'not settled'
        : f.needs_decision || words(question, TYPES).includes(f.type) ? 'yes' : 'no';
      node = out.find(edge => edge.label.split(/,|\bor\b/).some(part => part.trim() === key))!.to;
    }
    const end = labels.get(node)!.split('<br/>')[0]!;
    assert.ok(end in results, end);
    return results[end]!;
  };
  for (const status of ['confirmed', 'refuted', 'uncertain', 'withdrawn']) for (const type of TYPES) for (const needs_decision of [false, true]) {
    for (const origin of ORIGINS) for (const impact of IMPACTS) for (const settled of [null, 'change', 'no-change']) {
      const f = { status, type, needs_decision, origin, impact, settled };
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
  // The code review runs only when the intent review went well: three ways lead to the stop.
  const stops = ['I', 'JG'].flatMap(from => edges.get(from)!.filter(edge => edge.to === 'X').map(edge => edge.label));
  assert.deepEqual(stops.map(text => /stage failed|confirmed/.exec(text)?.[0]), ['stage failed', 'confirmed', 'stage failed']);
  const candidate = (status: string, extra = {}) => ({ id: 'I1', stage: 'intent', type: 'violation', impact: 'high', origin: 'introduced',
    status, ...extra }) as unknown as Finding;
  const confirmed = candidate('confirmed'), unjudged = candidate('uncertain', { judge_failed: true });
  assert.match(intentStop(false, []).reason!, /intent review failed/);
  assert.deepEqual([intentStop(true, [confirmed]).gate, intentStop(true, [unjudged]).gate], [[confirmed], []]);
  assert.match(intentStop(true, [unjudged]).reason!, /judge failed on the intent finding\(s\) I1/);
  for (const passes of [[], [candidate('refuted')], [candidate('uncertain')], [candidate('confirmed', { impact: 'medium' })]]) {
    assert.equal(intentStop(true, passes).reason, null);
  }
  // Open questions are settled before the report.
  assert.match(labels.get('Q')!, /Settle open questions/);
  assert.ok(['R', 'J2', 'X'].every(from => edges.get(from)!.some(edge => edge.to === 'Q')));
  assert.match(README, /--rounds 2 \(default\)/);
  assert.equal(flags({}).find(f => f.name === 'rounds')!.default, '2');
});

test('the question flow', () => {
  const { label, edges } = flow('Search the workspace first'), decision = label('Decision finding'), report = label('report.md');
  assert.deepEqual(words(decision, TYPES), sorted(DECISION_TYPES));
  assert.match(decision, /needs_decision/);
  // The rule to answer first is for reviewers only.
  assert.match(prompt('reviewer-output.md'), /Answer questions before asking them\./);
  assert.doesNotMatch(prompt('finding-format.md'), /Answer questions before asking them\./);
  // Conversion and repair keep questions.
  for (const text of [prompt('normalize.md'), README]) assert.match(text, /Not stated in the external review\./);
  assert.match(prompt('repair.md'), /Never drop a question or decision/);
  // A confirmed question goes to the settle stage; only what stays open reaches the author.
  assert.ok(edges.get('J')!.some(edge => edge.to === 'SE') && edges.get('RB')!.some(edge => edge.to === 'SE'));
  assert.equal(edges.get('SE')!.length, 3);
  assert.match(label('Question for the author'), /Can be approved: no/);
  assert.match(prompt('settle.md'), /The reviewer's recommendation is a claim, not evidence\./);
  assert.equal(flags({}).find(f => f.name === 'max-time')!.default, '1800');
  assert.equal(flags({}).find(f => f.name === 'timeout')!.default, '900');
  assert.match(README, /`--timeout` \(900 seconds\)[^]*`--max-time` \(1800 seconds/);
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

// The review skills beside this one are only instructions. When they are installed too, they must fit this program.
test('the review skills start this program with options it has, and carry its version', t => {
  const file = (name: string) => path.join(SKILL_DIR, '..', name, 'SKILL.md');
  const version = (text: string) => /^  version: "(.+)"$/m.exec(text)![1];
  const skills: Record<string, string[]> = { 'am-pr-review': [], 'am-intent-review': ['--only intent', '--no-judge'],
    'am-code-review': ['--only code', '--no-judge'], 'am-judge': ['--only external', '--external'] };
  if (!Object.keys(skills).every(name => fs.existsSync(file(name)))) return t.skip('installed without the review skills');
  const known = flags({});
  for (const [name, options] of Object.entries(skills)) {
    const text = read(file(name));
    assert.match(text, new RegExp(`^name: ${name}$`, 'm'));
    assert.ok(text.includes('../am-review-core/run.md'), name);
    assert.equal(version(text), version(read(path.join(SKILL_DIR, 'SKILL.md'))), name);
    assert.deepEqual([...new Set(text.match(/--[a-z][a-z-]+/g) ?? [])].filter(o => !['--skill'].includes(o)).sort(),
      [...new Set(options.map(o => o.split(' ')[0]!))].sort(), name);
    for (const option of options) {
      const [flag, value] = option.split(' '), found = known.find(f => `--${f.name}` === flag);
      assert.ok(found && text.includes(option) && (!value || found.choices!.includes(value)), option);
    }
  }
  assert.ok(fs.existsSync(path.join(SKILL_DIR, 'run.md')));
});
