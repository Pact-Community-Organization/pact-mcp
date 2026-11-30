/**
 * @fileoverview pact_repl_run tool implementation
 * @description Run a single .repl file via the pact binary and report what
 *              happened: how many expectations ran and passed, each failure
 *              with its file and line, and any interpreter error.
 *              Local-only. No network I/O. No shell interpretation.
 */

import { z } from 'zod';
import {
  resolveReplTarget,
  runRepl,
  replPassed,
  selectOutput,
  type ReplRunnerConfig
} from '../repl/run.js';
import type { ExpectationCounts, ReplFailure } from '../repl/trace.js';

export const DEFAULT_REPL_TIMEOUT_MS = 50_000;
export const MAX_REPL_TIMEOUT_MS = 600_000;

/**
 * Zod inputSchema for pact_repl_run.
 *
 * Exported as a ZodRawShape so it can be handed to `McpServer.registerTool`
 * AND hashed canonically for tools.lock.json.
 */
export const ReplRunInputShape = {
  file: z
    .string()
    .min(1)
    .describe('Path to a .repl file, relative to the workspace root.'),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(MAX_REPL_TIMEOUT_MS)
    .optional()
    .describe(
      'Stop the run after this many ms (default 50000, max 600000). The default stays under the 60 s most MCP clients allow a tool call; raise both for a long suite.'
    ),
  verbose: z
    .boolean()
    .optional()
    .describe(
      'true: return the full trace (the value of every top-level form, up to 200KB). Default: the full output when it is small, otherwise only what the file printed.'
    )
};

export const ReplRunInputSchema = z.object(ReplRunInputShape);

/**
 * Structured output returned to callers.
 */
export interface ReplRunResult {
  file: string;
  /** Loaded, exited 0, and no expectation failed. */
  success: boolean;
  loadStatus: 'success' | 'failed' | 'error';
  exitCode: number | null;
  durationMs: number;
  /**
   * How many expect / expect-failure / expect-that forms ran. Null when the
   * interpreter stopped before tracing anything.
   */
  expectations: ExpectationCounts | null;
  /** Each failed expectation, with the 1-based line of the failing form. */
  failures: ReplFailure[];
  /**
   * Interpreter error (syntax, type, runtime) that stopped the load. Named
   * apart from `error`, which is what a refused call returns.
   */
  interpreterError?: string;
  /** Things worth a second look that are not failures. */
  warnings?: string[];
  output: string;
  /** Output exceeded a size cap and was cut. */
  truncated: boolean;
  /** Output was reduced to printed lines; pass verbose=true for all of it. */
  outputTrimmed?: boolean;
}

export interface ReplRunToolConfig extends ReplRunnerConfig {
  /** Default spawn timeout (ms) when the caller passes none. */
  timeoutMs?: number;
}

/**
 * Factory for the repl-run tool handler.
 *
 * Contract:
 *  - validates input with zod
 *  - resolves the path inside the workspace (blocks traversal/symlink escape)
 *  - confirms the file exists and has a .repl extension
 *  - spawns the pact binary with NO shell, argv as string array
 *  - reads the result from the exit code and the `--trace` output
 */
export function createReplRunTool(config: ReplRunToolConfig) {
  return async function replRun(
    args: unknown
  ): Promise<{ content: ReplRunResult[] }> {
    const input = ReplRunInputSchema.parse(args);
    const target = resolveReplTarget(config.workspaceRoot, input.file);
    const outcome = await runRepl(
      config,
      target,
      input.timeoutMs ?? config.timeoutMs ?? DEFAULT_REPL_TIMEOUT_MS
    );

    const success = replPassed(outcome);
    const warnings: string[] = [];
    if (success && (outcome.summary.expectations?.total ?? 0) === 0) {
      // A file that asserts nothing passes whatever the code does.
      warnings.push(
        'The file loaded but ran no expect / expect-failure / expect-that at its top level, so it verified nothing.'
      );
    }
    if (outcome.outputLimitHit) {
      warnings.push(
        'pact printed more output than the server keeps and was stopped; the counts cover only the part that was read.'
      );
    }

    const selected = selectOutput(outcome, input.verbose === true);
    return {
      content: [
        {
          file: input.file,
          success,
          loadStatus: outcome.loadStatus,
          exitCode: outcome.exitCode,
          durationMs: outcome.durationMs,
          expectations: outcome.summary.expectations,
          failures: outcome.summary.failures,
          ...(outcome.error
            ? { interpreterError: capText(outcome.error) }
            : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          output: selected.output,
          truncated: selected.truncated,
          ...(selected.outputTrimmed ? { outputTrimmed: true } : {})
        }
      ]
    };
  };
}

/** Interpreter errors are a few lines; a runaway one is cut at 8KB. */
export function capText(text: string, max = 8 * 1024): string {
  return text.length > max ? text.slice(0, max) + '\n…[truncated]' : text;
}
