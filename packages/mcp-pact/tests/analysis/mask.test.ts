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
});
