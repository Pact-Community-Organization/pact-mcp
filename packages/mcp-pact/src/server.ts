/**
 * @fileoverview MCP Pact server - high-level McpServer wiring
 * @description Applies pact-mcp security baseline then registers six
 *              tools (pact_repl_run, pact_module_scan, pact_repl_run_many,
 *              pact_gas_estimate, pact_interface_diff, pact_fmt_check) and
 *              one resource (pact://traps).
 */

import fs from 'node:fs';
import process from 'node:process';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import {
  createAuditLogger,
  hashInput,
  sanitizeDeep,
  sanitizeToolOutput,
  validateEnv,
  verifyToolsLock,
  resolveLockfilePath,
  McpToolError
} from '@pact-community/mcp-shared';

import {
  createReplRunTool,
  ReplRunInputShape,
  type ReplRunResult
} from './tools/repl-run.js';
import {
  createModuleScanTool,
  ModuleScanInputShape,
  type ModuleScanResult
} from './tools/module-scan.js';
import {
  createReplRunManyTool,
  ReplRunManyInputShape,
  type ReplRunManyResult
} from './tools/repl-run-many.js';
import {
  createGasEstimateTool,
  GasEstimateInputShape,
  type GasEstimateResult
} from './tools/gas-estimate.js';
import {
  createInterfaceDiffTool,
  InterfaceDiffInputShape,
  type InterfaceDiffResult
} from './tools/interface-diff.js';
import {
  createFmtCheckTool,
  FmtCheckInputShape,
  type FmtCheckResult
} from './tools/fmt-check.js';
import {
  readTrapsResource,
  TRAPS_RESOURCE_URI
} from './resources/traps-catalog.js';

export const SERVER_NAME = 'pact-community-pact';
export const SERVER_VERSION = '0.4.0';

/** Environment variables the server accepts from its parent process. */
export const ALLOWED_ENV = [
  'PACT_COMMUNITY_WORKSPACE_ROOT',
  'PACT_COMMUNITY_PACT_BIN',
  'PACT_COMMUNITY_TOOLS_LOCKFILE',
  'NODE_ENV',
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TZ',
  'PWD',
  'TMPDIR'
];

/** Environment variables forwarded to child pact processes. */
const CHILD_ENV_ALLOW = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TZ',
  'PWD',
  'TMPDIR',
  'PACT_COMMUNITY_WORKSPACE_ROOT',
  'PACT_COMMUNITY_PACT_BIN'
]);

export interface ResolvedConfig {
  workspaceRoot: string;
  pactBin: string;
  lockfilePath: string;
  childEnv: NodeJS.ProcessEnv;
}

/**
 * Perform the pact-mcp security baseline checks and return a
 * resolved config. Throws on misconfiguration.
 */
export function resolveConfig(): ResolvedConfig {
  // 1. Root refusal.
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new McpToolError(
      'REFUSE_ROOT',
      'Refusing to run as root (uid 0)',
      false
    );
  }

  // 2. Audit log initialisation (stateless side effect — ensures directory).
  createAuditLogger(SERVER_NAME);

  // 3. Env validation (non-strict: unknown variables are neither refused nor
  //    logged). The allowlist that matters is the one below, which decides
  //    what the pact child process is given.
  const envResult = validateEnv({ allowed: ALLOWED_ENV, strict: false });

  const workspaceRoot = envResult.env['PACT_COMMUNITY_WORKSPACE_ROOT'];
  if (!workspaceRoot || workspaceRoot.length === 0) {
    throw new McpToolError(
      'CONFIG_MISSING',
      'PACT_COMMUNITY_WORKSPACE_ROOT environment variable is required',
      false
    );
  }
  if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
    throw new McpToolError(
      'CONFIG_INVALID',
      `PACT_COMMUNITY_WORKSPACE_ROOT is not a directory: ${workspaceRoot}`,
      false
    );
  }

  const pactBin = envResult.env['PACT_COMMUNITY_PACT_BIN'] ?? 'pact';
  const lockfilePath =
    resolveLockfilePath(import.meta.url, envResult.env['PACT_COMMUNITY_TOOLS_LOCKFILE']);

  // 4. Tool schema drift check via tools.lock.json.
  verifyToolsLock(SERVER_NAME, getToolSchemaObjects(), lockfilePath);

  // 5. Filtered child env passed to pact binary.
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(envResult.env)) {
    if (CHILD_ENV_ALLOW.has(k) && typeof v === 'string') {
      childEnv[k] = v;
    }
  }

  // 6. Guarantee the child a UTF-8 locale.
  //
  // pact is GHC-compiled and decodes source files using the locale's codeset.
  // MCP clients routinely launch servers with a minimal environment in which
  // LANG and LC_ALL are unset, which leaves the child in the C locale — and a
  // single non-ASCII byte anywhere in a .pact/.repl file then aborts the whole
  // load with "hGetContents: invalid argument (cannot decode byte sequence
  // starting from 226)", pointing at low-level IO rather than the character.
  //
  // A locale the caller already set to UTF-8 is honoured; anything else is
  // replaced, so decoding is deterministic regardless of launch context. Both
  // vars are set to keep them consistent (LC_ALL alone would win, but a
  // mismatched LANG is confusing to debug).
  //
  // C.UTF-8 is the portable choice on Linux, where these servers run and where
  // CI verifies them. A platform without C.UTF-8 can override via LANG/LC_ALL,
  // both of which are already on the child allowlist above.
  const locale = (childEnv['LC_ALL'] ?? childEnv['LANG'] ?? '').toLowerCase();
  if (!locale.includes('utf-8') && !locale.includes('utf8')) {
    childEnv['LC_ALL'] = 'C.UTF-8';
    childEnv['LANG'] = 'C.UTF-8';
  }

  return { workspaceRoot, pactBin, lockfilePath, childEnv };
}

