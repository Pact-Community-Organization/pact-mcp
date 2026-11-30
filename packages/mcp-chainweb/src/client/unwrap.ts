/**
 * @fileoverview Recursive Pact JSON-boundary type unwrapping.
 *
 * Chainweb Pact API returns PactValue-encoded JSON. Without explicit
 * unwrapping, these objects leak into consumer logic as
 *   `{"int": 5}`   instead of  `5`
 *   `{"decimal": "3.14"}` instead of `"3.14"`  (we keep as string for precision)
 *   `{"time": "..."}`    instead of `"..."`   (ISO string)
 * causing the `{int:N} === N` false-negative pattern.
 *
 * Rules:
 *  - `{int: N}` where N is a number OR numeric string → number (bigint-safe
 *    up to 2^53-1; larger values are returned as string to preserve precision)
 *  - `{decimal: "N.M"}` → string (preserve precision). A node wraps only the
 *    decimals a JSON number cannot hold; `{decimal: 1.5}` with a NUMBER is
 *    an ordinary object with a field named `decimal`, and is left alone.
 *  - `{time: "<ISO-8601>"}` → string
 *  - `null`/`undefined` → preserved verbatim (do NOT coerce nonexistent
 *    fields to NaN — silent false-positive source)
 *  - Arrays: unwrap each element.
 *  - Objects with ONLY a single recognized sentinel key holding a scalar are
 *    unwrapped; every other object is recursed into, including a
 *    single-field object whose field is merely NAMED `int`/`decimal`/`time`.
 */

export type PactValue =
  | null
  | string
  | number
  | boolean
  | PactValue[]
  | { [k: string]: PactValue };

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const MIN_SAFE = Number.MIN_SAFE_INTEGER;

function unwrapInt(raw: unknown): number | string {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return String(raw);
    return raw;
  }
  if (typeof raw === 'string') {
    // Preserve precision: if outside safe integer range, keep string.
    if (!/^-?\d+$/.test(raw)) return raw;
    const n = Number(raw);
    if (n > MAX_SAFE || n < MIN_SAFE) return raw;
    return n;
  }
  // Unexpected shape — return as-is so the caller can see raw value.
  return raw as string;
}

const DECIMAL_STRING = /^-?\d+(\.\d+)?$/;
const ISO_TIME = /^-?\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function isIntegerString(x: unknown): x is string {
  return typeof x === 'string' && /^-?\d+$/.test(x);
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return (
    typeof x === 'object' &&
    x !== null &&
    !Array.isArray(x) &&
    Object.getPrototypeOf(x) === Object.prototype
  );
}

/**
 * Recursively unwrap a Pact JSON value tree.
 *
 * Never throws. Always returns a fully plain JS value (no sentinel wrappers
 * remain at any depth).
 */
export function unwrapPactValue(input: unknown): PactValue {
  if (input === null || input === undefined) return null;
  if (typeof input === 'string') return input;
  if (typeof input === 'number' || typeof input === 'boolean') return input;

  if (Array.isArray(input)) {
    return input.map(unwrapPactValue);
  }

  if (!isPlainObject(input)) {
    // Functions, Dates, etc. should not appear in parsed JSON. Coerce to string.
    return String(input);
  }

  // A wrapper is recognised by its key AND by what it holds — exactly the
  // forms a node emits (measured, chainweb-node 3.2.1):
  //
  //   integer            {"int": 7}   or   {"int": "123456789012345678901234567890"}
  //   precise decimal    {"decimal": "0.1234567890123456789"}   (other decimals are bare numbers)
  //   time               {"time": "2026-01-01T00:00:00Z"}
  //
  // The key alone is not enough. An ordinary object whose single field is
  // called `time`, `int` or `decimal` arrives as {"time": {"time": "…"}},
  // {"decimal": 1.5}, {"time": "any text"}: unwrapping those replaced the
  // object with its field, or with the string "[object Object]".
  const keys = Object.keys(input);
  if (keys.length === 1) {
    const k = keys[0]!;
    const v = input[k];
    if (k === 'int' && (Number.isInteger(v) || isIntegerString(v))) {
      return unwrapInt(v);
    }
    // ({"int": 1.5} is an object with a decimal field: integers are whole.)
    if (k === 'decimal' && typeof v === 'string' && DECIMAL_STRING.test(v)) {
      return v;
    }
    if ((k === 'time' || k === 'timep') && typeof v === 'string' && ISO_TIME.test(v)) {
      return v;
    }
  }

  // fromEntries defines own properties, so a field named "__proto__" stays
  // a field.
  return Object.fromEntries(
    Object.entries(input).map(([k, v]) => [k, unwrapPactValue(v)])
  ) as { [k: string]: PactValue };
}
