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

    // One finding per file, and it says how many there are to replace: a
    // file with hundreds (a dash in every comment) is one job, not hundreds.
    test('one finding for the file, with the count; an emoji is one character', () => {
      const analysis = analyzeTraps(
        '(module m G\n  ; a \u2014 b \u2014 c\n  ; \u{1F534} d\n  (defcap G () (enforce false "x")))'
      );
      const found = analysis.traps.filter(
        (t) => t.kind === 'UNREADABLE_CHARACTER'
      );
      expect(found).toHaveLength(1);
      expect(found[0]!.line).toBe(2);
      expect(found[0]!.message).toContain('U+2014');
      expect(found[0]!.message).toContain('the first of 3 in this file');
      expect(found[0]!.fix).toContain('all 3');
    });

    test('a single character is not described as one of several', () => {
      const [found] = analyzeTraps('(defun f () 1) ; a \u2014 b').traps;
      expect(found!.message).toContain('U+2014');
      expect(found!.message).not.toContain('the first of');
      expect(found!.fix).toBe('Replace the character with ASCII, then scan again.');
    });

    // Half a surrogate pair is still a character the scanner cannot vouch
    // for, and counting must not skip or double-count around one.
    test('lone surrogates are counted one each, a pair once', () => {
      const count = (src: string) =>
        /first of (\d+)/.exec(analyzeTraps(src).traps[0]!.message)?.[1];
      expect(count('; \ud83d x \udd34 y')).toBe('2');
      expect(count('; \ud83d\udd34 \ud83d')).toBe('2');
      expect(count('; \udd34\ud83d \u2014')).toBe('3');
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

    test('many unclosed module headers sharing one capability', () => {
      within(
        3_000,
        '(module a b'.repeat(90_000) + '(defcap b' + ' '.repeat(1_000_000) + ')'
      );
    });

    test('2 MB of brackets of every kind, unbalanced', () => {
      within(3_000, '([{'.repeat(340_000) + ')]}'.repeat(100_000));
    });
  });

  // Every source below is valid Pact (each was loaded with pact 5.4), and
  // each once slipped past a rule.
  describe('forms written the way Pact allows, not the way a scanner hopes', () => {
    test('no space between a name and its parameter list', () => {
      expect(kinds('(module m GOV (defcap GOV() true))')).toEqual([
        'GOVERNANCE_ALWAYS_TRUE'
      ]);
      expect(kinds('(module m GOV (defcap GOV ()true))')).toEqual([
        'GOVERNANCE_ALWAYS_TRUE'
      ]);
      expect(kinds('(module m GOV (defcap GOV:bool() true))')).toEqual([
        'GOVERNANCE_ALWAYS_TRUE'
      ]);
    });

    test('a governance name using the symbol characters Pact allows', () => {
      expect(kinds('(module m _GOV (defcap _GOV () true))')).toEqual([
        'GOVERNANCE_ALWAYS_TRUE'
      ]);
      expect(kinds('(module m GOV-2 (defcap GOV-2 () true))')).toEqual([
        'GOVERNANCE_ALWAYS_TRUE'
      ]);
    });

    // `GOV!` is the governance; `GOV` is a different, harmless capability.
    test('a longer name is not mistaken for a shorter one that precedes it', () => {
      const traps = analyzeTraps(
        '(module m GOV!\n  (defcap GOV () (enforce false ""))\n  (defcap GOV! () true))'
      ).traps;
      expect(traps).toHaveLength(1);
      expect(traps[0]).toMatchObject({ kind: 'GOVERNANCE_ALWAYS_TRUE', line: 3 });
      expect(traps[0]!.message).toContain("'GOV!'");
      // …and the other way round: the real governance is sound.
      expect(
        kinds('(module m GOV (defcap GOV () (enforce false "")) (defcap GOV! () true))')
      ).toEqual([]);
    });

    test('an operator call with no whitespace around its arguments', () => {
      expect(kinds('(and(a)(b)(c))')).toEqual(['NON_BINARY_OPERATOR']);
      expect(kinds('(+ a b(f c))')).toEqual(['NON_BINARY_OPERATOR']);
      expect(kinds('(+ "a""b""c")')).toEqual(['NON_BINARY_OPERATOR']);
      expect(kinds('(*[1][2][3])')).toEqual(['NON_BINARY_OPERATOR']);
    });

    test('an identifier that merely starts with an operator is not that operator', () => {
      expect(kinds('(+foo a b c)')).toEqual([]);
      expect(kinds('(and-then a b c)')).toEqual([]);
      expect(kinds('(or? a b c)')).toEqual([]);
      expect(kinds('(try! (write t k v))')).toEqual([]);
    });

    // A string may be continued across lines with a backslash, whitespace
    // and a second backslash. The second backslash is not an escape: the
    // quote after it ends the string, and what follows is code.
    test('code after a continued docstring is still code', () => {
      const src =
        '(module m GOV\n  @doc "x \\\n  \\"\n  (defcap GOV () true)\n  (defun f () 1))';
      const traps = analyzeTraps(src).traps;
      expect(traps.map((t) => [t.kind, t.line])).toEqual([
        ['GOVERNANCE_ALWAYS_TRUE', 4]
      ]);
    });

    test('a continued string whose text holds a trap is still text', () => {
      const src = '(defun f () "see \\\n     \\(+ 1 2 3) for the wrong way" 1)';
      expect(kinds(src)).toEqual([]);
    });
  });

  describe('a file with very many findings', () => {
    test('returns the first 200 and says how many there are', () => {
      const analysis = analyzeTraps('(create-pact-guard "g")\n'.repeat(1_000));
      expect(analysis.count).toBe(1_000);
      expect(analysis.traps).toHaveLength(200);
      expect(analysis.traps[199]!.line).toBe(200);
    });

    test('on one enormous line, quickly', () => {
      const started = Date.now();
      const analysis = analyzeTraps('(create-module-guard "")'.repeat(87_000));
      expect(analysis.count).toBe(87_000);
      expect(analysis.traps[0]!.snippet.length).toBeLessThanOrEqual(401);
      expect(Date.now() - started).toBeLessThan(3_000);
    });
  });

  // More valid Pact (each loaded, or failed as described, on pact 5.4) that
  // a later version of the scanner still misread.
  describe('token boundaries without whitespace', () => {
    test('a no-break space inside a string gap', () => {
      const src =
        '(module m GOV\n  "d\\\u00a0\\"\n  (defcap GOV () true)\n  (defun f () 1))';
      expect(analyzeTraps(src).traps.map((t) => [t.kind, t.line])).toEqual([
        ['GOVERNANCE_ALWAYS_TRUE', 3]
      ]);
    });

    test('unclosed brackets of another kind do not hide the form around them', () => {
      const src = `(module m GOV (defcap GOV () @model [${'{'.repeat(65)}] true) (defun f () 1))`;
      expect(kinds(src)).toEqual(['GOVERNANCE_ALWAYS_TRUE']);
      const deeper = `(module m GOV (defcap GOV () @model [${'{'.repeat(5_000)}] true))`;
      expect(kinds(deeper)).toEqual(['GOVERNANCE_ALWAYS_TRUE']);
    });

    test('symbol literals are tokens of their own', () => {
      expect(kinds("(+ 'a 'b 'c)")).toEqual(['NON_BINARY_OPERATOR']);
      expect(kinds("(+'a 'b 'c)")).toEqual(['NON_BINARY_OPERATOR']);
      expect(kinds("(+ a'b'c)")).toEqual(['NON_BINARY_OPERATOR']);
      expect(kinds("(+ 'a 'b)")).toEqual([]);
    });

    test('a number ends where the next one begins', () => {
      expect(kinds('(+ 1-1 2)')).toEqual(['NON_BINARY_OPERATOR']);
      expect(kinds('(+ 1.0-1.0 2.0)')).toEqual(['NON_BINARY_OPERATOR']);
      expect(kinds('(+ 1 -1)')).toEqual([]);
      expect(kinds('(+ a-1 2)')).toEqual([]);
      expect(kinds('(+ my-var-2 x)')).toEqual([]);
    });

    test('many closers with nothing to close cost nothing', () => {
      const started = Date.now();
      analyzeTraps('{'.repeat(400_000) + ')'.repeat(400_000) + ']'.repeat(400_000));
      analyzeTraps('('.repeat(300_000) + '}'.repeat(300_000) + ')'.repeat(300_000));
      expect(Date.now() - started).toBeLessThan(3_000);
    });
  });

  // Inside `@model [...]` a brace may stand alone (each source below loads
  // on pact 5.4). Matched on one stack with the other brackets, such a brace
  // closed the parenthesis around it and hid the rest of the form.
  describe('free-standing braces inside @model', () => {
    test('in the module header, before the governance capability', () => {
      expect(
        kinds('(module m GOV @model [{(})] (defcap GOV () true) (defun f () 1))')
      ).toEqual(['GOVERNANCE_ALWAYS_TRUE']);
    });

    test('inside the governance capability itself', () => {
      expect(
        kinds('(module m GOV (defcap GOV () @model [{(})] true) (defun f () 1))')
      ).toEqual(['GOVERNANCE_ALWAYS_TRUE']);
    });

    test('closing brace first, and braces left open', () => {
      expect(
        kinds('(module m GOV (defcap GOV () @model [ } { ] true) (defun f () 1))')
      ).toEqual(['GOVERNANCE_ALWAYS_TRUE']);
      expect(
        kinds('(module m GOV @model [{ { {] (defcap GOV () true) (defun f () (+ 1 2 3)))')
      ).toEqual(['GOVERNANCE_ALWAYS_TRUE', 'NON_BINARY_OPERATOR']);
    });

    test('a stray brace does not hide a write inside try further on', () => {
      expect(
        kinds('(module m G @model [}] (defcap G () (enforce false "")) (defun f () (try 0 (write t "k" {"v": 1}))))')
      ).toEqual(['TRY_DML']);
    });

    test('ordinary nested brackets are matched as before', () => {
      expect(kinds('(+ {"a": [1 (f 2)]} [(g {"b": 3})] 4)')).toEqual([
        'NON_BINARY_OPERATOR'
      ]);
      expect(kinds('(+ {"a": [1 (f 2)]} [(g {"b": 3})])')).toEqual([]);
    });
  });

  describe('numbers and symbol literals are whole tokens', () => {
    test('a number followed directly by a name', () => {
      expect(kinds('(+ 1a 2)')).toEqual(['NON_BINARY_OPERATOR']);
      expect(kinds('(+ 1.5x)')).toEqual([]);
    });

    test('a symbol literal followed directly by a name', () => {
      expect(kinds("(+ 'a+b 1)")).toEqual(['NON_BINARY_OPERATOR']);
      expect(kinds("(+ 'my-key_1 1)")).toEqual([]);
    });

    test('ordinary names with digits and hyphens stay whole', () => {
      expect(kinds('(- end-1 start)')).toEqual([]);
      expect(kinds('(+ x-2 y)')).toEqual([]);
      expect(kinds('(- 5 -1)')).toEqual([]);
      expect(kinds('(* rate-2024 amount)')).toEqual([]);
      expect(kinds('(+ -x 1)')).toEqual([]);
      expect(kinds('(+ 1.5 2.5)')).toEqual([]);
    });
  });
});
