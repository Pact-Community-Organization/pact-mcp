/**
 * @fileoverview pact_gas_estimate tool implementation
 * @description Runs a .repl file and reports the gas readings it takes.
 *              The .repl file is the source of truth — this tool does NOT
 *              inject probes; it only reads them.
 *
 *              A reading is a top-level `(env-gas)` call. The idiom:
 *
 *                (env-gasmodel "table")
 *                (env-gaslimit 150000)
 *                (env-gas 0)                       ; reset
 *                (coin.transfer "alice" "bob" 1.0) ; the thing measured
 *                (env-gas)                         ; the reading
 *
 *              Pact prints the value of a top-level form only under
 *              `--trace`, as `file:L:C-L:C:Trace: 32`. An integer on a
 *              trace line is a gas reading only if the form at that
 *              position IS `(env-gas)`, so each candidate is checked
 *              against the source. Each reading is labelled with the code
 *              line before it — what it measured — or with a comment
 *              written after the `(env-gas)`.
 *
 *              Printed readings are recognised too — a printed line that
 *              names gas and ends in the number (or a list of them):
 *                (print (format "GAS transfer: {}" [(env-gas)]))
 *                (print (format "transfer: Gas: {}" [(env-gas)]))
 *                (print (format "gas-probe: transfer = {}" [(env-gas)]))
 */

import fs from 'node:fs';
import { z } from 'zod';
import { resolveInsideWorkspace } from '@pact-community/mcp-shared';
import {
  resolveReplTarget,
  runRepl,
  type ReplRunnerConfig
} from '../repl/run.js';
import type { TraceEntry } from '../repl/trace.js';
import { capText, MAX_REPL_TIMEOUT_MS } from './repl-run.js';

export const GasEstimateInputShape = {
  file: z
    .string()
    .min(1)
    .describe(
      'Workspace-relative path to a .repl file that takes gas readings with top-level (env-gas) calls.'
    ),
  gasLimit: z
    .number()
    .int()
    .min(1)
    .max(150_000)
    .default(150_000)
    .describe(
      'Ceiling to compare each reading against (default 150000, the per-transaction limit on Chainweb).'
    ),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(MAX_REPL_TIMEOUT_MS)
    .optional()
    .describe('Stop the run after this many ms (default 50000).')
};

export const GasEstimateInputSchema = z.object(GasEstimateInputShape);

export interface GasMeasurement {
  /** What was measured: the code line before the reading, or its comment. */
  label?: string;
  gas: number;
  /** File the reading was taken in. */
  file?: string;
  /** 1-based line of the reading. */
  line?: number;
  /** True when the reading is above `gasLimit`. */
  overLimit?: boolean;
}

export interface GasEstimateResult {
  file: string;
  exitCode: number | null;
  measurements: GasMeasurement[];
  /** Largest single reading. */
  maxGas?: number;
  /** Sum of all readings. */
  totalGas?: number;
  gasLimit: number;
  /** True when any reading is above `gasLimit`. */
  overLimit: boolean;
  warning?: string;
  /** Interpreter error, when the file did not load. */
  interpreterError?: string;
  truncated: boolean;
  durationMs: number;
}

export interface GasEstimateToolConfig extends ReplRunnerConfig {
  timeoutMs?: number;
}

export function createGasEstimateTool(config: GasEstimateToolConfig) {
  return async function gasEstimate(
    args: unknown
  ): Promise<{ content: GasEstimateResult[] }> {
    const input = GasEstimateInputSchema.parse(args);
    const target = resolveReplTarget(config.workspaceRoot, input.file);
    const outcome = await runRepl(
      config,
      target,
      input.timeoutMs ?? config.timeoutMs ?? 50_000
    );

    const source = createSourceReader(target.cwd);
    const measurements: GasMeasurement[] = [];
    for (const entry of outcome.entries) {
      const found =
        entry.kind === 'Print'
          ? fromPrint(entry)
          : entry.kind === 'Trace'
            ? [fromEnvGas(entry, source)]
            : [];
      for (const m of found) {
        if (!m) continue;
        if (m.gas > input.gasLimit) m.overLimit = true;
        measurements.push(m);
      }
    }

    const result: GasEstimateResult = {
      file: input.file,
      exitCode: outcome.exitCode,
      measurements,
      gasLimit: input.gasLimit,
      overLimit: measurements.some((m) => m.overLimit === true),
      truncated: outcome.outputLimitHit,
      durationMs: outcome.durationMs
    };
    if (outcome.error) result.interpreterError = capText(outcome.error);
    if (measurements.length === 0) {
      result.warning =
        'No gas readings found. Take one after the call to measure, either as a top-level (env-gas) or printed: (env-gasmodel "table") (env-gaslimit 150000) (env-gas 0) <call> (print (format "GAS <label>: {}" [(env-gas)])). A reading that is only compared, as in (expect "…" true (< (env-gas) 5000)), is checked by the file but not printed, so it cannot be reported.';
    } else {
      result.maxGas = Math.max(...measurements.map((m) => m.gas));
      result.totalGas = measurements.reduce((a, m) => a + m.gas, 0);
      if (result.maxGas === 0) {
        result.warning =
          'Every reading is 0: the file does not meter gas. Add (env-gasmodel "table") and (env-gaslimit 150000) before the first reading.';
      }
    }
    return { content: [result] };
  };
}

