/**
 * @fileoverview Exhaustive tests for recursive Pact JSON unwrapping.
 */

import { describe, test, expect } from 'vitest';
import { unwrapPactValue } from '../../src/client/unwrap.js';

describe('unwrapPactValue', () => {
  test('passes through primitives', () => {
    expect(unwrapPactValue('abc')).toBe('abc');
    expect(unwrapPactValue(42)).toBe(42);
    expect(unwrapPactValue(true)).toBe(true);
    expect(unwrapPactValue(false)).toBe(false);
  });

  test('null/undefined both become null (not NaN)', () => {
    expect(unwrapPactValue(null)).toBe(null);
    expect(unwrapPactValue(undefined)).toBe(null);
  });

  test('{int: N} where N is a number returns the number', () => {
    expect(unwrapPactValue({ int: 5 })).toBe(5);
    expect(unwrapPactValue({ int: -17 })).toBe(-17);
    expect(unwrapPactValue({ int: 0 })).toBe(0);
  });

  test('{int: "N"} where N is a numeric string returns the number', () => {
    expect(unwrapPactValue({ int: '12345' })).toBe(12345);
    expect(unwrapPactValue({ int: '-9999' })).toBe(-9999);
  });

  test('{int: "N"} outside safe integer range preserves string', () => {
    const big = '99999999999999999999';
    expect(unwrapPactValue({ int: big })).toBe(big);
  });

  test('{decimal: "N.M"} returns the string form (precision preserved)', () => {
    expect(unwrapPactValue({ decimal: '3.14' })).toBe('3.14');
    expect(unwrapPactValue({ decimal: '0.000000000001' })).toBe(
      '0.000000000001'
    );
  });

  // A node wraps a decimal only when a JSON number cannot hold it, and then
  // as a string. {"decimal": <number>} on the wire is an object whose field
  // is named `decimal`.
  test('{decimal: N} with a number is an ordinary object, not a wrapper', () => {
    expect(unwrapPactValue({ decimal: 5 })).toEqual({ decimal: 5 });
    expect(unwrapPactValue({ decimal: 3.14 })).toEqual({ decimal: 3.14 });
  });

  test('{time: "..."} returns the string', () => {
    expect(unwrapPactValue({ time: '2024-01-01T00:00:00Z' })).toBe(
      '2024-01-01T00:00:00Z'
    );
  });

  test('plain objects are recursed into', () => {
    const input = { foo: { int: 1 }, bar: { decimal: '2.5' } };
    expect(unwrapPactValue(input)).toEqual({ foo: 1, bar: '2.5' });
  });

  test('arrays are recursed element-wise', () => {
    expect(unwrapPactValue([{ int: 1 }, { int: '2' }, 'x'])).toEqual([
      1,
      2,
      'x'
    ]);
  });

  test('nested structures unwrap at every depth', () => {
    const input = {
      account: 'alice',
      balance: { decimal: '100.5' },
      votes: [
        { proposalId: { int: 1 }, amount: { decimal: '10.0' } },
        { proposalId: { int: 2 }, amount: { decimal: '20.0' } }
      ],
      meta: { lastVote: { time: '2024-06-01T00:00:00Z' } }
    };
    expect(unwrapPactValue(input)).toEqual({
      account: 'alice',
      balance: '100.5',
      votes: [
        { proposalId: 1, amount: '10.0' },
        { proposalId: 2, amount: '20.0' }
      ],
      meta: { lastVote: '2024-06-01T00:00:00Z' }
    });
  });

  test('multi-field objects containing an int key are NOT treated as wrappers', () => {
    // Only single-field {int: ...} is a sentinel wrapper.
    expect(
      unwrapPactValue({ int: 5, description: 'a count' })
    ).toEqual({ int: 5, description: 'a count' });
  });

  test('weird inputs are stringified, never thrown', () => {
    expect(unwrapPactValue(new Date(0))).toBe(String(new Date(0)));
  });

  test('{int: null} is not an integer wrapper and is left as an object', () => {
    expect(unwrapPactValue({ int: null as unknown })).toEqual({ int: null });
  });

  // Measured on mainnet01: an object literal {"time": (time "...")} came back
  // as the string "[object Object]". A wrapper is its key AND a scalar
  // payload; a single-field object that is merely NAMED like one is data.
  test('a single-field object named like a wrapper keeps its structure', () => {
    expect(
      unwrapPactValue({ time: { time: '2026-01-01T00:00:00Z' } })
    ).toEqual({ time: '2026-01-01T00:00:00Z' });
    expect(unwrapPactValue({ int: { int: 5 } })).toEqual({ int: 5 });
    expect(unwrapPactValue({ decimal: { decimal: '1.5' } })).toEqual({
      decimal: '1.5'
    });
    expect(unwrapPactValue({ time: ['a', 'b'] })).toEqual({ time: ['a', 'b'] });
    expect(unwrapPactValue({ decimal: { nested: { int: 2 } } })).toEqual({
      decimal: { nested: 2 }
    });
  });

  test('the real wrappers still unwrap', () => {
    expect(unwrapPactValue({ int: 5 })).toBe(5);
    expect(unwrapPactValue({ int: '123456789012345678901234567890' })).toBe(
      '123456789012345678901234567890'
    );
    expect(unwrapPactValue({ decimal: '0.123456789012345678901234' })).toBe(
      '0.123456789012345678901234'
    );
    expect(unwrapPactValue({ time: '2026-01-01T00:00:00Z' })).toBe(
      '2026-01-01T00:00:00Z'
    );
  });

  // Body of a /local result from a chainweb-node 3.2.1 devnet for an object
  // holding real typed values next to objects that merely look like
  // wrappers. This is the whole codec, as a node speaks it.
  test('the wire forms a node emits, and their look-alikes (captured)', () => {
    const wire = {
      realWholeDecimal: 2,
      userDecimalField: { decimal: 1.5 },
      realDecimal: 1.5,
      realInt: { int: 7 },
      realTime: { time: '2026-01-01T00:00:00Z' },
      realPreciseDecimal: { decimal: '0.1234567890123456789' },
      userIntStringField: { int: '123' },
      realBigInt: { int: '123456789012345678901234567890' },
      userTimeStringField: { time: 'not a time' }
    };
    expect(unwrapPactValue(wire)).toEqual({
      realWholeDecimal: 2,
      userDecimalField: { decimal: 1.5 },
      realDecimal: 1.5,
      realInt: 7,
      realTime: '2026-01-01T00:00:00Z',
      realPreciseDecimal: '0.1234567890123456789',
      // Indistinguishable on the wire from an integer wrapper: {"int":"123"}.
      userIntStringField: 123,
      realBigInt: '123456789012345678901234567890',
      userTimeStringField: { time: 'not a time' }
    });
  });

  test('a string under `int` that is not an integer is left as an object', () => {
    expect(unwrapPactValue({ int: 'abc' })).toEqual({ int: 'abc' });
    expect(unwrapPactValue({ decimal: 'abc' })).toEqual({ decimal: 'abc' });
  });

  test('{int: 1.5} is an object with a decimal field: integers are whole', () => {
    expect(unwrapPactValue({ int: 1.5 })).toEqual({ int: 1.5 });
  });

  test('a field named "__proto__" stays a field', () => {
    const out = unwrapPactValue(JSON.parse('{"__proto__": {"int": 1}, "y": 2}'));
    expect(JSON.stringify(out)).toBe('{"__proto__":1,"y":2}');
  });
});
