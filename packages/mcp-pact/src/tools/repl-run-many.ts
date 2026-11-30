/**
 * @fileoverview pact_repl_run_many tool implementation
 * @description Sequentially runs multiple .repl files. Validates every path
 *              upfront, enforces a total wall-clock budget, and supports
 *              fail-fast semantics. Local-only. No network I/O. No shell.
 */

import { z } from 'zod';
import { McpToolError } from '@pact-community/mcp-shared';
import {
  resolveReplTarget,
  runRepl,
  replPassed,
  selectOutput,
  type ReplRunnerConfig,
  type ReplTarget
} from '../repl/run.js';
import type { ExpectationCounts, ReplFailure } from '../repl/trace.js';
import { capText, MAX_REPL_TIMEOUT_MS } from './repl-run.js';

// Wall-clock budget across all files combined. Spec: 5 minutes.
const DEFAULT_TOTAL_BUDGET_MS = 5 * 60 * 1000;
// Max number of files per call.
const MAX_FILES = 50;

export const ReplRunManyInputShape = {
  files: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_FILES)
    .describe(
      'Array of workspace-relative .repl file paths to run sequentially.'
    ),
  failFast: z
    .boolean()
    .default(false)
    .describe('Stop at the first file that fails and return partial results.'),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(MAX_REPL_TIMEOUT_MS)
    .optional()
    .describe(
      'Per-file limit in ms (default 60000). The whole batch stops after 5 minutes; a batch that needs longer than your client allows a tool call should be split.'
    ),
  verbose: z
    .boolean()
    .optional()
    .describe(
      'true: include each file\'s output. Default: counts, failures and errors only.'
    )
};

export const ReplRunManyInputSchema = z.object(ReplRunManyInputShape);

export interface ReplRunManyFileResult {
  file: string;
  exitCode: number | null;
  ok: boolean;
  durationMs: number;
  expectations: ExpectationCounts | null;
  failures: ReplFailure[];
  /** Interpreter error (syntax, type, runtime) that stopped the load. */
  interpreterError?: string;
  /**
   * Why the run itself failed (exitCode is null): pact could not be
   * started, or the file was stopped at its time limit.
   */
  runError?: string;
  /** Present only with `verbose`. */
  output?: string;
  truncated: boolean;
}

export interface ReplRunManyResult {
  results: ReplRunManyFileResult[];
  summary: {
    /** Files requested. */
    total: number;
    /** Files that passed. */
    passed: number;
    /** Files that ran and did not pass. */
    failed: number;
    /** Files never started (fail-fast or budget). */
    notRun: number;
    /** Expectations across every file that ran. */
    expectations: ExpectationCounts;
    totalDurationMs: number;
  };
  aborted?: boolean;
  timedOut?: boolean;
}

export interface ReplRunManyToolConfig extends ReplRunnerConfig {
  /** Per-file spawn timeout (default 60_000). */
  perFileTimeoutMs?: number;
  /** Total wall-clock budget across all files (default 300_000). */
  totalBudgetMs?: number;
}

/**
 * Factory for the repl_run_many handler.
 *
 * Contract:
 *  - Validate every path BEFORE spawning anything (fail-fast on bad inputs)
 *  - Deduplicate nothing — caller controls ordering
 *  - Run files sequentially (no parallelism — Pact can share on-disk state)
 *  - Each file gets a per-file timeout; the batch gets a total wall budget
 *  - failFast=true stops on first failing file; otherwise we run all
 */
export function createReplRunManyTool(config: ReplRunManyToolConfig) {
  return async function replRunMany(
    args: unknown
  ): Promise<{ content: ReplRunManyResult[] }> {
    const input = ReplRunManyInputSchema.parse(args);

    if (input.files.length > MAX_FILES) {
      throw new McpToolError(
        'TOO_MANY_FILES',
        `files array length ${input.files.length} exceeds maximum ${MAX_FILES}`,
        false
      );
    }

    // Validate ALL paths upfront; no side effects until every path is
    // known-good.
    const targets: ReplTarget[] = input.files.map((file) =>
      resolveReplTarget(config.workspaceRoot, file)
    );

    const totalBudgetMs = config.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS;
    const perFileTimeoutMs =
      input.timeoutMs ?? config.perFileTimeoutMs ?? 60_000;

    const results: ReplRunManyFileResult[] = [];
    const totals: ExpectationCounts = { total: 0, passed: 0, failed: 0 };
    const batchStart = Date.now();
    let aborted = false;
    let timedOut = false;

    for (const target of targets) {
      const elapsed = Date.now() - batchStart;
      if (elapsed >= totalBudgetMs) {
        timedOut = true;
        break;
      }
      const thisTimeout = Math.min(perFileTimeoutMs, totalBudgetMs - elapsed);
      const fileStart = Date.now();

      let entry: ReplRunManyFileResult;
      try {
        const outcome = await runRepl(config, target, thisTimeout);
        const counts = outcome.summary.expectations;
        if (counts) {
          totals.total += counts.total;
          totals.passed += counts.passed;
          totals.failed += counts.failed;
        }
        const selected = selectOutput(outcome, true);
        entry = {
          file: target.file,
          exitCode: outcome.exitCode,
          ok: replPassed(outcome),
          durationMs: outcome.durationMs,
          expectations: counts,
          failures: outcome.summary.failures,
          ...(outcome.error
            ? { interpreterError: capText(outcome.error) }
            : {}),
          ...(input.verbose ? { output: selected.output } : {}),
          truncated: input.verbose ? selected.truncated : outcome.outputLimitHit
        };
      } catch (error) {
        // Record the failure but don't throw — the batch continues unless
        // failFast.
        entry = {
          file: target.file,
          exitCode: null,
          ok: false,
          durationMs: Date.now() - fileStart,
          expectations: null,
          failures: [],
          runError: capText((error as Error).message ?? String(error)),
          truncated: false
        };
      }
      results.push(entry);

      if (input.failFast && !entry.ok) {
        aborted = true;
        break;
      }
    }

    const passed = results.filter((r) => r.ok).length;
    const payload: ReplRunManyResult = {
      results,
      summary: {
        total: input.files.length,
        passed,
        failed: results.length - passed,
        notRun: input.files.length - results.length,
        expectations: totals,
        totalDurationMs: Date.now() - batchStart
      }
    };
    if (aborted) payload.aborted = true;
    if (timedOut) payload.timedOut = true;

    return { content: [payload] };
  };
}
