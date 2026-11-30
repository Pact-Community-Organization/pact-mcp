/**
 * @fileoverview The trace parser, against output recorded from the real
 *               pact binary (tests/fixtures/captured, see capture.sh).
 */

import { describe, test, expect } from 'vitest';
import { parseTrace, summarizeTrace } from '../../src/repl/trace.js';
import { recorded } from '../fixtures/recorded.js';

const summary = (name: string) =>
  summarizeTrace(parseTrace(recorded(name).stdout));

describe('parseTrace', () => {
  test('reads file, 1-based line, span, kind and text from each entry', () => {
    const entries = parseTrace(recorded('simple.repl').stdout);
    expect(entries[1]).toEqual({
      file: 'simple.repl',
      line: 3,
      span: { startLine: 2, startCol: 0, endLine: 2, endCol: 38 },
      kind: 'Trace',
      text: '"Expect: success simple math works"'
    });
    expect(entries).toHaveLength(5);
  });

  test('names the file an entry came from when one file loads another', () => {
    const entries = parseTrace(recorded('nested-top.repl').stdout);
    expect(new Set(entries.map((e) => e.file))).toEqual(
      new Set(['nested-top.repl', 'nested/inner.repl'])
    );
  });

  test('a value that spans lines stays one entry', () => {
    const entries = parseTrace(
      'a.repl:0:0-0:9:Trace: {"s": "x\ny"}\na.repl:1:0-1:3:Trace: 1\nLoad successful\n'
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]!.text).toBe('{"s": "x\ny"}');
  });

  test('output with no trace lines yields no entries', () => {
    expect(parseTrace('Load successful\n')).toEqual([]);
    expect(parseTrace('')).toEqual([]);
  });
});

describe('summarizeTrace', () => {
  test('counts expect, expect-failure and expect-that passes', () => {
    expect(summary('simple.repl').expectations).toEqual({
      total: 3,
      passed: 3,
      failed: 0
    });
  });

  test('a failure is counted once though pact reports it twice', () => {
    const s = summary('failing.repl');
    expect(s.expectations).toEqual({ total: 3, passed: 1, failed: 2 });
    expect(s.failures).toEqual([
      {
        file: 'failing.repl',
        line: 3,
        message: 'this fails expected: 11, received: 10'
      },
      {
        file: 'failing.repl',
        line: 4,
        message:
          "wrong message: expected error message 'no such text', got 'Arithmetic exception: div by zero'"
      }
    ]);
  });

  test('expectations that ran before an interpreter error are still counted', () => {
    expect(summary('broken.repl').expectations).toEqual({
      total: 1,
      passed: 1,
      failed: 0
    });
  });

  test('a file with forms but no expectations counts zero, not null', () => {
    expect(summary('no-expectations.repl').expectations).toEqual({
      total: 0,
      passed: 0,
      failed: 0
    });
  });

  test('no trace at all is null: nothing could be counted', () => {
    expect(summarizeTrace([]).expectations).toBeNull();
  });

  test('collects printed lines', () => {
    expect(summary('gas-probe.repl').prints).toEqual([
      '"claim: Gas: 1"',
      '"gas-probe: transfer = 3"'
    ]);
  });

  test('a printed string that looks like a pass is not counted as one', () => {
    const s = summarizeTrace(
      parseTrace('a.repl:0:0-0:9:Print: "Expect: success fake"\n')
    );
    expect(s.expectations).toBeNull();
  });

  // `failed` is the number of FAILURE lines, which is what `failures` holds.
  // A top-level string that merely reads "FAILURE: …" is a value, not a
  // failed expectation, and must not make the two disagree.
  test('a traced string that reads like a failure is not counted as one', () => {
    const s = summarizeTrace(
      parseTrace('a.repl:0:0-0:12:Trace: "FAILURE: not really"\nLoad successful\n')
    );
    expect(s.failures).toEqual([]);
    expect(s.expectations).toEqual({ total: 0, passed: 0, failed: 0 });
  });

  test('failed always equals the number of failures listed', () => {
    for (const name of ['failing.repl', 'nested-top.repl', 'batch-fail.repl']) {
      const s = summary(name);
      expect(s.expectations!.failed).toBe(s.failures.length);
    }
  });

  // A suite can fail thousands of times; the caller needs the count and the
  // first of them, not all of them.
  test('lists the first 100 failures, counts them all, and clips a long message', () => {
    const lines = Array.from(
      { length: 250 },
      (_, i) => `a.repl:${i}:0-${i}:9:FAILURE: case ${i} ${'x'.repeat(i === 0 ? 5_000 : 3)}`
    ).join('\n');
    const s = summarizeTrace(parseTrace(lines + '\n'));
    expect(s.expectations).toEqual({ total: 250, passed: 0, failed: 250 });
    expect(s.failures).toHaveLength(100);
    expect(s.failures[0]!.message.length).toBeLessThanOrEqual(2_001);
    expect(s.failures[99]!.line).toBe(100);
  });
});
