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
 *              Printed readings are recognised too. pact reports where
 *              a printed line came from, and the source there says what
 *              each number on it is:
 *
 *                (print (format "GAS transfer: {} of {}" [(env-gas) 150000]))
 *
 *              prints "GAS transfer: 712 of 150000", and the reading is
 *              712 because the first `{}` is `(env-gas)` — not because of
 *              how the line is worded. See `fromPrint`.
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
import {
  locateValues,
  parsePrintFormat,
  MAX_PRINT_FORM,
  type PrintFormat
} from '../repl/print-form.js';
import { maskNonCode } from '../analysis/mask.js';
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
  /**
   * The number is one the file computed and printed on a line it labels
   * gas, not the value of an `(env-gas)` call: what it measures is the
   * file's word.
   */
  derived?: true;
}

/** A printed line that mentions gas and holds no reading the tool can vouch for. */
export interface OtherGasLine {
  file: string;
  /** 1-based line of the print. */
  line: number;
  text: string;
}

export interface GasEstimateResult {
  file: string;
  exitCode: number | null;
  /** The readings, in order — the first 500 when there are more. */
  measurements: GasMeasurement[];
  /** Present when more readings were found than `measurements` lists. */
  measurementsTruncated?: true;
  /** How many readings were found, when that is more than are listed. */
  measurementCount?: number;
  /** Largest single reading, over all readings found. */
  maxGas?: number;
  /** Sum of all readings found. */
  totalGas?: number;
  gasLimit: number;
  /** True when any reading is above `gasLimit`. */
  overLimit: boolean;
  /**
   * Printed lines that mention gas but whose number could not be tied to
   * an `(env-gas)` in the source — the first 20. They are not readings and
   * count towards nothing above; read them as text.
   */
  otherGasLines?: OtherGasLine[];
  /** How many such lines there were, when more than are listed. */
  otherGasLineCount?: number;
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
    // What a file prints is its own to choose, so the lists are capped;
    // the maximum, the sum and overLimit still cover every reading found.
    const printed = createPrintReader(source);
    const measurements: GasMeasurement[] = [];
    const otherGasLines: OtherGasLine[] = [];
    let found = 0;
    let others = 0;
    let maxGas = 0;
    let totalGas = 0;
    let overLimit = false;
    for (const entry of outcome.entries) {
      let readings: Array<GasMeasurement | null>;
      if (entry.kind === 'Print') {
        const read = printed(entry, measurements.length < MAX_MEASUREMENTS);
        if (read === 'other') {
          others++;
          if (otherGasLines.length < MAX_OTHER_LINES) {
            otherGasLines.push({
              file: entry.file,
              line: entry.line,
              text: printedText(entry).slice(0, MAX_PRINTED)
            });
          }
          continue;
        }
        readings = read;
      } else if (entry.kind === 'Trace') {
        readings = [fromEnvGas(entry, source)];
      } else {
        continue;
      }
      for (const m of readings) {
        if (!m) continue;
        found++;
        if (m.gas > maxGas) maxGas = m.gas;
        totalGas += m.gas;
        if (m.gas > input.gasLimit) {
          m.overLimit = true;
          overLimit = true;
        }
        if (measurements.length < MAX_MEASUREMENTS) measurements.push(m);
      }
    }