type SourceReader = (file: string) => string[] | null;

/** Read (and cache) source files the trace names, inside the workspace only. */
function createSourceReader(workspaceRoot: string): SourceReader {
  const cache = new Map<string, string[] | null>();
  return (file) => {
    if (cache.has(file)) return cache.get(file)!;
    let lines: string[] | null = null;
    try {
      const resolved = resolveInsideWorkspace(workspaceRoot, file);
      lines = fs.readFileSync(resolved, 'utf-8').split('\n');
    } catch {
      lines = null;
    }
    cache.set(file, lines);
    return lines;
  };
}

/** A traced integer whose form is exactly `(env-gas)`. */
function fromEnvGas(entry: TraceEntry, source: SourceReader): GasMeasurement | null {
  if (!/^\d+$/.test(entry.text)) return null;
  const { startLine, startCol, endLine, endCol } = entry.span;
  if (startLine !== endLine) return null;
  const lines = source(entry.file);
  const line = lines?.[startLine];
  if (line === undefined) return null;
  if (!/^\(\s*env-gas\s*\)$/.test(line.slice(startCol, endCol))) return null;

  const label = trailingComment(line.slice(endCol)) ?? precedingCode(lines!, startLine);
  return {
    ...(label ? { label } : {}),
    gas: Number.parseInt(entry.text, 10),
    file: entry.file,
    line: entry.line
  };
}

/** The nearest earlier line that is code: what the reading measured. */
function precedingCode(lines: string[], index: number): string | undefined {
  for (let i = index - 1; i >= 0; i--) {
    const text = lines[i]!.trim();
    if (text.length === 0 || text.startsWith(';')) continue;
    if (/^\(\s*env-gas\b/.test(text)) return undefined;
    return text.length > 120 ? text.slice(0, 120) + '…' : text;
  }
  return undefined;
}

/** Longest text examined for a label or a printed reading. */
const MAX_LABEL_SOURCE = 240;

/** The text of a `; comment` following the reading on its line, if any. */
function trailingComment(rest: string): string | undefined {
  const text = rest.slice(0, MAX_LABEL_SOURCE).trim();
  if (!text.startsWith(';')) return undefined;
  const label = text.replace(/^;+/, '').trim();
  return label.length > 0 ? label : undefined;
}

/**
 * Printed readings: a short printed line that names gas and ends in the
 * number. Suites word these freely —
 *
 *   "GAS claim: 412"        "claim: Gas: 412"     "gas: transfer = 412"
 *   "transfer to a long account gas 412"          "gas-probe: transfer = 412"
 *   "WORST-CASE DRAW GAS (10 winners): 4175 of 150000"
 *   "GAS per claim, two boards: [812, 1904]"
 *
 * — so the rule is the two things they share: the word `gas`, and a whole
 * number at the end (alone, followed by `of <budget>`, or a list of them).
 * The rest of the line is the label. pact prints a string with its quotes.
 *
 * Parsed by position, not by a backtracking pattern, and only for short
 * lines: what a file prints is its own to choose, and a pattern with two
 * lazy gaps took seconds on a single long line.
 */
function fromPrint(entry: TraceEntry): GasMeasurement[] {
  let text = entry.text.trim();
  if (text.length > MAX_LABEL_SOURCE) return [];
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1).trim();
  }

  let head: string;
  let values: number[];
  if (text.endsWith(']')) {
    // A list of readings: "...: [812, 1904]"
    const open = text.lastIndexOf('[');
    if (open < 0) return [];
    const items = text.slice(open + 1, -1).split(',');
    values = [];
    for (const item of items) {
      const t = item.trim();
      if (!/^\d+$/.test(t)) return [];
      values.push(Number.parseInt(t, 10));
    }
    head = text.slice(0, open);
  } else {
    // "... 4175 of 150000": the reading, then the budget it is held to.
    const budget = /\s+of\s+\d+$/.exec(text);
    const body = budget ? text.slice(0, budget.index) : text;
    // A whole integer at the end, not the tail of 0.5 or v2.
    const digits = /(?:^|[\s:=])(\d+)$/.exec(body);
    if (!digits) return [];
    values = [Number.parseInt(digits[1]!, 10)];
    head = body.slice(0, body.length - digits[1]!.length);
  }
  if (values.some((v) => !Number.isSafeInteger(v))) return [];

  // The word: `gas` on its own (or `gas-probe`), in any case.
  const words = [...head.matchAll(/\bgas(?:-probe)?(?![A-Za-z0-9_-])/gi)];
  if (words.length === 0) return [];
  // Leading "GAS …" names the line; otherwise the last mention is dropped.
  const word = words[0]!.index === 0 ? words[0]! : words[words.length - 1]!;
  const label = (
    head.slice(0, word.index) +
    ' ' +
    head.slice(word.index + word[0].length)
  )
    .replace(/\s+/g, ' ')
    .replace(/^[\s:=,-]+/, '')
    .replace(/(?:\s*[:=,-])+\s*$/, '')
    .replace(/\s+([:,)])/g, '$1')
    .trim();

  return values.map((gas, i) => {
    const name =
      values.length === 1
        ? label
        : `${label}${label.length > 0 ? ' ' : ''}[${i + 1} of ${values.length}]`;
    return {
      ...(name.length > 0 ? { label: name } : {}),
      gas,
      file: entry.file,
      line: entry.line
    };
  });
}
