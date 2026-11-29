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
        // An escape, or a backslash-newline continuing the string.
        out[i] = ' ';
        out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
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
