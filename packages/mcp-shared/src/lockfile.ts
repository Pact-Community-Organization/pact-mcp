/**
 * @fileoverview Tool schema drift detection via tools.lock.json
 * @description Implements the pact-mcp security baseline tool schema verification
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { McpToolError } from './errors.js';

/**
 * Resolve the tools.lock.json path for a server module.
 *
 * Order: explicit env override → lockfile packaged one directory above the
 * calling module (i.e. the package root, both for `src/` and `dist/`) →
 * `./tools.lock.json` relative to the process working directory. The
 * packaged lookup is what lets a published binary start from any CWD.
 */
export function resolveLockfilePath(
  callerModuleUrl: string,
  envOverride?: string
): string {
  if (envOverride) {
    return envOverride;
  }
  try {
    const packaged = fileURLToPath(new URL('../tools.lock.json', callerModuleUrl));
    if (fs.existsSync(packaged)) {
      return packaged;
    }
  } catch {
    /* fall through to CWD default */
  }
  return './tools.lock.json';
}

/**
 * Tool schema lock entry
 */
interface ToolLockEntry {
  schema: string;
  hash: string;
}

/**
 * Tools lockfile structure
 */
interface ToolsLock {
  version: number;
  servers: Record<string, Record<string, ToolLockEntry>>;
}

/**
 * Verify tool schemas against tools.lock.json
 * 
 * Prevents tool schema drift by:
 * 1. Reading tools.lock.json
 * 2. Canonicalizing each tool schema (sorted keys, no whitespace) 
 * 3. Computing SHA-256 hash
 * 4. Comparing against locked hash
 * 
 * @param serverName Name of the server
 * @param registeredTools Tool registry with inputSchema objects
 * @param lockfilePath Path to tools.lock.json (default: ./tools.lock.json)
 * @throws McpToolError on schema drift or lockfile issues
 */
/**
 * Tool-name pattern accepted by the Anthropic API: `^[a-zA-Z0-9_-]{1,64}$`.
 * Notably excludes `.`, which reads naturally as a namespace separator and was
 * shipped in 0.2.x — the resulting API rejection made every tool of the server
 * unavailable rather than failing on the one bad name.
 */
export const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function verifyToolsLock(
  serverName: string,
  registeredTools: Record<string, { inputSchema: object }>,
  lockfilePath = './tools.lock.json'
): void {
  let lockfile: ToolsLock;

  // Read and parse lockfile
  try {
    const lockData = fs.readFileSync(lockfilePath, 'utf-8');
    lockfile = JSON.parse(lockData);
  } catch (error) {
    throw new McpToolError(
      'LOCKFILE_READ_ERROR',
      `Failed to read tools.lock.json: ${error}`,
      false
    );
  }

  // Validate lockfile structure
  if (!lockfile.servers || typeof lockfile.servers !== 'object') {
    throw new McpToolError(
      'LOCKFILE_INVALID_FORMAT',
      'tools.lock.json missing or invalid servers object',
      false
    );
  }

  const serverLocks = lockfile.servers[serverName];
  if (!serverLocks) {
    throw new McpToolError(
      'LOCKFILE_SERVER_NOT_FOUND',
      `Server '${serverName}' not found in tools.lock.json`,
      false
    );
  }

  // Verify each registered tool
  for (const [toolName, toolConfig] of Object.entries(registeredTools)) {
    // A tool name outside this pattern is rejected by the Anthropic API, and a
    // client that forwards the definitions gets the whole tools/list refused —
    // so the server appears to start cleanly while exposing nothing at all.
    // Fail loudly at startup instead of shipping a server with no usable tools.
    if (!TOOL_NAME_PATTERN.test(toolName)) {
      throw new McpToolError(
        'TOOL_NAME_INVALID',
        `Tool '${toolName}' (server '${serverName}') does not match ` +
          `${TOOL_NAME_PATTERN.source}. The Anthropic API rejects names outside ` +
          `this pattern — '.' is a common offender; use '_' instead.`,
        false
      );
    }

    const lockEntry = serverLocks[toolName];
    if (!lockEntry) {
      throw new McpToolError(
        'TOOL_NOT_LOCKED',
        `Tool '${toolName}' not found in lockfile for server '${serverName}'`,
        false
      );
    }

    // Canonicalize current schema and compute hash
    const canonicalSchema = canonicalizeSchema(declaredSchema(toolName, toolConfig.inputSchema));
    const currentHash = hashSchema(canonicalSchema);

    if (currentHash !== lockEntry.hash) {
      throw new McpToolError(
        'TOOL_SCHEMA_DRIFT',
        `Tool '${toolName}' schema hash mismatch. Expected: ${lockEntry.hash}, Got: ${currentHash}`,
        false
      );
    }
  }

  // Check for extra tools in lockfile
  const lockedTools = Object.keys(serverLocks);
  const registeredToolNames = Object.keys(registeredTools);
  
  for (const lockedTool of lockedTools) {
    if (!registeredToolNames.includes(lockedTool)) {
      throw new McpToolError(
        'LOCKFILE_EXTRA_TOOL',
        `Tool '${lockedTool}' in lockfile but not registered in server '${serverName}'`,
        false
      );
    }
  }
}

