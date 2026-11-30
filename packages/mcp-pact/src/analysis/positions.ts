/**
 * @fileoverview Position lookups that stay linear on large or hostile input.
 *
 * A scanner that re-walks the source for every match — to count lines, or to
 * find the `)` that closes a `(` — is quadratic: a 2 MB file of nothing but
 * `(+ ` kept one rule busy for minutes. Both lookups are built once here in
 * a single pass and then answered from a table.
 */

/** 1-based line number of any index, by binary search over line starts. */
export function createLineIndex(text: string): (index: number) => number {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return (index) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/**
 * For every opening bracket in `code` — `(`, `[` or `{` — the index of the
 * bracket that closes it (-1 when it is never closed). `code` must already
 * have comments and strings blanked.
 *
 * Each kind is matched on its own, against brackets of the same kind only.
 * In ordinary Pact the three kinds nest properly and this is the same
 * answer as one shared stack. They do not always nest: inside a
 * `@model [...]` annotation a `{` or a `}` may stand alone (measured on
 * pact 5.4: `@model [{(})]` loads). On a shared stack such a brace closed
 * the parenthesis around it early and hid the rest of the form. Kept apart,
 * a stray brace can only ever affect other braces.
 */
export function matchBrackets(code: string): Int32Array {
  const close = new Int32Array(code.length).fill(-1);
  const parens: number[] = [];
  const squares: number[] = [];
  const braces: number[] = [];
  for (let i = 0; i < code.length; i++) {
    switch (code.charCodeAt(i)) {
      case 40:
        parens.push(i);
        break;
      case 91:
        squares.push(i);
        break;
      case 123:
        braces.push(i);
        break;
      case 41:
        if (parens.length > 0) close[parens.pop()!] = i;
        break;
      case 93:
        if (squares.length > 0) close[squares.pop()!] = i;
        break;
      case 125:
        if (braces.length > 0) close[braces.pop()!] = i;
        break;
    }
  }
  return close;
}

/** A half-open range `[start, end)` of `code`. */
export type Range = readonly [number, number];

/**
 * The first `limit` top-level tokens of `code[start, end)`, as ranges.
 *
 * Tokens are not split on whitespace alone, because Pact does not need any:
 * a bracket, a quote or a tick ends the token before it; a bracketed group,
 * a string, a number and a symbol literal are each a token of their own.
 * `GOV()` is two tokens; `b(f c)`, `'a'b`, `1-1` and `1a` are two arguments
 * each. (This follows the cases Pact's lexer was checked against;
 * it is a scanner's approximation of that lexer, not a copy of it.)
 *
 * A group or a string is stepped over through the bracket table, so reading
 * the tokens of a form does not walk into the forms nested inside it. That
 * is what keeps a rule linear on deeply nested input: each form reads only
 * its own top level.
 */
export function topLevelTokens(
  code: string,
  close: Int32Array,
  start: number,
  end: number,
  limit: number
): Range[] {
  const tokens: Range[] = [];
  let i = start;
  while (i < end && tokens.length < limit) {
    const c = code.charCodeAt(i);
    if (isSpace(c)) {
      i++;
      continue;
    }
    const tokenStart = i;
    if (c === 40 || c === 91 || c === 123) {
      const j = close[i]!;
      i = j === -1 || j >= end ? end : j + 1;
    } else if (c === 34) {
      const j = code.indexOf('"', i + 1);
      i = j === -1 || j >= end ? end : j + 1;
    } else if (c === 41 || c === 93 || c === 125) {
      // A stray closing bracket is taken alone so the scan always advances.
      i++;
    } else if (isDigit(c) || (c === 45 && isDigit(code.charCodeAt(i + 1)))) {
      // A number: an optional sign, digits and decimal points, and nothing
      // else. `1-1` is the numbers 1 and -1; `1a` is 1 and the name `a`.
      i++;
      while (i < end && (isDigit(code.charCodeAt(i)) || code.charCodeAt(i) === 46)) i++;
    } else if (c === 39) {
      // A symbol literal: a tick, then letters, digits, `-` and `_`.
      i++;
      while (i < end && isTickChar(code.charCodeAt(i))) i++;
    } else {
      // A name runs to the next whitespace, bracket, quote or tick.
      i++;
      while (i < end && !isDelimiter(code.charCodeAt(i)) && code.charCodeAt(i) !== 39) i++;
    }
    tokens.push([tokenStart, i]);
  }
  return tokens;
}

/** Whitespace, as Pact's lexer defines it. */
function isSpace(c: number): boolean {
  return c === 32 || (c >= 9 && c <= 13);
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isTickChar(c: number): boolean {
  return (
    isDigit(c) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 45 ||
    c === 95
  );
}

function isDelimiter(c: number): boolean {
  return (
    isSpace(c) ||
    c === 40 || c === 41 || c === 91 || c === 93 || c === 123 || c === 125 ||
    c === 34
  );
}

/**
 * Pact's identifier, as a pattern source (Lexer.x `@ident`): a letter or
 * symbol character, then letters, digits and symbol characters.
 */
export const IDENT = '[A-Za-z%#+\\-_&$@<>=^?*!|/~][A-Za-z0-9%#+\\-_&$@<>=^?*!|/~]*';

/** Lookahead: the name before it has ended (no identifier character follows). */
export const IDENT_END = '(?![A-Za-z0-9%#+\\-_&$@<>=^?*!|/~])';

/** Whether a sorted list of positions has one inside `[start, end)`. */
export function firstIn(
  sorted: readonly number[],
  start: number,
  end: number
): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < start) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length && sorted[lo]! < end ? sorted[lo]! : -1;
}

/**
 * First character outside Latin-1 (beyond U+00FF), or null.
 *
 * The scanner vouches only for source it is certain to read exactly as the
 * interpreter does, and that is Latin-1 text. A file holding any other
 * character is not judged: the scan fails it and says which character.
 */
export function findUnreadableCharacter(
  text: string
): { index: number; codePoint: number; count: number } | null {
  let first = -1;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit <= 0xff) continue;
    if (first < 0) first = i;
    count++;
    // A surrogate pair is one character.
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
  }
  if (first < 0) return null;
  return {
    index: first,
    codePoint: text.codePointAt(first) ?? text.charCodeAt(first),
    count
  };
}
