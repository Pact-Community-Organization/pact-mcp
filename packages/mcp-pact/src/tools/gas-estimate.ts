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
import path from 'node:path';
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
  /**
   * Present when more places a reading could come from were reported than
   * are looked up (5,000): readings from the places past that are missing
   * from everything above.
   */
  positionLimitHit?: true;
  /**
   * Source files the run reported output from that could not be read —
   * outside the workspace, over 8 MiB, or past the run's limits (the first
   * 10). Readings taken in them are missing from everything above.
   */
  unreadSources?: string[];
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
    const budget: PositionBudget = { used: 0, hit: false, unread: new Set() };
    const printed = createPrintReader(source, budget);
    const envGas = createEnvGasReader(source, budget);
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
              file: source.name(entry.file),
              line: entry.line,
              text: printedText(entry).slice(0, MAX_PRINTED)
            });
          }
          continue;
        }
        readings = read;
      } else if (entry.kind === 'Trace') {
        readings = [envGas(entry)];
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
    if (budget.hit) result.positionLimitHit = true;
    if (budget.unread.size > 0) {
      result.unreadSources = [...budget.unread].slice(0, MAX_UNREAD_LISTED);
    }
    const incomplete = budget.hit || budget.unread.size > 0;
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
      if (result.maxGas === 0 && !incomplete) {
        result.warning =
          'Every reading is 0: the file does not meter gas. Add (env-gasmodel "table") and (env-gaslimit 150000) before the first reading.';
      }
    }
    if (incomplete) {
      const why: string[] = [];
      if (budget.hit) {
        why.push(
          `more than ${MAX_POSITIONS} places a reading could come from were reported, and those past that were not looked up`
        );
      }
      if (budget.unread.size > 0) {
        why.push(
          `${budget.unread.size} source file(s) could not be read (outside the workspace, over 8 MiB, or past the run's limits): ${result.unreadSources!.join(', ')}`
        );
      }
      result.warning =
        `Incomplete: ${why.join('; ')}. Readings taken there are missing: maxGas, totalGas and overLimit do not cover them.` +
        (result.warning ? ' ' + result.warning : '');
    }
    return { content: [result] };
  };
}

/** Largest source file read to look up what a trace line refers to. */
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

/** Most source read in one run, over all files. */
const MAX_SOURCE_TOTAL_BYTES = 64 * 1024 * 1024;

/** Most distinct file names resolved in one run. */
const MAX_SOURCE_NAMES = 2_000;

/** A source file the trace names. */
interface SourceFile {
  /** Its path relative to the workspace root: how results name it. */
  name: string;
  lines: string[];
  /**
   * `lines[line]` from column `startCol` to `endCol` (to the end of the
   * line when null), in pact's columns. Null when the position is not in
   * the file or the text is longer than `max`.
   */
  slice(line: number, startCol: number, endCol: number | null, max: number): string | null;
}

interface SourceReader {
  open(file: string): SourceFile | null;
  /** The name results use for `file`: relative to the workspace root. */
  name(file: string): string;
}

/**
 * Read (and cache) source files the trace names, inside the workspace only.
 *
 * pact counts a column in characters; a JavaScript string counts UTF-16
 * units, so a character outside the Basic Multilingual Plane earlier on
 * the line (an emoji in a string, say) would shift every later position by
 * one. Lines holding such a character get a column table, built once.
 */