/**
 * What the lock records for one tool: its input, described two ways.
 *
 *  - `jsonSchema` — the input as JSON Schema, generated with the options the
 *    MCP SDK uses to answer `tools/list` (draft-07, input side). This is the
 *    declaration a client is given: field names, types, limits, patterns,
 *    defaults and field descriptions.
 *  - `validation` — what JSON Schema cannot say and the server still
 *    enforces: for every field, its zod type and the kind of each check on
 *    it, including custom checks (`.refine`) and the flags of a regular
 *    expression. A guard such as "the key may not contain a quote" exists
 *    only here; a lock that recorded JSON Schema alone would not notice it
 *    being deleted.
 *
 * The lock used to hash the zod objects themselves — their own enumerable
 * properties — which is an accident of how one zod version lays out its
 * internals: it missed descriptions, it changed when zod did, and from
 * zod 4.6 on it was nearly empty (no limits or patterns; two different tools
 * hashed alike) and changed once a schema had been used. What is read here
 * is named explicitly — `def.type`, `def.checks` and the fields that hold
 * child schemas — and is the same before and after use.
 *
 * It does not record the body of a custom check, only that one is there,
 * nor a tool's own description, title or annotations. Schemas reached only
 * through `z.lazy`, a template literal or a property check are not walked;
 * no tool uses them.
 *
 * Accepts what a server registers: a raw shape (`{ field: zodType }`, which
 * may be empty) or a zod 4 schema. Anything else is refused: a lock that
 * hashed an input it did not understand would be a lock that cannot fail.
 */
function declaredSchema(toolName: string, inputSchema: object): unknown {
  const isZod = (v: unknown): v is z.ZodType =>
    typeof v === 'object' && v !== null && '_zod' in v;
  let schema: z.ZodType;
  if (isZod(inputSchema)) {
    schema = inputSchema;
  } else if (isPlainObject(inputSchema) && Object.values(inputSchema).every(isZod)) {
    schema = z.object(inputSchema as z.ZodRawShape);
  } else {
    throw new McpToolError(
      'LOCKFILE_UNSUPPORTED_SCHEMA',
      `Tool '${toolName}': the input schema is neither a zod 4 schema nor a shape of zod 4 types, so it cannot be locked.`,
      false
    );
  }
  return {
    jsonSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
    validation: describeValidation(schema)
  };
}

/** An object literal: not an array, a Map, a function or a class instance. */
function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Fields of a zod definition that hold child schemas. */
const CHILD_FIELDS = [
  'catchall',
  'innerType',
  'element',
  'keyType',
  'valueType',
  'rest',
  'left',
  'right',
  'in',
  'out'
] as const;
const CHILD_LIST_FIELDS = ['options', 'items'] as const;

/**
 * For every node of a schema, by path: its type and its checks, as
 * `type|check,check,…`.
 */
