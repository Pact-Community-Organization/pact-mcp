/**
 * @fileoverview The tool lock hashes what a tool declares to a client — its
 *               input as JSON Schema — not the layout of zod's objects.
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { generateToolsLockEntry } from '../src/lockfile.js';

const entry = (shape: object) =>
  (
    generateToolsLockEntry('s', { t: { inputSchema: shape } }, '0', '0') as {
      s: { tools: { t: { schema: string; hash: string } } };
    }
  ).s.tools.t;

describe('tool lock: declared schema', () => {
  it('records the JSON Schema of a raw zod shape, readably', () => {
    const { schema, hash } = entry({
      file: z.string().min(1).describe('Path to a file'),
      limit: z.number().int().min(1).max(10).default(5)
    });
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const parsed = JSON.parse(schema);
    expect(parsed.properties.file).toEqual({
      description: 'Path to a file',
      minLength: 1,
      type: 'string'
    });
    expect(parsed.properties.limit).toMatchObject({
      default: 5,
      maximum: 10,
      minimum: 1,
      type: 'integer'
    });
    expect(parsed.required).toEqual(['file']);
  });

  // Each of these is a change a client would see, and the old lock — a hash
  // of zod's own object layout — missed every one of them on zod 4.6.
  it.each([
    ['a description', { f: z.string().describe('one') }, { f: z.string().describe('two') }],
    ['a limit', { f: z.string().max(10) }, { f: z.string().max(11) }],
    ['a pattern', { f: z.string().regex(/^a$/) }, { f: z.string().regex(/^b$/) }],
    ['a default', { f: z.number().default(1) }, { f: z.number().default(2) }],
    ['optional vs required', { f: z.string() }, { f: z.string().optional() }],
    ['a type', { f: z.string() }, { f: z.number() }],
    ['a field name', { f: z.string() }, { g: z.string() }],
    ['an added field', { f: z.string() }, { f: z.string(), g: z.boolean().optional() }]
  ])('a change of %s changes the hash', (_what, before, after) => {
    expect(entry(before).hash).not.toBe(entry(after).hash);
  });

  it('two different tools do not hash alike', () => {
    expect(entry({ file: z.string().describe('a .repl file') }).hash).not.toBe(
      entry({ file: z.string().describe('a .pact file') }).hash
    );
  });

  // The server checks its lock at startup, but nothing should depend on that
  // happening before the first call.
  it('is the same before and after the schema has been used', () => {
    const shape = {
      file: z.string().min(1),
      opts: z.object({ deep: z.array(z.number()).max(3) }).optional()
    };
    const before = entry(shape).hash;
    z.object(shape).parse({ file: 'x', opts: { deep: [1] } });
    expect(z.object(shape).safeParse({ file: '' }).success).toBe(false);
    expect(entry(shape).hash).toBe(before);
  });

  it('does not depend on the order fields were declared in', () => {
    expect(entry({ a: z.string(), b: z.number() }).hash).toBe(
      entry({ b: z.number(), a: z.string() }).hash
    );
  });

  it('accepts a tool with no inputs, a zod object, and a plain JSON Schema', () => {
    expect(JSON.parse(entry({}).schema).type).toBe('object');
    expect(entry(z.object({ a: z.string() })).hash).toBe(
      entry({ a: z.string() }).hash
    );
    const plain = { type: 'object', properties: { a: { type: 'string' } } };
    expect(JSON.parse(entry(plain).schema)).toEqual(plain);
  });

  it('a type JSON Schema cannot express does not break the lock', () => {
    expect(() => entry({ when: z.date().optional(), any: z.unknown() })).not.toThrow();
  });
});