function createSourceReader(workspaceRoot: string): SourceReader {
  // By the name the trace used, and by the file that name leads to: one
  // file has any number of spellings (`a.repl`, `./a.repl`, `././a.repl`).
  const byName = new Map<string, SourceFile | null>();
  const byPath = new Map<string, SourceFile | null>();
  let bytesLeft = MAX_SOURCE_TOTAL_BYTES;

  const name = (file: string) =>
    path.normalize(path.isAbsolute(file) ? path.relative(workspaceRoot, file) : file);

  const load = (resolved: string, shown: string): SourceFile | null => {
    let lines: string[];
    try {
      const size = fs.statSync(resolved).size;
      if (size > MAX_SOURCE_BYTES || size > bytesLeft) return null;
      bytesLeft -= size;
      lines = fs.readFileSync(resolved, 'utf-8').split('\n');
    } catch {
      return null;
    }
    const tables = new Map<number, Uint32Array | null>();
    const table = (index: number, text: string): Uint32Array | null => {
      let t = tables.get(index);
      if (t === undefined) {
        t = /[\ud800-\udbff]/.test(text) ? columnTable(text) : null;
        tables.set(index, t);
      }
      return t;
    };
    return {
      name: shown,
      lines,
      slice(line, startCol, endCol, max) {
        const text = lines[line];
        if (text === undefined || startCol < 0) return null;
        const t = table(line, text);
        const unit = (col: number): number | null =>
          t ? (col < t.length ? t[col]! : null) : col <= text.length ? col : null;
        const a = unit(startCol);
        const b = endCol === null ? text.length : unit(endCol);
        if (a === null || b === null || b < a || b - a > max) return null;
        return text.slice(a, b);
      }
    };
  };

  return {
    name,
    open(file) {
      const known = byName.get(file);
      if (known !== undefined) return known;
      let found: SourceFile | null = null;
      if (byName.size < MAX_SOURCE_NAMES) {
        try {
          const shown = name(file);
          const resolved = resolveInsideWorkspace(workspaceRoot, shown);
          const loaded = byPath.get(resolved);
          if (loaded !== undefined) {
            found = loaded;
          } else {
            found = load(resolved, shown);
            byPath.set(resolved, found);
          }
        } catch {
          found = null;
        }
        byName.set(file, found);
      }
      return found;
    }
  };
}

/** For each character of `text`, where it starts in UTF-16 units (plus the end). */
function columnTable(text: string): Uint32Array {
  const starts: number[] = [];
  for (let i = 0; i < text.length; i++) {
    starts.push(i);
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
  }
  starts.push(text.length);
  return Uint32Array.from(starts);
}

/** Longest text examined for a label after a top-level reading. */
const MAX_LABEL_SOURCE = 240;

/** Longest printed line examined, and the most of one passed through. */
const MAX_PRINTED = 500;

/** Most readings listed in one result. */
export const MAX_MEASUREMENTS = 500;

/** Most printed lines passed through as text. */
export const MAX_OTHER_LINES = 20;

/**
 * Most distinct source positions looked up in one run. A suite prints from
 * a few hundred places at most; past this, a position is not looked up.
 */
const MAX_POSITIONS = 5_000;

/** `gas` as a word of its own (or `gas-probe`), in any case. */
const GAS_WORD = /\bgas(?:-probe)?(?![A-Za-z0-9_-])/i;
const GAS_WORDS = /\bgas(?:-probe)?(?![A-Za-z0-9_-])/gi;

/** `(env-gas)`, with nothing but ASCII blanks inside the brackets. */
const ENV_GAS = /^\([ \t\r\n]*env-gas[ \t\r\n]*\)$/;

/** What both readers of a run share: positions looked up, and what could not be. */
interface PositionBudget {
  used: number;
  hit: boolean;
  /** Files output was reported from that could not be read, as results name them. */
  unread: Set<string>;
}

/** Most unread files named in one result. */
const MAX_UNREAD_LISTED = 10;

/** Whether another position may be looked up; records it when not. */
function takePosition(budget: PositionBudget): boolean {
  if (budget.used >= MAX_POSITIONS) {
    budget.hit = true;
    return false;
  }
  budget.used++;
  return true;
}

/**
 * Whether `text` is plain ASCII: printable characters, tab, CR and LF.
 * Source is read here only when it is — the tool vouches for a form it is
 * certain to split into the same pieces the interpreter does.
 */
function isPlainAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 126 || (c < 32 && c !== 9 && c !== 10 && c !== 13)) return false;
  }
  return true;
}

type EnvGasReader = (entry: TraceEntry) => GasMeasurement | null;

