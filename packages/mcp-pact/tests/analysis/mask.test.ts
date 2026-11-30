/**
 * @fileoverview maskNonCode: comments and string contents become spaces,
 *               everything keeps its position.
 */

import { describe, test, expect } from 'vitest';
import { maskNonCode } from '../../src/analysis/mask.js';

describe('maskNonCode', () => {
  test('keeps the length and every newline', () => {
    const src = '(a "b\nc") ; d\n(e)\n';
    const out = maskNonCode(src);
    expect(out.length).toBe(src.length);
    expect([...out].filter((c) => c === '\n').length).toBe(3);
  });

  test('blanks a comment to the end of its line', () => {
    expect(maskNonCode('(f) ; (+ 1 2 3)\n(g)')).toBe('(f)            \n(g)');
  });

  test('blanks string contents and keeps the quotes', () => {
    expect(maskNonCode('(f "(+ 1 2 3)" x)')).toBe('(f "         " x)');
  });

  test('a semicolon inside a string does not start a comment', () => {
    expect(maskNonCode('(f "a;b" (g))')).toBe('(f "   " (g))');
  });

  test('an escaped quote does not end the string', () => {
    expect(maskNonCode('(f "a\\"(x)" (g))')).toBe('(f "      " (g))');
  });

  test('a quote inside a comment does not start a string', () => {
    expect(maskNonCode('; say "hi\n(+ 1 2 3)')).toBe('         \n(+ 1 2 3)');
  });

  test('a backslash-newline continues the string onto the next line', () => {
    const src = '(f "one \\\n  (+ 1 2 3)" (g))';
    const out = maskNonCode(src);
    expect(out).not.toContain('+');
    expect(out.endsWith('" (g))')).toBe(true);
    expect(out.length).toBe(src.length);
  });

  // Pact's string gap: backslash, whitespace, backslash. The closing
  // backslash ends the gap; it does not escape what follows.
  test('a string gap does not swallow the quote that ends the string', () => {
    const src = '(f "a \\\n   \\" (g))';
    const out = maskNonCode(src);
    expect(out.endsWith('" (g))')).toBe(true);
    expect(out.length).toBe(src.length);
    expect([...out].filter((c) => c === '\n').length).toBe(1);
  });

  test('a string continues after a gap', () => {
    const src = '(f "a \\\n   \\(+ 1 2 3) b" (g))';
    const out = maskNonCode(src);
    expect(out).not.toContain('+');
    expect(out.endsWith('" (g))')).toBe(true);
  });

  test('a gap may hold spaces, tabs and several newlines', () => {
    const src = '(f "a \\ \t\n\n  \\b" (g))';
    expect(maskNonCode(src).endsWith('" (g))')).toBe(true);
  });

  test('a no-break space is whitespace inside a string gap', () => {
    const src = '(f "a\\\u00a0\\" (g))';
    expect(maskNonCode(src).endsWith('" (g))')).toBe(true);
  });
});