    const result: GasEstimateResult = {
      file: input.file,
      exitCode: outcome.exitCode,
      measurements,
      gasLimit: input.gasLimit,
      overLimit,
      truncated: outcome.outputLimitHit,
      durationMs: outcome.durationMs
    };
    if (found > measurements.length) {
      result.measurementsTruncated = true;
      result.measurementCount = found;
    }
    if (others > 0) {
      result.otherGasLines = otherGasLines;
      if (others > otherGasLines.length) result.otherGasLineCount = others;
    }
    if (outcome.error) result.interpreterError = capText(outcome.error);
    if (found === 0) {
      result.warning =
        'No gas readings found. A reading is the value of an (env-gas) call: at the top level, or printed with (print (format "GAS <label>: {}" [(env-gas)])) after (env-gasmodel "table") (env-gaslimit 150000) (env-gas 0) <call>. A reading that is only compared, as in (expect "…" true (< (env-gas) 5000)), is never printed and cannot be reported.' +
        (others > 0
          ? ' otherGasLines lists printed lines that mention gas but could not be tied to an (env-gas).'
          : '');
    } else {
      result.maxGas = maxGas;
      result.totalGas = totalGas;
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

/** Longest text examined for a label after a top-level reading. */
const MAX_LABEL_SOURCE = 240;

/** Longest printed line examined, and the most of one passed through. */
const MAX_PRINTED = 500;

/** Most readings listed in one result. */
export const MAX_MEASUREMENTS = 500;

/** Most printed lines passed through as text. */
export const MAX_OTHER_LINES = 20;

/** `gas` as a word of its own (or `gas-probe`), in any case. */
const GAS_WORD = /\bgas(?:-probe)?(?![A-Za-z0-9_-])/i;
const GAS_WORDS = /\bgas(?:-probe)?(?![A-Za-z0-9_-])/gi;

const ENV_GAS = /^\(\s*env-gas\s*\)$/;

/** The text of a `; comment` following the reading on its line, if any. */
function trailingComment(rest: string): string | undefined {
  const text = rest.slice(0, MAX_LABEL_SOURCE).trim();
  if (!text.startsWith(';')) return undefined;
  const label = text.replace(/^;+/, '').trim();
  return label.length > 0 ? label : undefined;
}

/** What pact printed, without the quotes it puts around a string. */
function printedText(entry: TraceEntry): string {
  const text = entry.text;
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"')
    ? text.slice(1, -1)
    : text;
}

type PrintReader = (
  entry: TraceEntry,
  wantLabel: boolean
) => GasMeasurement[] | 'other';

/**
 * Printed readings.
 *
 * pact reports the position of the `(print …)` that produced a line. When
 * the source there is `(print (format "<template>" [<arguments>]))`, the
 * printed text is the template with each `{}` filled in, so every value on
 * the line can be traced to the expression behind it:
 *
 *   - a `{}` whose expression is `(env-gas)`, or a name bound to it by the
 *     enclosing `let` (`(let ((g (env-gas))) (print (format "…{}" [g])))`),
 *     is a reading. Other numbers on the line — a budget, a step, a chain
 *     id — are not, whatever the wording;
 *   - failing that, a template that names `gas` and has exactly ONE `{}`,
 *     filled by something the file computed (a difference of two readings,
 *     a list of them), is a reading marked `derived`: the file says it is
 *     gas, and there is no other number it could mean;
 *   - anything else that mentions gas — a plain string, a template with
 *     several computed values, a constant such as a limit — is passed
 *     through as text in `otherGasLines`. It is never turned into a number.
 *
 * An earlier version read "a line that names gas and ends in a number".
 * `"gas: 160000, step: 2"` was then a reading of 2.
 */
function createPrintReader(source: SourceReader): PrintReader {
  const forms = new Map<string, PrintFormat | null>();
  const bindings = new Map<string, boolean>();

  const formAt = (entry: TraceEntry): PrintFormat | null => {
    const { startLine, startCol, endLine, endCol } = entry.span;
    const key = `${entry.file}\0${startLine}:${startCol}-${endLine}:${endCol}`;
    const known = forms.get(key);
    if (known !== undefined) return known;
    const text = sourceRange(source(entry.file), entry.span);
    const parsed = text === null ? null : parsePrintFormat(text);
    forms.set(key, parsed);
    return parsed;
  };

  const isGas = (arg: string, entry: TraceEntry): boolean => {
    if (ENV_GAS.test(arg)) return true;
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(arg)) return false;
    const key = `${entry.file}\0${entry.span.startLine}:${entry.span.startCol}\0${arg}`;
    let bound = bindings.get(key);
    if (bound === undefined) {
      bound = boundToEnvGas(arg, source(entry.file), entry.span);
      bindings.set(key, bound);
    }
    return bound;
  };

  return (entry, wantLabel) => {
    const raw = printedText(entry);
    if (raw.length > MAX_PRINTED) {
      return GAS_WORD.test(raw.slice(0, MAX_PRINTED)) ? 'other' : [];
    }
    const other = (): GasMeasurement[] | 'other' =>
      GAS_WORD.test(raw) ? 'other' : [];

    const form = formAt(entry);
    if (!form) return other();
    const ranges = locateValues(form.template, raw);
    if (!ranges || ranges.length === 0 || form.args.length < ranges.length) {
      return other();
    }

    const at = { file: entry.file, line: entry.line };
    const label = (start: number) =>
      wantLabel ? labelBefore(raw, start, ranges[ranges.length - 1]![1]) : undefined;

    // 1. Values whose expression is (env-gas).
    const direct: GasMeasurement[] = [];
    for (let i = 0; i < ranges.length; i++) {
      if (!isGas(form.args[i]!, entry)) continue;
      const [start, end] = ranges[i]!;
      const gas = wholeNumber(raw.slice(start, end));
      if (gas === null) continue;
      const name = label(start);
      direct.push({ ...(name ? { label: name } : {}), gas, ...at });
    }
    if (direct.length > 0) return direct;

    // 2. One computed value on a line the file labels gas.
    if (
      ranges.length === 1 &&
      GAS_WORD.test(form.template) &&
      !isConstant(form.args[0]!)
    ) {
      const [start, end] = ranges[0]!;
      const values = wholeNumbers(raw.slice(start, end));
      if (values) {
        const name = label(start);
        return values.map((gas, i) => {
          const numbered =
            values.length === 1
              ? name
              : `${name ? name + ' ' : ''}[${i + 1} of ${values.length}]`;
          return {
            ...(numbered ? { label: numbered } : {}),
            gas,
            ...at,
            derived: true as const
          };
        });
      }
    }
    return other();
  };
}

/** The source text of a span pact reported (0-based lines, end exclusive). */
function sourceRange(
  lines: string[] | null,
  span: TraceEntry['span']
): string | null {
  if (!lines) return null;
  const { startLine, startCol, endLine, endCol } = span;
  if (endLine < startLine || endLine - startLine > 80) return null;
  const first = lines[startLine];
  const lastLine = lines[endLine];
  if (first === undefined || lastLine === undefined) return null;
  if (startLine === endLine) return first.slice(startCol, endCol);
  const parts = [first.slice(startCol)];
  let size = parts[0]!.length;
  for (let i = startLine + 1; i < endLine; i++) {
    size += lines[i]!.length + 1;
    if (size > MAX_PRINT_FORM) return null;
    parts.push(lines[i]!);
  }
  parts.push(lastLine.slice(0, endCol));
  return parts.join('\n');
}

/** How far back, and how much text, is searched for the `let` around a print. */
const MAX_BINDING_LINES = 400;
const MAX_BINDING_TEXT = 20_000;

/**
 * Whether `name`, used in a print at `span`, is bound to `(env-gas)` by the
 * form the print stands in: the nearest binding of that name before the
 * print, within the same top-level form, is `(name (env-gas))`.
 *
 * The top-level form is taken to start at the nearest earlier line that
 * opens a bracket in column 0. A form laid out otherwise only shortens the
 * search, which can leave a reading `derived` or unread — never invent one.
 */
function boundToEnvGas(
  name: string,
  lines: string[] | null,
  span: TraceEntry['span']
): boolean {
  if (!lines) return false;
  let top = span.startLine;
  if (span.startCol === 0 && lines[top]?.startsWith('(')) return false;
  const floor = Math.max(0, span.startLine - MAX_BINDING_LINES);
  while (top > floor && !lines[top]!.startsWith('(')) top--;
  if (!lines[top]?.startsWith('(')) return false;

  const parts: string[] = [];
  let size = 0;
  for (let i = top; i < span.startLine; i++) {
    size += lines[i]!.length + 1;
    if (size > MAX_BINDING_TEXT) return false;
    parts.push(lines[i]!);
  }
  parts.push((lines[span.startLine] ?? '').slice(0, span.startCol));
  // Comments and strings blanked: a binding written in either is not one.
  const code = maskNonCode(parts.join('\n'));

  // The name is letters, digits, `-` and `_` only (checked by the caller).
  const binding = new RegExp(`\\(\\s*${name}(?::[^\\s()]{1,40})?\\s+`, 'g');
  let lastEnd = -1;
  for (let m = binding.exec(code); m !== null; m = binding.exec(code)) {
    lastEnd = m.index + m[0].length;
  }
  if (lastEnd < 0) return false;
  return /^\(\s*env-gas\s*\)\s*\)/.test(code.slice(lastEnd, lastEnd + 200));
}