/** A traced integer whose form is exactly `(env-gas)`. */
function createEnvGasReader(source: SourceReader, budget: PositionBudget): EnvGasReader {
  // null: the position is not an (env-gas). Otherwise the label found there.
  const positions = new Map<string, { label?: string; file: string } | null>();
  // The code line before a line is the same for every reading on that line.
  const before = new Map<string, string | undefined>();

  const lookUp = (entry: TraceEntry): { label?: string; file: string } | null => {
    const { startLine, startCol, endLine, endCol } = entry.span;
    if (startLine !== endLine) return null;
    const file = source.open(entry.file);
    if (!file) {
      budget.unread.add(source.name(entry.file));
      return null;
    }
    const form = file.slice(startLine, startCol, endCol, 64);
    if (!form || !ENV_GAS.test(form)) return null;
    let label =
      trailingComment(
        file.slice(startLine, endCol, null, Number.MAX_SAFE_INTEGER) ?? ''
      ) ??
      sameLineCode(
        file.slice(
          startLine,
          Math.max(0, startCol - MAX_LABEL_SOURCE),
          startCol,
          MAX_LABEL_SOURCE
        ) ?? ''
      );
    if (label === undefined) {
      const key = `${file.name}\0${startLine}`;
      if (!before.has(key)) before.set(key, precedingCode(file.lines, startLine));
      label = before.get(key);
    }
    return { ...(label ? { label } : {}), file: file.name };
  };

  return (entry) => {
    const gas = wholeNumber(entry.text);
    if (gas === null) return null;
    const { startLine, startCol, endLine, endCol } = entry.span;
    const key = `${entry.file}\0${startLine}:${startCol}-${endLine}:${endCol}`;
    let at = positions.get(key);
    if (at === undefined) {
      if (!takePosition(budget)) return null;
      at = lookUp(entry);
      positions.set(key, at);
    }
    if (!at) return null;
    return { ...(at.label ? { label: at.label } : {}), gas, file: at.file, line: entry.line };
  };
}

