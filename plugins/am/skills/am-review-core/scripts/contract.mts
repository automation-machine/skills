// What an agent's answer must look like. These rules must match reference/protocol.md and the prompts.
import { artifactChecks, catalog } from './checks.mts';
import { sorted } from './text.mts';
import type { Json } from './workspace.mts';

export const TYPES = ['bug', 'maintainability', 'violation', 'scope', 'evidence-gap', 'drift', 'broken-premise', 'doc-conflict', 'question'];
/** From least to most serious. */
export const IMPACTS = ['low', 'medium', 'high', 'critical'];
export const ORIGINS = ['introduced', 'pre-existing'];
export const VERDICTS = ['confirmed', 'refuted', 'uncertain'];
/** Types that ask a human to choose; with needs_decision, these findings must state the decision itself. */
export const DECISION_TYPES = ['broken-premise', 'doc-conflict', 'question'];
/** What the pipeline adds to a finding to decide what may be collapsed; an agent's answer cannot set it. */
export const PIPELINE_FIELDS = ['part', 'same_problem', 'same_problem_reason', 'also_reported_as', 'also_reported_by', 'settled', 'settlement'];
const COVERAGE = ['pass', 'finding', 'not-applicable', 'not-checked'];
const UNSPECIFIC_PATH = /[*{}]|\.\.\.|, |; /;

/** The array that a stage's answer holds. */
export type Key = 'findings' | 'verdicts' | 'responses' | 'groups' | 'settlements';

export const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
/** A text that says something. */
export const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

// ------------------------------------------------------------------ finding the answer

/** Where the JSON object that starts at `start` ends, or -1 when it is not one. Stops at the first mistake. */
function objectEnd(text: string, start: number): number {
  const token = /[ \t\n\r]*(?:("[^"\\\n]*(?:\\.[^"\\\n]*)*")|(-?\d[\d.eE+-]*|true|false|null)|([{}[\],:]))/y;
  const open: string[] = []; // the brackets that are still open
  let expected: 'value' | 'key' | 'colon' | 'next' = 'value', first = false; // first: the bracket may close at once
  token.lastIndex = start;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    const [, string, scalar, sign] = match;
    if ((sign === '}' || sign === ']') && (expected === 'next' || first)) {
      if (open.pop() !== (sign === '}' ? '{' : '[')) return -1;
      if (!open.length) return token.lastIndex;
      expected = 'next';
      first = false;
    } else if (expected === 'value' && (sign === '{' || sign === '[')) {
      open.push(sign);
      expected = sign === '{' ? 'key' : 'value';
      first = true;
    } else {
      if (expected === 'value' && (string ?? scalar) !== undefined) expected = 'next';
      else if (expected === 'key' && string !== undefined) expected = 'colon';
      else if (expected === 'colon' && sign === ':') expected = 'value';
      else if (expected === 'next' && sign === ',') expected = open.at(-1) === '{' ? 'key' : 'value';
      else return -1;
      first = false;
    }
  }
  return -1;
}

/** The last JSON object in the text that contains the key, preferring fenced blocks. */
export function extractJson(text: string, key: string): Json | null {
  const parse = (source: string): Json | null => {
    try {
      const value: unknown = JSON.parse(source);
      return isObject(value) && Object.hasOwn(value, key) ? value : null;
    } catch {
      return null;
    }
  };
  for (const [, block] of [...text.matchAll(/```(?:json)?\s*\n([^]*?)```/g)].reverse()) {
    const found = parse(block!);
    if (found) return found;
  }
  for (let start = text.lastIndexOf('{'); start >= 0; start = start ? text.lastIndexOf('{', start - 1) : -1) {
    const end = objectEnd(text, start), found = end < 0 ? null : parse(text.slice(start, end));
    if (found) return found;
  }
  return null;
}

// ------------------------------------------------------------------ checking the answer

/** A value as one line, for a message. */
const show = (value: unknown): string => JSON.stringify(value, null, 1).replace(/([[{])\n */g, '$1').replace(/\n *([\]}])/g, '$1')
  .replace(/\n */g, ' ').slice(0, 120);
const allText = (entry: unknown, ...fields: string[]): entry is Json => isObject(entry) && fields.every(field => isText(entry[field]));

