/**
 * @fileoverview analyzeTraps on source given inline: the cases that are
 *               awkward as fixture files, and the cost on hostile input.
 */

import { describe, test, expect } from 'vitest';
import { analyzeTraps } from '../../src/analysis/traps.js';

const kinds = (src: string) => analyzeTraps(src).traps.map((t) => t.kind);

describe('analyzeTraps', () => {
  describe('governance that always passes', () => {
    test('with a return-type annotation on the capability', () => {
      expect(kinds('(module m GOV (defcap GOV:bool () true))')).toEqual([
        'GOVERNANCE_ALWAYS_TRUE'
      ]);
    });

    test('with a docstring and annotations before the body', () => {
      expect(
        kinds('(module m GOV (defcap GOV () @doc "open" @event true))')
      ).toEqual(['GOVERNANCE_ALWAYS_TRUE']);
    });

    test('a real check is not flagged', () => {
      expect(
        kinds('(module m GOV (defcap GOV () (enforce-keyset "ks")))')
      ).toEqual([]);
      expect(
        kinds('(module m GOV (defcap GOV () (enforce false "frozen")))')
      ).toEqual([]);
    });

    test('a body that does more than `true` is not flagged', () => {
      expect(
        kinds('(module m GOV (defcap GOV () (enforce-keyset "ks") true))')
      ).toEqual([]);
    });

    test('only the capability the header names counts', () => {
      expect(
        kinds('(module m GOV (defcap GOV () (enforce-keyset "k")) (defcap OTHER () true))')
      ).toEqual([]);
    });
  });

  describe('pact-id as an access check', () => {
    test('on either side of the comparison', () => {
      expect(kinds('(enforce (= (pact-id) id) "no")')).toEqual(['BARE_PACT_ID']);
      expect(kinds('(enforce (= id (pact-id)) "no")')).toEqual(['BARE_PACT_ID']);
      expect(kinds('(enforce (!= "" (pact-id)) "no")')).toEqual(['BARE_PACT_ID']);
    });

    test('reading the pact id without enforcing on it is not flagged', () => {
      expect(kinds('(let ((id (pact-id))) id)')).toEqual([]);
      expect(kinds('(enforce (> amount 0.0) (format "{}" [(pact-id)]))')).toEqual([]);
    });
  });

  describe('writes inside try', () => {
    test('a write nested in several try forms is reported once', () => {
      const traps = analyzeTraps('(try 0 (try 1 (write t k {"v": 1})))').traps;
      expect(traps).toHaveLength(1);
      expect(traps[0]!.kind).toBe('TRY_DML');
    });

    test('a write after the try form has closed is not reported', () => {
      expect(kinds('(try 0 (read t k))\n(write t k {"v": 1})')).toEqual([]);
    });
  });

  describe('operator arity', () => {
    test('a nested call, a list and an object are one argument each', () => {
      expect(kinds('(+ (f a b c) [1 2 3])')).toEqual([]);
      expect(kinds('(+ {"a": 1, "b": 2} {"c": 3})')).toEqual([]);
      expect(kinds('(+ (f a) [1 2] {"k": 1})')).toEqual(['NON_BINARY_OPERATOR']);
    });

    test('partial application and unary minus are fine', () => {
      expect(kinds('(map (+ 1) xs)')).toEqual([]);
      expect(kinds('(- x)')).toEqual([]);
      expect(kinds('(fold (and) true xs)')).toEqual([]);
    });
  });

  // The scanner vouches only for source it is certain to read exactly as
  // the interpreter does: Latin-1. Anything else is not judged, and fails.
  describe('characters outside Latin-1', () => {
    test('one such character anywhere fails the scan', () => {
      const src =
        '(module m GOV\n  (defcap GOV () (enforce-keyset "k"))\n  ; a note \u2014 with a dash\n)';
      const analysis = analyzeTraps(src);
      expect(analysis.hasCritical).toBe(true);
      expect(analysis.traps[0]).toMatchObject({
        kind: 'UNREADABLE_CHARACTER',
        severity: 'critical',
        line: 3
      });
      expect(analysis.traps[0]!.message).toContain('U+2014');
    });

    test('in a string too', () => {
      expect(kinds('(defun f () "cafć")')).toEqual(['UNREADABLE_CHARACTER']);
    });

    test('Latin-1 text is read normally', () => {
      expect(kinds('(defun f () "café ©")')).toEqual([]);
    });
  });

  // A scan must not be something a file can stall. Each of these took
  // minutes, or would have, when a rule re-walked the source per match.
  describe('cost on hostile input', () => {
    const within = (ms: number, src: string) => {
      const started = Date.now();
      analyzeTraps(src);
      expect(Date.now() - started).toBeLessThan(ms);
    };

    test('2 MB of unclosed operator forms', () => {
      within(3_000, '(+ '.repeat(680_000));
    });

    test('deeply nested closed operator forms', () => {
      const n = 200_000;
      within(3_000, '(+ 1 '.repeat(n) + '1' + ')'.repeat(n));
    });

    test('deeply nested try and enforce forms', () => {
      const n = 100_000;
      within(3_000, '(try 0 '.repeat(n) + '(write t k v)' + ')'.repeat(n));
      within(3_000, '(enforce '.repeat(n) + '(read t k)' + ')'.repeat(n));
    });

    test('many module headers and governance capabilities', () => {
      within(3_000, '(module m G (defcap G () true) '.repeat(60_000));
    });

    test('2 MB of brackets of every kind, unbalanced', () => {
      within(3_000, '([{'.repeat(340_000) + ')]}'.repeat(100_000));
    });
  });
});
