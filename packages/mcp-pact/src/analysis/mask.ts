/**
 * @fileoverview Blank out everything in Pact source that is not code.
 *
 * A pattern scanner that reads raw source reports the `(+ a b c)` someone
 * wrote in a comment and the `(try (write ...))` quoted in a docstring.
 * `maskNonCode` returns a string of the SAME length in which comments and
 * the contents of string literals are spaces. Offsets and line numbers are
 * unchanged, so a rule can match on the masked text and quote the original.
 *
 * The quote characters themselves are kept: `"abc"` becomes `"   "`, still
 * one token, so the argument count of a form does not change.
 */
export function maskNonCode(source: string): string {
  const out: string[] = new Array<string>(source.length);
  let inString = false;
  let inComment = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (inComment) {
      if (ch === '\n') {
        inComment = false;
        out[i] = ch;
      } else {
        out[i] = ' ';
      }
      continue;
    }
    if (inString) {
      if (ch === '\\' && i + 1 < source.length) {
        out[i] = ' ';
        if (isGapSpace(source[i + 1]!)) {
          // A string gap: backslash, whitespace, backslash. Pact skips the
          // whitespace and carries on with the string after the closing
          // backslash — which is therefore NOT the start of an escape. Read
          // as one, it would swallow the quote that ends the string and hide
          // the code after it.
          let j = i + 1;
          while (j < source.length && isGapSpace(source[j]!)) {
            out[j] = source[j] === '\n' ? '\n' : ' ';
            j++;
          }
          if (j < source.length && source[j] === '\\') {
            out[j] = ' ';
            i = j;
          } else {
            // Not a gap Pact accepts; the file does not load. Stay in step.
            i = j - 1;
          }
          continue;
        }
        // An escape: the next character is part of the string.
        out[i + 1] = ' ';
        i++;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out[i] = ch;
      } else {
        out[i] = ch === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (ch === ';') {
      inComment = true;
      out[i] = ' ';
      continue;
    }
    if (ch === '"') inString = true;
    out[i] = ch;
  }
  return out.join('');
}

/**
 * Whitespace as Pact's string-gap rule sees it: the ASCII whitespace
 * characters and the no-break space (U+00A0).
 */
function isGapSpace(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c === 32 || (c >= 9 && c <= 13) || c === 0xa0;
}
