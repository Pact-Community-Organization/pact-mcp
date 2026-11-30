/**
 * @fileoverview Parser for `pact --trace` output.
 *
 * Run without `--trace`, Pact 5 prints nothing for a passing `expect` and
 * nothing for a top-level `(env-gas)`: a green file is the single line
 * "Load successful", so there is nothing to count. With `--trace` every
 * top-level form reports its value on a line of its own:
 *
 *   tests/a.repl:0:0-0:33:Trace: "Expect: success one plus one"
 *   tests/a.repl:1:0-1:49:Trace: "Expect failure: Success: div zero"
 *   tests/a.repl:2:0-2:35:Trace: "Expect-that: success is positive"
 *   tests/a.repl:4:0-4:9:Trace: 32
 *   tests/a.repl:5:0-5:15:Print: "hello"
 *   tests/a.repl:6:0-6:18:FAILURE: bad expected: 1, received: 2
 *
 * Measured identical on Pact 5.3, 5.4 and 5.4.1. The positions are
 * `startLine:startCol-endLine:endCol`, lines counted from ZERO (the
 * interpreter's own error messages count from one). A value that spans
 * lines continues on unprefixed lines.
 *
 * What this output can and cannot be trusted for: it is text the file under
 * test also writes to. A file can print a line shaped like an entry, or
 * evaluate a string that reads like a passed expectation, and so inflate
 * the counts read here. It cannot hide a real failure: pact exits non-zero
 * when an expectation fails, and success is decided by that exit code.
 */

export type TraceKind = 'Trace' | 'Print' | 'FAILURE';

export interface TraceEntry {
  /** File as the interpreter printed it (relative to its working directory). */
  file: string;
  /** 1-based line of the form that produced the entry. */
  line: number;
  /** Zero-based span, exactly as printed. */
  span: { startLine: number; startCol: number; endLine: number; endCol: number };
  kind: TraceKind;
  text: string;
}

const ENTRY = /^(.+?):(\d+):(\d+)-(\d+):(\d+):(Trace|Print|FAILURE): ?(.*)$/;

export function parseTrace(stdout: string): TraceEntry[] {
  const entries: TraceEntry[] = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const m = ENTRY.exec(line);
    if (m) {
      const startLine = Number(m[2]);
      entries.push({
        file: m[1]!,
        line: startLine + 1,
        span: {
          startLine,
          startCol: Number(m[3]),
          endLine: Number(m[4]),
          endCol: Number(m[5])
        },
        kind: m[6] as TraceKind,
        text: m[7] ?? ''
      });
      continue;
    }
    const last = entries[entries.length - 1];
    if (last && line !== 'Load successful' && line !== 'Load failed') {
      last.text += '\n' + line;
    }
  }
  for (const e of entries) e.text = e.text.trimEnd();
  return entries;
}

export interface ExpectationCounts {
  total: number;
  passed: number;
  failed: number;
}

export interface ReplFailure {
  file: string;
  /** 1-based line of the failing form. */
  line: number;
  message: string;
}

/** Most failures listed for one file; `expectations.failed` has the count. */
export const MAX_LISTED_FAILURES = 100;
/** Longest failure message kept. */
export const MAX_FAILURE_MESSAGE = 2_000;

export interface TraceSummary {
  /** Null when the output held no trace lines at all (nothing to count). */
  expectations: ExpectationCounts | null;
  failures: ReplFailure[];
  /** Text of every `(print ...)`, in order. */
  prints: string[];
}

const PASS =
  /^"(?:Expect: success|Expect failure: Success:|Expect-that: success)(?:[ "]|$)/;

export function summarizeTrace(entries: TraceEntry[]): TraceSummary {
  const failures: ReplFailure[] = [];
  const prints: string[] = [];
  let passed = 0;
  let traced = 0;
  let failed = 0;
  for (const e of entries) {
    if (e.kind === 'FAILURE') {
      failed++;
      if (failures.length < MAX_LISTED_FAILURES) {
        failures.push({
          file: e.file,
          line: e.line,
          message:
            e.text.length > MAX_FAILURE_MESSAGE
              ? e.text.slice(0, MAX_FAILURE_MESSAGE) + '…'
              : e.text
        });
      }
    } else if (e.kind === 'Print') {
      prints.push(e.text);
    } else {
      traced++;
      if (PASS.test(e.text)) passed++;
    }
  }
  // A failed expectation is reported twice under --trace: as a Trace value
  // and as a FAILURE line. Only the FAILURE lines are counted — they are
  // what pact prints without --trace too, and they come with a failed exit.
  // `failures` lists the first of them; `failed` counts them all.
  return {
    expectations:
      traced === 0 && failed === 0
        ? null
        : { total: passed + failed, passed, failed },
    failures,
    prints
  };
}
