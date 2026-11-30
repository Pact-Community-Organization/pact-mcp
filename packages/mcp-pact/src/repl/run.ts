/**
 * @fileoverview Run one `.repl` file with the pact binary, under `--trace`.
 *
 * Shared by `pact_repl_run`, `pact_repl_run_many` and `pact_gas_estimate`,
 * so the three agree on how a file is located, run and read.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  resolveInsideWorkspace,
  spawnWithOutput,
  McpToolError
} from '@pact-community/mcp-shared';
import {
  parseTrace,
  summarizeTrace,
  type TraceEntry,
  type TraceSummary
} from './trace.js';

export interface ReplRunnerConfig {
  workspaceRoot: string;
  pactBin: string;
  /** Env for the child process (allowlisted by the server). */
  childEnv?: NodeJS.ProcessEnv;
}

export interface ReplTarget {
  /** The path as the caller gave it. */
  file: string;
  /** Path handed to pact: relative to the workspace root. */
  arg: string;
  /** Canonical workspace root, used as the child's working directory. */
  cwd: string;
}

/**
 * Validate a caller-supplied `.repl` path and turn it into what pact is
 * run with.
 *
 * pact gets the path RELATIVE to the workspace root, with the root as its
 * working directory. Its output then names files the same way the caller
 * does, instead of repeating the machine's absolute path on every line, and
 * a workspace that lives under a directory with unusual characters still
 * works, since that directory never appears in an argument.
 */
export function resolveReplTarget(workspaceRoot: string, file: string): ReplTarget {
  if (!file.endsWith('.repl')) {
    throw new McpToolError(
      'INVALID_FILE_TYPE',
      `File must have .repl extension: ${file}`,
      false
    );
  }
  const resolved = resolveInsideWorkspace(workspaceRoot, file);
  if (!fs.existsSync(resolved)) {
    throw new McpToolError('FILE_NOT_FOUND', `REPL file not found: ${file}`, false);
  }
  const cwd = fs.realpathSync(workspaceRoot);
  const rel = path.relative(cwd, resolved);
  // A leading '-' would be read by pact as an option.
  return { file, arg: rel.startsWith('-') ? `./${rel}` : rel, cwd };
}

export interface ReplOutcome {
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** pact printed more than the server keeps; the run was stopped. */
  outputLimitHit: boolean;
  entries: TraceEntry[];
  summary: TraceSummary;
  /** "Load successful" seen and no "Load failed". */
  loadStatus: 'success' | 'failed' | 'error';
  /** Interpreter error text (stderr without the "Load failed" line). */
  error?: string;
}

export async function runRepl(
  config: ReplRunnerConfig,
  target: ReplTarget,
  timeoutMs: number
): Promise<ReplOutcome> {
  const startedAt = Date.now();
  let result: Awaited<ReturnType<typeof spawnWithOutput>>;
  try {
    result = await spawnWithOutput(config.pactBin, ['--trace', target.arg], {
      cwd: target.cwd,
      timeout: timeoutMs,
      ...(config.childEnv ? { env: config.childEnv } : {})
    });
  } catch (error) {
    if (error instanceof McpToolError) {
      if (error.code === 'SPAWN_TIMEOUT') {
        throw new McpToolError(
          'REPL_TIMEOUT',
          `${target.file} was still running after ${timeoutMs} ms and was stopped. Pass a larger timeoutMs if the file is expected to take longer.`,
          true
        );
      }
      throw error;
    }
    throw new McpToolError(
      'EXECUTION_ERROR',
      `Failed to execute pact: ${(error as Error).message ?? String(error)}`,
      true
    );
  }
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  const entries = parseTrace(stdout);
  const failed = /^Load failed/m.test(stdout) || /^Load failed/m.test(stderr);
  const loadStatus: ReplOutcome['loadStatus'] =
    /^Load successful/m.test(stdout) && !failed
      ? 'success'
      : failed
        ? 'failed'
        : 'error';
  const error = stderr
    .split('\n')
    .filter((l) => l.trim() !== 'Load failed')
    .join('\n')
    .trim();
  return {
    exitCode: result.exitCode,
    durationMs: Date.now() - startedAt,
    stdout,
    stderr,
    outputLimitHit: result.outputLimitHit === true,
    entries,
    summary: summarizeTrace(entries),
    loadStatus,
    ...(error.length > 0 ? { error } : {})
  };
}

/** Largest output returned as is. Beyond it only the essentials are kept. */
export const COMPACT_OUTPUT_BYTES = 8 * 1024;
/** Cap on the output of a `verbose` run. */
export const VERBOSE_OUTPUT_BYTES = 200 * 1024;
export const TRUNCATION_MARKER = '\n…[truncated at 200KB]';

/**
 * Choose what of pact's output goes back to the caller.
 *
 * A model pays for every byte it is handed, and a large suite traces
 * megabytes. The counts and the failures are already structured fields, so:
 * a small output is returned whole; a large one is reduced to what the file
 * printed on purpose (`print`) unless the caller asks for everything.
 */
export function selectOutput(
  outcome: ReplOutcome,
  verbose: boolean
): { output: string; truncated: boolean; outputTrimmed: boolean } {
  if (verbose || outcome.stdout.length <= COMPACT_OUTPUT_BYTES) {
    if (outcome.stdout.length > VERBOSE_OUTPUT_BYTES) {
      return {
        output: outcome.stdout.slice(0, VERBOSE_OUTPUT_BYTES) + TRUNCATION_MARKER,
        truncated: true,
        outputTrimmed: false
      };
    }
    return {
      output: outcome.stdout.trimEnd(),
      truncated: outcome.outputLimitHit,
      outputTrimmed: false
    };
  }
  const prints = outcome.summary.prints.join('\n');
  const kept =
    prints.length > COMPACT_OUTPUT_BYTES
      ? '…' + prints.slice(prints.length - COMPACT_OUTPUT_BYTES)
      : prints;
  return {
    output: kept,
    truncated: outcome.outputLimitHit || prints.length > COMPACT_OUTPUT_BYTES,
    outputTrimmed: true
  };
}

/** Did the file pass: loaded, exited 0, and no expectation failed. */
export function replPassed(outcome: ReplOutcome): boolean {
  return (
    outcome.loadStatus === 'success' &&
    outcome.exitCode === 0 &&
    outcome.summary.failures.length === 0 &&
    !outcome.outputLimitHit
  );
}
