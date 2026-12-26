// Why an agent CLI stopped, and whether it is worth trying again.
import { isFile, lines, read } from './text.mts';
import { redact } from './workspace.mts';

// Failures that waiting a few minutes does not fix, even when the message also mentions a limit or a status code.
const PERMANENT = new RegExp(String.raw`(?:usage|session|weekly|monthly|spending|5-hour) limit|hit your (?:\w+ )?limit` +
  String.raw`|limit\b.{0,40}\bresets?\b|quota|credit balance|billing|(?:error|status|http)\D{0,20}40[013]\b|authenticat|unauthorized` +
  '|invalid api key|prompt is too long|context (?:window|length)', 'i');
const TEMPORARY = new RegExp(String.raw`(?:error|status|http)\D{0,20}(?:408|429|5\d\d)\b|rate.?limit|too many requests|overloaded|at capacity` +
  '|temporarily unavailable|service unavailable|bad gateway|internal server error|timed? ?out' +
  '|connection (?:error|reset|refused|closed|aborted)|error connecting|network error|fetch failed|socket hang up' +
  '|stream disconnected|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND', 'i');
const ERROR_LINE = /^[^a-z]*(?:api )?(?:error|fatal|failed)\b/i; // also after a timestamp or bracket

/**
 * The line that says why a CLI stopped: the last error among the closing lines, else the last line.
 *
 * Codex logs its whole run, so everything before the end may be reviewed code that mentions timeouts or quotas.
 */
export function finalError(text: string): string {
  const closing = lines(text).map(line => line.trim()).filter(Boolean).slice(-5);
  return closing.findLast(line => ERROR_LINE.test(line)) ?? closing.at(-1) ?? '';
}

/** Whether a failure may go away by itself in a few minutes. An unknown failure is not repeated. */
export const isTemporary = (message: string): boolean => TEMPORARY.test(message) && !PERMANENT.test(message);

/** The last error in each place where a CLI may explain itself. Some print the cause as their answer; Codex, in the log. */
export const finalErrors = (stderr: string, out: string): string[] =>
  [stderr, ...[out, `${out}.log`].filter(isFile).map(read)].map(finalError).filter(Boolean);

/** Why a CLI failed, such as a rejected sign-in. */
export function failureReason(stderr: string, out: string): string {
  const found = finalErrors(stderr, out);
  // A line that names an error, before a mere warning.
  const named = found.find(line => [ERROR_LINE, PERMANENT, TEMPORARY].some(pattern => pattern.test(line)));
  return redact(named ?? found[0] ?? 'without a message').slice(0, 300); // cut last: half a URL would keep its password
}

/** The first line of a non-answer that looks like an error, so the status shows the actual cause. */
export const firstErrorLine = (text: string): string => redact(lines(text).find(line =>
  /\berror\b|denied|not permitted|read-only|\bblocked\b|execution policy/i.test(line))?.trim() ?? '').slice(0, 200);
