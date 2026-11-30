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
 */
export function matchBrackets(code: string): Int32Array {
  const close = new Int32Array(code.length).fill(-1);
  const stack: number[] = [];
  // How many openers of each kind are on the stack. A closer with no opener
  // of its kind is ignored outright, so the search below only ever runs
  // when it will find one — and what it pops, it never visits again.
  const open = { 40: 0, 91: 0, 123: 0 } as Record<number, number>;
  for (let i = 0; i < code.length; i++) {
    const c = code.charCodeAt(i);
    if (c === 40 || c === 91 || c === 123) {
      stack.push(i);
      open[c]!++;
    } else if (c === 41 || c === 93 || c === 125) {
      const want = c === 41 ? 40 : c === 93 ? 91 : 123;
      if (open[want] === 0) continue;
      // Close the nearest opener of this kind; openers of another kind above
      // it were never closed.
      for (;;) {
        const top = stack.pop()!;
        const kind = code.charCodeAt(top);
        open[kind]!--;
        if (kind === want) {
          close[top] = i;
          break;
        }
      }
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
 * a bracket, a quote or a tick ends the token before it, a bracketed group
 * or a string is a token of its own, and a number ends where the next one
 * begins. `GOV()` is two tokens; `b(f c)`, `'a'b` and `1-1` are two
 * arguments each. (This follows the cases Pact's lexer was checked against;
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
    } else {
      // An atom runs to the next whitespace, bracket, quote or tick. A tick
      // starts a symbol literal, which is a token of its own: `'a'b` is two.
      // A number ends before a `-` that begins the next one: `1-1` is the
      // two arguments 1 and -1.
      const numeric = isDigit(c) || (c === 45 && isDigit(code.charCodeAt(i + 1)));
      i++;
      while (i < end) {
        const d = code.charCodeAt(i);
        if (isDelimiter(d) || d === 39) break;
        if (numeric && d === 45 && isDigit(code.charCodeAt(i + 1))) break;
        i++;
      }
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
): { index: number; codePoint: number } | null {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0xff) {
      return { index: i, codePoint: text.codePointAt(i) ?? text.charCodeAt(i) };
    }
  }
  return null;
}