/** The nearest earlier line that is code: what the reading measured. */
function precedingCode(lines: string[], index: number): string | undefined {
  const floor = Math.max(0, index - 200);
  for (let i = index - 1; i >= floor; i--) {
    const text = lines[i]!.slice(0, 2_000).trim();
    if (text.length === 0 || text.startsWith(';')) continue;
    if (/^\(\s*env-gas\b/.test(text)) return undefined;
    return text.length > 120 ? text.slice(0, 120) + '…' : text;
  }
  return undefined;
}

/**
 * What stands before a reading on its own line: the code it measured, when
 * a file keeps reset, call and reading on one line. Earlier readings on the
 * line and `(env-gas N)` resets are left out.
 */
function sameLineCode(before: string): string | undefined {
  const lastReading = before.lastIndexOf('(env-gas)');
  const text = (lastReading < 0 ? before : before.slice(lastReading + 9))
    .replace(/\(env-gas [0-9]{1,16}\)/g, ' ')
    .trim();
  return text.length > 0 && !text.startsWith(';') ? text : undefined;
}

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
 *   - a `{}` whose expression is `(env-gas)`, written right there in the
 *     argument list, is a reading. Other numbers on the line — a budget, a
 *     step, a chain id — are not, whatever the wording;
 *   - failing that, a template that names `gas` and has exactly ONE `{}`,
 *     filled by anything but a literal — a name a `let` bound earlier, a
 *     difference of two readings, a list of them — is a reading marked
 *     `derived`: the file says it is gas, there is no other number it could
 *     mean, and what it measures is the file's word;
 *   - anything else that mentions gas — a plain string, a constant such as
 *     a limit, a template with several values none of which is `(env-gas)`
 *     — is passed through as text in `otherGasLines`. It is never turned
 *     into a number.
 *
 * Two earlier versions read "a line that names gas and ends in a number":
 * `"gas: 160000, step: 2"` was then a reading of 2. A third followed a
 * name back to the `let` that bound it, and vouched for a lambda parameter
 * of the same name. Scope is not something to approximate; a bound name is
 * `derived`.
 *
 * What this cannot do: the trace is text the file under test also writes
 * to. A file that prints a line shaped like pact's own report of a print
 * can attach any number to a real `(env-gas)` print. Readings are what the
 * file reports about itself.
 */
function createPrintReader(source: SourceReader, budget: PositionBudget): PrintReader {
  const forms = new Map<string, PrintFormat | null>();

  const formAt = (entry: TraceEntry): PrintFormat | null => {
    const { startLine, startCol, endLine, endCol } = entry.span;
    const key = `${entry.file}\0${startLine}:${startCol}-${endLine}:${endCol}`;
    const known = forms.get(key);
    if (known !== undefined) return known;
    if (!takePosition(budget)) return null;
    const file = source.open(entry.file);
    if (!file) budget.unread.add(source.name(entry.file));
    const text = sourceRange(file, entry.span);
    const parsed =
      text === null || !isPlainAscii(text) ? null : parsePrintFormat(text);
    forms.set(key, parsed);
    return parsed;
  };

  return (entry, wantLabel) => {
    const raw = printedText(entry);
    if (raw.length > MAX_PRINTED) {
      return GAS_WORD.test(raw.slice(0, MAX_PRINTED)) ? 'other' : [];
    }
    const other = (): GasMeasurement[] | 'other' =>
      GAS_WORD.test(raw) ? 'other' : [];

    // A format prints one quoted string. Text that runs over several lines
    // reaches this parser in pieces, and pieces can be laid over a template
    // in ways the whole text could not: it is not read.
    const whole = entry.text;
    if (
      whole.length < 2 ||
      !whole.startsWith('"') ||
      !whole.endsWith('"') ||
      whole.includes('\n')
    ) {
      return other();
    }

    const form = formAt(entry);
    if (!form) return other();
    const ranges = locateValues(form.template, raw);
    if (!ranges || ranges.length === 0 || form.args.length !== ranges.length) {
      return other();
    }

    const at = { file: source.name(entry.file), line: entry.line };
    const label = (start: number) =>
      wantLabel ? labelBefore(raw, start, ranges[ranges.length - 1]![1]) : undefined;

    // 1. Values whose expression is (env-gas).
    const direct: GasMeasurement[] = [];
    for (let i = 0; i < ranges.length; i++) {
      if (!ENV_GAS.test(form.args[i]!)) continue;
      const [start, end] = ranges[i]!;
      const gas = wholeNumber(raw.slice(start, end));
      if (gas === null) continue;
      const name = label(start);
      direct.push({ ...(name ? { label: name } : {}), gas, ...at });
    }
    if (direct.length > 0) return direct;

    // 2. One value, not a literal, on a line the file labels gas.
    if (
      ranges.length === 1 &&
      GAS_WORD.test(form.template) &&
      !isLiteral(form.args[0]!)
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

/**
 * The source text of a span pact reported (0-based lines, end exclusive),
 * or null when it is not in the file or is longer than a print form may be.
 */
function sourceRange(
  file: SourceFile | null,
  span: TraceEntry['span']
): string | null {
  if (!file) return null;
  const { startLine, startCol, endLine, endCol } = span;
  if (endLine < startLine || endLine - startLine > 80) return null;
  if (startLine === endLine) {
    return file.slice(startLine, startCol, endCol, MAX_PRINT_FORM);
  }
  const first = file.slice(startLine, startCol, null, MAX_PRINT_FORM);
  const lastPart = file.slice(endLine, 0, endCol, MAX_PRINT_FORM);
  if (first === null || lastPart === null) return null;
  const parts = [first];
  let size = first.length + lastPart.length;
  for (let i = startLine + 1; i < endLine; i++) {
    const line = file.lines[i]!;
    size += line.length + 1;
    if (size > MAX_PRINT_FORM) return null;
    parts.push(line);
  }
  parts.push(lastPart);
  return parts.join('\n');
}

/**
 * A literal the file wrote — a number, a string, a symbol, a boolean, or a
 * list or object of nothing else — not a measurement.
 */
function isLiteral(arg: string): boolean {
  return (
    arg.startsWith('"') ||
    arg.startsWith("'") ||
    arg === 'true' ||
    arg === 'false' ||
    // no name and no call anywhere in it: digits, brackets and punctuation
    !/[A-Za-z(]/.test(maskStrings(arg))
  );
}

/** `arg` with the contents of its string literals removed. */
function maskStrings(arg: string): string {
  if (!arg.includes('"')) return arg;
  return arg.replace(/"(?:[^"\\]|\\.)*"/g, '""');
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
  // Start at the first letter, digit, opening bracket or quote; end at the
  // last letter, digit, closing bracket or quote. That drops separators
  // and a bracket the number itself stood in: "claim (" → "claim".
  let a = 0;
  let b = label.length;
  while (a < b && !/[\p{L}\p{N}([{"']/u.test(label[a]!)) a++;
  while (b > a && !/[\p{L}\p{N})\]}"'%]/u.test(label[b - 1]!)) b--;
  label = label.slice(a, b);
  return /[\p{L}\p{N}]/u.test(label) ? label : undefined;
}
