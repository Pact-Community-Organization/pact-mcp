/**
 * @fileoverview What the tool lock records for a tool, and what makes it
 *               change: the input as JSON Schema, plus the validation JSON
 *               Schema cannot express.
 */

import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import * as zodV3 from 'zod/v3';
import { generateToolsLockEntry } from '../src/lockfile.js';

const entry = (shape: object) =>
  (
    generateToolsLockEntry('s', { t: { inputSchema: shape } }, '0', '0') as {
      s: { tools: { t: { schema: string; hash: string } } };
    }
  ).s.tools.t;

describe('tool lock: what is recorded', () => {
  it('the input as draft-07 JSON Schema, readable in the lockfile', () => {
    const { schema, hash } = entry({
      file: z.string().min(1).describe('Path to a file'),
      limit: z.number().int().min(1).max(10).default(5)
    });
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const { jsonSchema } = JSON.parse(schema);
    expect(jsonSchema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(jsonSchema.properties.file).toEqual({
      description: 'Path to a file',
      minLength: 1,
      type: 'string'
    });
    expect(jsonSchema.properties.limit).toMatchObject({
      default: 5,
      maximum: 10,
      minimum: 1,
      type: 'integer'
    });
    expect(jsonSchema.required).toEqual(['file']);
  });

  it('and, per field, the checks JSON Schema leaves out', () => {
    const { validation } = JSON.parse(
      entry({
        key: z
          .string()
          .max(8)
          .regex(/^k/i)
          .refine((s) => !s.includes('"')),
        tags: z.array(z.string().regex(/x/)).optional()
      }).schema
    );
    expect(validation['$."key"']).toBe(
      'string|max_length,string_format:regex:/^k/i,custom'
    );
    expect(validation['$."tags"']).toBe('optional|');
    expect(validation['$."tags".<innerType>']).toBe('array|');
    expect(validation['$."tags".<innerType>.<element>']).toBe(
      'string|string_format:regex:/x/'
    );
  });
});

describe('tool lock: what changes the hash', () => {
  // Each of these is a change in what a tool accepts or declares.
  it.each([
    ['a field description', { f: z.string().describe('one') }, { f: z.string().describe('two') }],
    ['a limit', { f: z.string().max(10) }, { f: z.string().max(11) }],
    ['a pattern', { f: z.string().regex(/^a$/) }, { f: z.string().regex(/^b$/) }],
    ['a default', { f: z.number().default(1) }, { f: z.number().default(2) }],
    ['optional vs required', { f: z.string() }, { f: z.string().optional() }],
    ['a type', { f: z.string() }, { f: z.number() }],
    ['a field name', { f: z.string() }, { g: z.string() }],
    ['an added field', { f: z.string() }, { f: z.string(), g: z.boolean().optional() }],
    // The next four are invisible in JSON Schema.
    [
      'a custom check being removed',
      { f: z.string().refine((s) => !s.includes('"')) },
      { f: z.string() }
    ],
    [
      'a second custom check being added',
      { f: z.string().refine((s) => s !== 'a') },
      { f: z.string().refine((s) => s !== 'a').refine((s) => s !== 'b') }
    ],
    ['the flags of a pattern', { f: z.string().regex(/^a$/) }, { f: z.string().regex(/^a$/i) }],
    ['unknown vs any', { f: z.unknown() }, { f: z.any() }],
    [
      'a custom check inside a nested object',
      { o: z.object({ f: z.string().refine((s) => s.length > 0) }) },
      { o: z.object({ f: z.string() }) }
    ],
    [
      'a custom check on the elements of an array',
      { a: z.array(z.string().refine((s) => s.length > 0)) },
      { a: z.array(z.string()) }
    ]
  ])('%s', (_what, before, after) => {
    expect(entry(before).hash).not.toBe(entry(after).hash);
  });

  it('two different tools do not hash alike', () => {
    expect(entry({ file: z.string().describe('a .repl file') }).hash).not.toBe(
      entry({ file: z.string().describe('a .pact file') }).hash
    );
  });
});

describe('tool lock: what does not change the hash', () => {
  // The server checks its lock at startup, but nothing should depend on that
  // happening before the first call.
  it('using the schema', () => {
    const shape = {
      file: z.string().min(1).refine((s) => s !== 'x'),
      opts: z.object({ deep: z.array(z.number()).max(3) }).optional()
    };
    const before = entry(shape);
    z.object(shape).parse({ file: 'y', opts: { deep: [1] } });
    expect(z.object(shape).safeParse({ file: '' }).success).toBe(false);
    z.toJSONSchema(z.object(shape));
    expect(entry(shape)).toEqual(before);
  });

  it('the order fields were declared in', () => {
    expect(entry({ a: z.string(), b: z.number() }).hash).toBe(
      entry({ b: z.number(), a: z.string() }).hash
    );
  });

  it('a shape and the equivalent zod object', () => {
    expect(entry(z.object({ a: z.string() })).hash).toBe(
      entry({ a: z.string() }).hash
    );
  });
});

describe('tool lock: fails closed', () => {
  it('a tool with no inputs is locked as an empty object schema', () => {
    const { jsonSchema } = JSON.parse(entry({}).schema);
    expect(jsonSchema.type).toBe('object');
  });

  // A lock that hashed something it did not understand could never fail.
  it.each([
    ['a plain JSON Schema', { type: 'object', properties: { a: { type: 'string' } } }],
    ['a shape with a non-zod value', { a: z.string(), b: 'string' }],
    ['a zod 3 schema', zodV3.z.object({ a: zodV3.z.string() })],
    ['a shape of zod 3 types', { a: zodV3.z.string() }],
    // Each of these has no enumerable properties of its own, and would
    // otherwise pass for an empty shape.
    ['an array', []],
    ['a Map', new Map([['a', z.string()]])],
    ['a function', () => ({ a: z.string() })]
  ])('%s is refused', (_what, input) => {
    expect(() => entry(input as object)).toThrowError(
      expect.objectContaining({ code: 'LOCKFILE_UNSUPPORTED_SCHEMA' })
    );
  });

  it('a custom check on the schema for extra keys is recorded', () => {
    const base = z.object({ a: z.string() });
    expect(entry(base.catchall(z.string().refine((s) => s !== 'x'))).hash).not.toBe(
      entry(base.catchall(z.string())).hash
    );
  });

  it('a schema nested beyond any real input is refused, not half-recorded', () => {
    let deep: z.ZodType = z.string();
    for (let i = 0; i < 70; i++) deep = z.array(deep);
    expect(() => entry({ a: deep })).toThrowError(
      expect.objectContaining({ code: 'LOCKFILE_UNSUPPORTED_SCHEMA' })
    );
  });

  it('a type JSON Schema cannot express is refused, as the SDK refuses it', () => {
    expect(() => entry({ when: z.date() })).toThrow();
  });

  it('a field name with a quote or a backslash is encoded without ambiguity', () => {
    const a = entry({ 'a"b': z.string(), c: z.string() });
    const b = entry({ a: z.string(), 'b":{"c': z.string() });
    expect(() => JSON.parse(a.schema)).not.toThrow();
    expect(() => JSON.parse(b.schema)).not.toThrow();
    expect(a.hash).not.toBe(b.hash);
    expect(Object.keys(JSON.parse(a.schema).jsonSchema.properties).sort()).toEqual([
      'a"b',
      'c'
    ]);
  });
});