/** Every way an answer breaks its stage's contract, with the offending ID, for the repair prompt. */
export function validationErrors(data: Json | null, key: Key, stage: string): string[] {
  if (!isObject(data) || !Array.isArray(data[key])) return [`expected JSON object with '${key}' array`];
  const items: Json[] = data[key];
  if (!items.every(isObject)) return [`'${key}' entries must be objects`];
  const ids = items.map(item => item.id);
  const errors = ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length
    ? [`'${key}' IDs must be nonempty unique strings`] : [];
  if (key === 'findings') errors.push(...findingErrors(data, items, stage));
  if (key === 'verdicts') {
    for (const v of items) {
      if (!VERDICTS.includes(v.verdict) || !v.id || !v.reason) {
        errors.push(`verdict ${v.id || '?'}: needs id, reason and verdict in ${sorted(VERDICTS).join(', ')}`);
      }
      if (v.how_verified === 'ran-test') errors.push(`verdict ${v.id || '?'}: static review cannot claim to have executed tests`);
    }
  }
  if (key === 'groups') {
    for (const g of items) {
      if (!(Array.isArray(g.findings) && g.findings.length > 1 && g.findings.every(id => typeof id === 'string') && isText(g.reason))) {
        errors.push(`group ${g.id || '?'}: needs a reason and findings, an array of two or more finding IDs`);
      }
    }
    const grouped = items.flatMap(g => Array.isArray(g.findings) ? g.findings.map(String) : []);
    errors.push(...[...new Set(grouped)].filter(id => grouped.indexOf(id) !== grouped.lastIndexOf(id))
      .map(id => `finding ${id} is listed more than once`));
  }
  if (key === 'settlements') {
    for (const s of items) {
      const label = `settlement ${s.id || '?'}`;
      if (s.outcome === 'settled') {
        if (!allText(s, 'answer', 'evidence') || typeof s.change_needed !== 'boolean') {
          errors.push(`${label}: settled needs answer, evidence and change_needed (true or false)`);
        } else if (s.change_needed && !isText(s.resolution)) {
          errors.push(`${label}: change_needed true needs a resolution`);
        }
        if (s.option !== null && s.option !== undefined && !Number.isInteger(s.option)) errors.push(`${label}: option must be a 1-based number or null`);
      } else if (s.outcome === 'ask-author') {
        if (!isText(s.missing)) errors.push(`${label}: ask-author needs missing (the information that would settle it)`);
      } else {
        errors.push(`${label}: outcome must be settled or ask-author`);
      }
    }
  }
  if (key === 'responses') {
    errors.push(...items.filter(r => r.action !== 'add-evidence' && r.action !== 'withdraw')
      .map(r => `response ${r.id || '?'}: action must be add-evidence or withdraw`));
  }
  return errors;
}

function findingErrors(data: Json, findings: Json[], stage: string): string[] {
  const errors: string[] = [];
  const list = (field: string): unknown[] => Array.isArray(data[field]) ? data[field] : [];
  if (typeof data.summary !== 'string' || !Array.isArray(data.not_checked)) errors.push('summary (string) and not_checked (array) are required');
  const checks = new Set([...catalog().map(check => check.id), ...artifactChecks()]);
  for (const f of findings) {
    const label = `finding ${f.id || '?'}`;
    if (f.check !== null && f.check !== undefined && !checks.has(f.check)) {
      errors.push(`${label}: check '${String(f.check).slice(0, 40)}' is not the ID of a check, such as I102 or documentation, or null`);
    }
    const missing = ['id', 'claim', 'evidence'].filter(field => !isText(f[field]));
    if (missing.length) errors.push(`${label}: ${missing.join(', ')} must be non-empty strings`);
    for (const [field, allowed] of [['type', TYPES], ['impact', IMPACTS], ['origin', ORIGINS]] as const) {
      if (!allowed.includes(f[field])) errors.push(`${label}: ${field} '${String(f[field]).slice(0, 40)}' is not one of ${sorted(allowed).join(', ')}`);
    }
    if (f.needs_decision === true || DECISION_TYPES.includes(f.type)) errors.push(...decisionErrors(f.decision).map(e => `${label}: ${e}`));
  }
  if (/^(?:intent|code(?:-p\d+)?)$/.test(stage)) {
    errors.push(...['coverage', 'sources', 'missing_context', 'files_read', 'files_not_read'].filter(field => !Array.isArray(data[field]))
      .map(field => `${field} array is required`));
  }
  errors.push(...['coverage', 'sources', 'missing_context'].filter(field => field in data && !Array.isArray(data[field]))
    .map(field => `${field} must be an array`));
  for (const entry of list('coverage')) {
    if (!allText(entry, 'check', 'reason') || !COVERAGE.includes(entry.status)) errors.push(`invalid coverage entry ${show(entry)}`);
  }
  for (const entry of list('sources')) {
    if (!allText(entry, 'path', 'revision', 'role', 'reason')) errors.push(`invalid source entry ${show(entry)}`);
    else if (UNSPECIFIC_PATH.test(entry.path)) errors.push(`source path '${entry.path.slice(0, 80)}' must be one exact file path (one entry per file)`);
  }
  for (const entry of list('files_not_read')) {
    if (!allText(entry, 'path', 'reason')) errors.push(`files_not_read entry ${show(entry)} needs path and reason`);
  }
  for (const field of ['not_checked', 'missing_context', 'files_read']) {
    if (list(field).some(value => typeof value !== 'string')) errors.push(`${field} entries must be strings`);
  }
  return errors;
}

/** A decision finding must say what to decide: one plain question, its realistic answers and a recommendation. */
export function decisionErrors(decision: unknown): string[] {
  if (!isObject(decision)) return ['decision must be an object with question, options, recommended and reason'];
  const errors: string[] = [], { question, options, recommended, reason } = decision;
  if (!isText(question) || !question.trim().endsWith('?')) errors.push("decision.question must be one plain question ending with '?'");
  if (!Array.isArray(options) || options.length < 2 || options.length > 3 || !options.every(o => allText(o, 'option', 'pros', 'cons'))) {
    errors.push('decision.options must list 2-3 answers, each an object with non-empty option, pros and cons');
  } else if (recommended !== null && recommended !== undefined &&
      !(Number.isInteger(recommended) && recommended >= 1 && recommended <= options.length)) {
    errors.push('decision.recommended must be the 1-based number of an option, or null');
  }
  if (!isText(reason)) errors.push('decision.reason must say why the recommended option wins, or why the evidence favors none');
  return errors;
}

/** The first errors, on one line. */
export const summarize = (errors: string[]): string => errors.slice(0, 3).join('; ') + (errors.length > 3 ? ` (+${errors.length - 3} more)` : '');
