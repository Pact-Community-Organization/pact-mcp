/**
 * @fileoverview Unit tests for reading a `(print (format …))` form and
 *               matching what it printed against its template.
 */

import { describe, test, expect } from 'vitest';
import {
  locateValues,
  parsePrintFormat,
  MAX_PRINT_FORM
} from '../../src/repl/print-form.js';

describe('parsePrintFormat', () => {
  test('the template and each argument, in order', () => {
    expect(
      parsePrintFormat('(print (format "GAS {}: {} of {}" [label (env-gas) 150000]))')
    ).toEqual({
      template: 'GAS {}: {} of {}',
      args: ['label', '(env-gas)', '150000']
    });
  });

  test('arguments separated by commas, groups kept whole', () => {
    expect(
      parsePrintFormat('(print (format "{} {} {}" [(- a (env-gas)), [1 2] , "x y"]))')
    ).toEqual({
      template: '{} {} {}',
      args: ['(- a (env-gas))', '[1 2]', '"x y"']
    });
  });

  // Splitting every argument on commas shifted the arguments by one, so
  // the budget was read where the gas reading stood.
  test('a comma inside a string, an object or a nested list is not a separator', () => {
    expect(
      parsePrintFormat(
        '(print (format "GAS {}: {} of {}" ["alice, bob" (env-gas) 150000]))'
      )!.args
    ).toEqual(['"alice, bob"', '(env-gas)', '150000']);
    expect(
      parsePrintFormat(
        '(print (format "{} {} {} {}" [{"a": 1, "b": 2},[1, 2] (at 0 [1,2]) x,y]))'
      )!.args
    ).toEqual(['{"a": 1, "b": 2}', '[1, 2]', '(at 0 [1,2])', 'x', 'y']);
  });

  test('spread over lines, with comments', () => {
    expect(
      parsePrintFormat(
        '(print ; a note (env-gas)\n  (format "gas: {}"\n    [(env-gas)])) '
      )
    ).toEqual({ template: 'gas: {}', args: ['(env-gas)'] });
  });

  test('escaped quotes and backslashes are resolved; other escapes are refused', () => {
    expect(parsePrintFormat('(print (format "a \\"b\\" \\\\ {}" [x]))')).toEqual({
      template: 'a "b" \\ {}',
      args: ['x']
    });
    expect(parsePrintFormat('(print (format "a\\n{}" [x]))')).toBeNull();
  });

  test('brackets and a semicolon inside the template do not confuse it', () => {
    expect(parsePrintFormat('(print (format "a) [b ; c {}" [x]))')).toEqual({
      template: 'a) [b ; c {}',
      args: ['x']
    });
  });

  test.each([
    ['a plain string', '(print "gas 5")'],
    ['a variable', '(print msg)'],
    ['a concatenation', '(print (+ "gas " (int-to-str 10 (env-gas))))'],
    ['a template that is not a literal', '(print (format tmpl [(env-gas)]))'],
    ['arguments that are not a list', '(print (format "{}" args))'],
    ['another function', '(print (concat ["a" "b"]))'],
    ['format with a fourth form', '(print (format "{}" [x] y))'],
    ['two forms', '(print (format "{}" [x])) (print 1)'],
    ['an unclosed form', '(print (format "{}" [x])'],
    ['not a print', '(expect "x" true (format "{}" [x]))'],
    ['nothing', '   '],
    ['a form past the size limit', `(print (format "${'x'.repeat(MAX_PRINT_FORM)}{}" [x]))`],
    ['more arguments than are read', `(print (format "{}" [${'x '.repeat(70)}]))`]
  ])('%s is not read', (_name, source) => {
    expect(parsePrintFormat(source)).toBeNull();
  });
});

describe('locateValues', () => {
  const values = (template: string, printed: string) =>
    locateValues(template, printed)?.map(([a, b]) => printed.slice(a, b)) ?? null;

  test('each placeholder, by position', () => {
    expect(values('GAS {}: {} of {}', 'GAS claim: 412 of 150000')).toEqual([
      'claim',
      '412',
      '150000'
    ]);
    expect(values('{} gas', '412 gas')).toEqual(['412']);
    expect(values('gas {}', 'gas 412')).toEqual(['412']);
    expect(values('{}', '[1, 2]')).toEqual(['[1, 2]']);
  });

  test('a template without a placeholder matches only itself', () => {
    expect(locateValues('gas limit raised', 'gas limit raised')).toEqual([]);
    expect(locateValues('gas limit raised', 'gas limit raised 5')).toBeNull();
  });

  test('text that is not the template filled in', () => {
    expect(locateValues('GAS claim: {}', 'gas: 5')).toBeNull();
    expect(locateValues('GAS {} of {}', 'GAS 5')).toBeNull();
    expect(locateValues('a {} b', 'a 5 c')).toBeNull();
    expect(locateValues('a {} b', 'a b')).toBeNull();
  });

  // A value that holds the literal following its placeholder. The first
  // placement of " gas " gives 777 for the second value; the last gives 32.
  test('text the template fits in more than one way is refused', () => {
    expect(locateValues('{} gas {} x {}', '1 gas 777 x gas 32 x 5')).toBeNull();
    expect(locateValues('{} gas {}', '1 gas 2 gas 3')).toBeNull();
    expect(locateValues('GAS {} {}: {}', 'GAS a b c: 5')).toBeNull();
    // one way only
    expect(values('{} gas {} x {}', '1 gas 32 x 5')).toEqual(['1', '32', '5']);
    expect(values('GAS {} {}: {}', 'GAS a b: 5')).toEqual(['a', 'b', '5']);
  });

  test('two placeholders with nothing between them cannot be told apart', () => {
    expect(locateValues('gas {}{}', 'gas 412')).toBeNull();
    // ...but a trailing pair is only refused when it is ambiguous
    expect(values('{} gas {}', '1 gas 2')).toEqual(['1', '2']);
  });

  test('an empty value is a value', () => {
    expect(values('a {} b {}', 'a  b ')).toEqual(['', '']);
  });

  test('linear on long text', () => {
    const started = Date.now();
    const printed = 'gas ' + ' : '.repeat(300_000) + '5';
    for (let i = 0; i < 50; i++) locateValues('gas {} : {} : {}', printed);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