/** A number or string literal: a constant the file wrote, not a measurement. */
function isConstant(arg: string): boolean {
  return /^-?\d[\d.]*$/.test(arg) || arg.startsWith('"');
}

/** `"412"` → 412; anything else → null. */
function wholeNumber(text: string): number | null {
  if (text.length === 0 || text.length > 16) return null;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/** `"412"` → [412]; `"[812, 1904]"` → [812, 1904]; anything else → null. */
function wholeNumbers(text: string): number[] | null {
  const one = wholeNumber(text);
  if (one !== null) return [one];
  if (!text.startsWith('[') || !text.endsWith(']')) return null;
  const values: number[] = [];
  for (const item of text.slice(1, -1).split(',')) {
    const n = wholeNumber(item.trim());
    if (n === null) return null;
    values.push(n);
  }
  return values;
}

/**
 * A label for a reading: the line up to the number, without the word
 * `gas`; when the number comes first, what follows the last value instead.
 */
function labelBefore(raw: string, start: number, lastEnd: number): string | undefined {
  return tidyLabel(raw.slice(0, start)) ?? tidyLabel(raw.slice(lastEnd));
}

function tidyLabel(text: string): string | undefined {
  // Drop the word: a leading "GAS …" that names the line, else the last one.
  let word: RegExpMatchArray | undefined;
  for (const m of text.matchAll(GAS_WORDS)) {
    if (m.index === 0) {
      word = m;
      break;
    }
    word = m;
  }
  let label = word
    ? text.slice(0, word.index) + ' ' + text.slice(word.index! + word[0].length)
    : text;
  label = label
    .replace(/\s+/g, ' ')
    .replace(/([([{]) /g, '$1')
    .replace(/ ([)\]},:;])/g, '$1');
  // Brackets the word stood in, innermost first.
  for (let i = 0; i < 8; i++) {
    const next = label.replace(/\(\)|\[\]|\{\}/g, '');
    if (next === label) break;
    label = next;
  }
  label = trimChars(label.replace(/ {2,}/g, ' '), ' :=,.;>-/@');
  return /[A-Za-z0-9]/.test(label) ? label : undefined;
}

/** `text` without leading and trailing characters from `chars`. */
function trimChars(text: string, chars: string): string {
  let a = 0;
  let b = text.length;
  while (a < b && chars.includes(text[a]!)) a++;
  while (b > a && chars.includes(text[b - 1]!)) b--;
  return text.slice(a, b);
}