const INSTRUCTIONS = [
  'Pact 5 tools for the .pact and .repl files of one workspace. Every path is relative to the workspace root.',
  'pact_repl_run runs a .repl test file and returns how many expectations ran, each failure with its file and line, and any interpreter error. success=true means it loaded, exited 0 and no expectation failed. A warning that no expectations ran means the file verified nothing.',
  'pact_repl_run_many runs several files in order and returns one compact entry per file.',
  'pact_gas_estimate reads the gas a .repl file measures with top-level (env-gas) calls: (env-gasmodel "table") (env-gaslimit 150000) (env-gas 0) <call> (env-gas).',
  'pact_module_scan checks a .pact file for known Pact 5 traps. It is a pattern check, not a proof: a clean scan does not mean the module is safe. shadowCheck says whether native shadowing was checked exactly (by pact) or by a short list.',
  'Line numbers are 1-based. A test that passes in the REPL is not evidence about a live node: cross-chain steps, gas payment and some read-only rules behave differently on chain.'
].join('\n');

/**
 * Build (but do not connect) an McpServer with tools + resource
 * registered. Exposed so integration tests and bin.ts share a single codepath.
 */
export function buildMcpServer(config: ResolvedConfig): McpServer {
  const auditLog = createAuditLogger(SERVER_NAME);

  const mcp = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS }
  );

  const runner = {
    workspaceRoot: config.workspaceRoot,
    pactBin: config.pactBin,
    childEnv: config.childEnv
  };
  const replRun = createReplRunTool(runner);
  const moduleScan = createModuleScanTool(runner);
  const replRunMany = createReplRunManyTool(runner);
  const gasEstimate = createGasEstimateTool(runner);
  const interfaceDiff = createInterfaceDiffTool({
    workspaceRoot: config.workspaceRoot
  });
  const fmtCheck = createFmtCheckTool({
    workspaceRoot: config.workspaceRoot
  });

  mcp.registerTool(
    'pact_repl_run',
    {
      title: 'Run Pact REPL file',
      description:
        'Run one .repl test file with the pact interpreter. Returns success, the number of expectations that ran and passed, each failure with its file and line, and any interpreter error. Local only.',
      inputSchema: ReplRunInputShape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      wrap(auditLog, 'pact_repl_run', args, async () => {
        const payload = (await replRun(args)).content[0] as ReplRunResult;
        return {
          payload,
          exitStatus: payload.exitCode ?? -1,
          isError: !payload.success
        };
      })
  );

  mcp.registerTool(
    'pact_module_scan',
    {
      title: 'Scan Pact module for known traps',
      description:
        'Check a .pact file for known Pact 5 traps: operators called with more than two arguments, database writes inside try, table reads inside enforce, bindings that shadow a native, pact-id used as an access check, governance that always passes, deprecated guards. Comments and strings are ignored. A pattern check, not a security review.',
      inputSchema: ModuleScanInputShape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      wrap(auditLog, 'pact_module_scan', args, async () => {
        const payload = (await moduleScan(args)).content[0] as ModuleScanResult;
        return { payload, exitStatus: 0, isError: !payload.passed };
      })
  );

  mcp.registerTool(
    'pact_repl_run_many',
    {
      title: 'Run multiple Pact REPL files',
      description:
        'Run several .repl files one after another. Returns, per file, whether it passed, its expectation counts, failures and errors, plus totals. Optional fail-fast. Local only.',
      inputSchema: ReplRunManyInputShape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      wrap(auditLog, 'pact_repl_run_many', args, async () => {
        const payload = (await replRunMany(args))
          .content[0] as ReplRunManyResult;
        // A batch that did not run every file to a pass is not a pass.
        const incomplete =
          payload.summary.failed > 0 || payload.summary.notRun > 0;
        return { payload, exitStatus: incomplete ? 1 : 0, isError: incomplete };
      })
  );

  mcp.registerTool(
    'pact_gas_estimate',
    {
      title: 'Read the gas measured by a .repl file',
      description:
        'Run a .repl file and return every gas reading it takes — a top-level (env-gas), or a printed "LABEL: Gas: N" — labelled with the call it measured and compared against gasLimit. The file needs (env-gasmodel "table") and (env-gaslimit N). Does not add readings to the file.',
      inputSchema: GasEstimateInputShape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      wrap(auditLog, 'pact_gas_estimate', args, async () => {
        const payload = (await gasEstimate(args))
          .content[0] as GasEstimateResult;
        return {
          payload,
          exitStatus: payload.exitCode ?? -1,
          isError: payload.exitCode !== 0
        };
      })
  );

  mcp.registerTool(
    'pact_interface_diff',
    {
      title: 'Diff the public API of two .pact files',
      description:
        'Compare the declarations of two versions of a .pact file: functions, capabilities, defpacts, constants, schemas, tables, implemented interfaces. Reports what was added, removed, or changed in its signature (breaking), and separately what changed only in its body or documentation.',
      inputSchema: InterfaceDiffInputShape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      wrap(auditLog, 'pact_interface_diff', args, async () => {
        const payload = (await interfaceDiff(args))
          .content[0] as InterfaceDiffResult;
        return {
          payload,
          exitStatus: payload.breakingChange ? 1 : 0,
          isError: false
        };
      })
  );

  mcp.registerTool(
    'pact_fmt_check',
    {
      title: 'Check Pact file formatting (dry-run)',
      description:
        'Read-only formatting check for .pact/.repl files. Detects trailing whitespace, tabs, excess blank lines, missing newline, CRLF. Never writes.',
      inputSchema: FmtCheckInputShape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      wrap(auditLog, 'pact_fmt_check', args, async () => {
        const payload = (await fmtCheck(args)).content[0] as FmtCheckResult;
        return {
          payload,
          exitStatus: payload.summary.dirty > 0 ? 1 : 0,
          isError: false
        };
      })
  );

  mcp.registerResource(
    'traps-catalog',
    TRAPS_RESOURCE_URI,
    {
      title: 'Pact 5 traps catalog',
      description:
        'JSON catalog of the Pact 5 language traps pact_module_scan looks for.',
      mimeType: 'application/json'
    },
    async () => readTrapsResource()
  );

  return mcp;
}

/**
 * Produce the tool input-schema objects for lockfile verification.
 * Must match what is passed to `registerTool` so hashes agree.
 */
export function getToolSchemaObjects(): Record<
  string,
  { inputSchema: object }
> {
  return {
    'pact_repl_run': { inputSchema: ReplRunInputShape },
    'pact_module_scan': { inputSchema: ModuleScanInputShape },
    'pact_repl_run_many': { inputSchema: ReplRunManyInputShape },
    'pact_gas_estimate': { inputSchema: GasEstimateInputShape },
    'pact_interface_diff': { inputSchema: InterfaceDiffInputShape },
    'pact_fmt_check': { inputSchema: FmtCheckInputShape }
  };
}

// ---------------------------------------------------------------------------

type AuditLogger = ReturnType<typeof createAuditLogger>;

type ToolReply = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/**
 * Run a tool and shape its reply. One place owns three promises the server
 * makes about every tool:
 *  - the audit log records a SHA-256 of the arguments, never the arguments;
 *  - the whole result passes through the prompt-injection sanitizer — file
 *    contents and interpreter output are whatever the workspace holds — and
 *    says `sanitized: true` if that changed anything;
 *  - a refusal comes back as `{ error: { code, message, retryable } }`.
 */
async function wrap<T>(
  auditLog: AuditLogger,
  tool: string,
  args: unknown,
  fn: () => Promise<{ payload: T; exitStatus: string | number; isError: boolean }>
): Promise<ToolReply> {
  const startedAt = Date.now();
  const inputHash = hashInput(args);
  try {
    const { payload, exitStatus, isError } = await fn();
    auditLog.log({
      tool,
      inputHash,
      exitStatus,
      durationMs: Date.now() - startedAt
    });
    const clean = sanitizeDeep(payload);
    const body = clean.modified
      ? { ...(clean.value as object), sanitized: true }
      : clean.value;
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(body) }],
      isError
    };
  } catch (error) {
    auditLog.log({
      tool,
      inputHash,
      exitStatus: error instanceof McpToolError ? error.code : 1,
      durationMs: Date.now() - startedAt
    });
    return errorReply(error);
  }
}

/**
 * Shape any failure as `{ error: { code, message, retryable } }`.
 *
 * Every error goes through here, not only the ones a tool raised on
 * purpose: an unexpected exception handed to the SDK would reach the client
 * as raw text, unsanitized and without a code.
 */
function errorReply(error: unknown): ToolReply {
  const known = error instanceof McpToolError;
  const raw = error instanceof Error ? error.message : String(error);
  const clean = sanitizeToolOutput(raw);
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          error: {
            code: known ? error.code : 'INTERNAL_ERROR',
            message: clean.text,
            retryable: known ? error.retryable : false
          },
          ...(clean.modified ? { sanitized: true } : {})
        })
      }
    ],
    isError: true
  };
}
