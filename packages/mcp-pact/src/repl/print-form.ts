/**
 * @fileoverview Reading a `(print (format "…" [...]))` form and what it
 *               printed.
 *
 * pact reports where each printed line came from. The source at that
 * position says what the line is made of: the text of the template, and
 * the expression behind every `{}`. Matching the printed text against the
 * template gives the value each expression had — so a tool can ask "which
 * number here is the value of `(env-gas)`" and get an answer, instead of
 * guessing from the wording which of the numbers on the line is meant.
 *
 * Everything here is a scan by position. What a file prints, and how often,
 * is its own to choose; nothing below backtracks.
 */

import { maskNonCode } from '../analysis/mask.js';
import { matchBrackets, topLevelTokens } from '../analysis/positions.js';

/** Longest source form read. A print is a line or two. */
export const MAX_PRINT_FORM = 4_000;

/** Most arguments read from the list behind a template. */
const MAX_ARGS = 64;

export interface PrintFormat {
  /** The template's text, as pact holds it (escapes resolved). */
  template: string;
  /** The source text of each element of the argument list, in order. */
  args: string[];
}

/**
 * `(print (format "<template>" [<args>]))` → its template and arguments.
 * Null for anything else: a print of a plain string, of a variable, of a
 * concatenation, or a template written with an escape other than `\"` and
 * `\\`.
 */
export function parsePrintFormat(source: string): PrintFormat | null {
  const form = source.trim();
  if (form.length === 0 || form.length > MAX_PRINT_FORM) return null;
  const code = maskNonCode(form);
  const close = matchBrackets(code);
  if (code.charCodeAt(0) !== 40 || close[0] !== form.length - 1) return null;

  const outer = topLevelTokens(code, close, 1, form.length - 1, 3);
  if (outer.length !== 2) return null;
  const [head, call] = outer as [readonly [number, number], readonly [number, number]];
  if (code.slice(head[0], head[1]) !== 'print') return null;
  if (code.charCodeAt(call[0]) !== 40 || close[call[0]] !== call[1] - 1) return null;

  const inner = topLevelTokens(code, close, call[0] + 1, call[1] - 1, 4);
  if (inner.length !== 3) return null;
  const [fn, str, list] = inner as [
    readonly [number, number],
    readonly [number, number],
    readonly [number, number]
  ];
  if (code.slice(fn[0], fn[1]) !== 'format') return null;
  if (
    code.charCodeAt(str[0]) !== 34 ||
    str[1] - str[0] < 2 ||
    code.charCodeAt(str[1] - 1) !== 34
  ) {
    return null;
  }
  if (code.charCodeAt(list[0]) !== 91 || close[list[0]] !== list[1] - 1) return null;

  const template = unescape(form.slice(str[0] + 1, str[1] - 1));
  if (template === null) return null;

  const tokens = topLevelTokens(code, close, list[0] + 1, list[1] - 1, MAX_ARGS + 1);
  const args: string[] = [];
  for (const [a, b] of tokens) {
    const first = code.charCodeAt(a);
    if (first === 34 || first === 40 || first === 91 || first === 123) {
      // A string or a bracketed group is one element, commas and all.
      args.push(form.slice(a, b));
      continue;
    }
    // Elements may be separated by commas as well as by whitespace.
    for (const part of form.slice(a, b).split(',')) {
      if (part.length > 0) args.push(part);
    }
  }
  if (args.length > MAX_ARGS) return null;
  return { template, args };
}

/** A string literal's text with `\"` and `\\` resolved; null on any other escape. */
function unescape(raw: string): string | null {
  if (!raw.includes('\\')) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next !== '"' && next !== '\\') return null;
    out += next;
    i++;
  }
  return out;
}

/**
 * Where each `{}` of `template` landed in `printed`, as `[start, end)`
 * ranges — or null when the text is not this template filled in, or can be
 * read as this template filled in more than one way.
 *
 * A value may itself contain the literal text that follows its
 * placeholder: `"{} gas {}"` printed as `"1 gas 2 gas 3"` is `1` and
 * `2 gas 3`, or `1 gas 2` and `3`. The text is therefore matched twice,
 * once taking every literal at its first possible place and once at its
 * last. Those are the two extremes of every possible reading, so when
 * they agree there is only one — and when they do not, the answer is null.
 */
export function locateValues(
  template: string,
  printed: string
): Array<readonly [number, number]> | null {
  const segments = template.split('{}');
  const last = segments.length - 1;
  const head = segments[0]!;
  const tail = segments[last]!;
  if (last === 0) return printed === template ? [] : null;
  if (!printed.startsWith(head) || !printed.endsWith(tail)) return null;
  const tailStart = printed.length - tail.length;
  if (tailStart < head.length) return null;

  // Start of each literal segment: the first is at 0, the last at tailStart.
  const first = new Array<number>(segments.length);
  const latest = new Array<number>(segments.length);
  first[0] = latest[0] = 0;
  first[last] = latest[last] = tailStart;

  let pos = head.length;
  for (let i = 1; i < last; i++) {
    const segment = segments[i]!;
    // Two placeholders with nothing between them cannot be told apart.
    if (segment.length === 0) return null;
    const at = printed.indexOf(segment, pos);
    if (at < 0 || at + segment.length > tailStart) return null;
    first[i] = at;
    pos = at + segment.length;
  }
  let limit = tailStart;
  for (let i = last - 1; i >= 1; i--) {
    const segment = segments[i]!;
    if (limit - segment.length < head.length) return null;
    const at = printed.lastIndexOf(segment, limit - segment.length);
    if (at < head.length) return null;
    latest[i] = at;
    limit = at;
  }
  for (let i = 1; i < last; i++) {
    if (first[i] !== latest[i]) return null;
  }

  const ranges: Array<readonly [number, number]> = [];
  for (let i = 1; i <= last; i++) {
    ranges.push([first[i - 1]! + segments[i - 1]!.length, first[i]!]);
  }
  return ranges;
}