function describeValidation(root: z.ZodType): Record<string, string> {
  const out: Array<[string, string]> = [];
  const hasDef = (v: unknown): v is z.ZodType =>
    typeof v === 'object' && v !== null && '_zod' in v;
  const visit = (node: z.ZodType, path: string, depth: number): void => {
    if (depth > 64) {
      // Deeper than any tool input. Stopping quietly would leave whatever
      // lies below unrecorded.
      throw new McpToolError(
        'LOCKFILE_UNSUPPORTED_SCHEMA',
        `The input schema is nested more than 64 levels deep at ${path.slice(0, 120)} and cannot be locked.`,
        false
      );
    }
    const def = node._zod.def as unknown as Record<string, unknown>;
    const checks = Array.isArray(def['checks']) ? def['checks'] : [];
    const kinds = checks.map((c) => {
      const cd = (c as { _zod?: { def?: Record<string, unknown> } })._zod?.def ?? {};
      const pattern = cd['pattern'];
      return [
        String(cd['check'] ?? 'unknown'),
        typeof cd['format'] === 'string' ? cd['format'] : '',
        pattern instanceof RegExp ? `/${pattern.source}/${pattern.flags}` : ''
      ]
        .filter((part) => part.length > 0)
        .join(':');
    });
    out.push([path, `${String(def['type'])}|${kinds.join(',')}`]);

    const shape = def['shape'];
    if (shape && typeof shape === 'object') {
      for (const [key, child] of Object.entries(shape)) {
        if (hasDef(child)) visit(child, `${path}.${JSON.stringify(key)}`, depth + 1);
      }
    }
    for (const field of CHILD_FIELDS) {
      const child = def[field];
      if (hasDef(child)) visit(child, `${path}.<${field}>`, depth + 1);
    }
    for (const field of CHILD_LIST_FIELDS) {
      const list = def[field];
      if (Array.isArray(list)) {
        list.forEach((child, index) => {
          if (hasDef(child)) visit(child, `${path}.<${field}:${index}>`, depth + 1);
        });
      }
    }
  };
  visit(root, '$', 0);
  return Object.fromEntries(out);
}

/**
 * Canonicalize a JSON value: object keys sorted, everything else as
 * `JSON.stringify` writes it. One value has exactly one canonical string.
 */
function canonicalizeSchema(schema: unknown): string {
  const order = (value: unknown, key?: string): unknown => {
    if (Array.isArray(value)) {
      // `required` lists field names in declaration order; the order means
      // nothing, so reordering fields is not a drift.
      const items = value.map((item) => order(item));
      return key === 'required' && items.every((item) => typeof item === 'string')
        ? [...(items as string[])].sort()
        : items;
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
          .map((k) => [k, order((value as Record<string, unknown>)[k], k)])
      );
    }
    return value;
  };
  return JSON.stringify(order(schema)) ?? 'null';
}

/**
 * Compute SHA-256 hash of canonicalized schema
 */
function hashSchema(canonicalSchema: string): string {
  return 'sha256:' + crypto
    .createHash('sha256')
    .update(canonicalSchema, 'utf-8')
    .digest('hex');
}

/**
 * Generate tools.lock.json entry for a server
 * 
 * @param serverName Name of the server
 * @param tools Tool registry with inputSchema objects
 * @param serverVersion Server version
 * @param sdkVersion SDK version
 * @returns Lockfile entry object for the server
 */
export function generateToolsLockEntry(
  serverName: string, 
  tools: Record<string, { inputSchema: object }>,
  serverVersion: string,
  sdkVersion: string
): Record<string, any> {
  const toolEntries: Record<string, ToolLockEntry> = {};
  
  for (const [toolName, toolConfig] of Object.entries(tools)) {
    const canonicalSchema = canonicalizeSchema(declaredSchema(toolName, toolConfig.inputSchema));
    const hash = hashSchema(canonicalSchema);
    
    toolEntries[toolName] = {
      schema: canonicalSchema,
      hash: hash
    };
  }
  
  return {
    [serverName]: {
      version: serverVersion,
      sdkVersion: sdkVersion,
      tools: toolEntries
    }
  };
}