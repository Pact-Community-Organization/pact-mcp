/**
 * @fileoverview Unit tests for pact_gas_estimate. The spawn is mocked and
 *               fed output recorded from the real pact binary; the tool
 *               reads the real fixture sources to tell a gas reading from
 *               any other integer.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { createGasEstimateTool } from '../../src/tools/gas-estimate.js';
import { fixturesDir, recorded } from '../fixtures/recorded.js';

vi.mock('@pact-community/mcp-shared', async () => {
  const actual = await vi.importActual<
    typeof import('@pact-community/mcp-shared')
  >('@pact-community/mcp-shared');
  return { ...actual, spawnWithOutput: vi.fn() };
});

import { spawnWithOutput } from '@pact-community/mcp-shared';
const mockSpawn = vi.mocked(spawnWithOutput);

const tool = createGasEstimateTool({ workspaceRoot: fixturesDir, pactBin: 'pact' });

async function run(file: string, extra: Record<string, unknown> = {}) {
  mockSpawn.mockResolvedValueOnce(recorded(file));
  return (await tool({ file, ...extra })).content[0]!;
}

describe('pact_gas_estimate', () => {
  beforeEach(() => vi.clearAllMocks());

  test('reads every form of gas reading, labelled, and nothing else', async () => {
    const p = await run('gas-probe.repl');
    expect(p.measurements).toEqual([
      // (env-gas) on its own line: labelled with the call it measured
      {
        label: '(map (+ 1) (enumerate 1 100))',
        gas: 32,
        file: 'gas-probe.repl',
        line: 7
      },
      // (env-gas) ; comment: labelled with the comment
      { label: 'fold fifty', gas: 13, file: 'gas-probe.repl', line: 11 },
      // printed "LABEL: Gas: N"
      { label: 'claim', gas: 1, file: 'gas-probe.repl', line: 14 },
      // printed "gas-probe: LABEL = N"
      { label: 'transfer', gas: 3, file: 'gas-probe.repl', line: 15 }
    ]);
    expect(p).toMatchObject({
      exitCode: 0,
      maxGas: 32,
      totalGas: 49,
      gasLimit: 150_000,
      overLimit: false
    });
    expect(p.warning).toBeUndefined();
  });

  // The wording real suites use. A printed number is a reading because the
  // source says its expression is (env-gas), never because of the wording.
  describe('printed readings (gas-print.repl, recorded from pact)', () => {
    const at = (line: number) => ({ file: 'gas-print.repl', line });

    test('every (env-gas) value printed with format, labelled', async () => {
      const p = await run('gas-print.repl');
      expect(p.measurements.filter((m) => !m.derived)).toEqual([
        { label: 'claim', gas: 32, ...at(8) },
        { label: 'transfer, 24 recipients (the cap)', gas: 35, ...at(9) },
        { label: 'buy', gas: 40, ...at(10) },
        { label: 'S6 transfer to a long account', gas: 43, ...at(11) },
        // two values on the line: the one whose expression is (env-gas)
        { label: 'S3 transfer alice => true', gas: 48, ...at(12) },
        { gas: 53, ...at(13) },
        // no mention of gas at all: still the value of (env-gas)
        { label: 'its evaluation alone', gas: 55, ...at(14) },
        // a budget, a limit, a step and a chain id on the same line
        { label: 'WORST-CASE DRAW (10 winners)', gas: 59, ...at(17) },
        { label: 'claim', gas: 66, ...at(18) },
        { gas: 71, ...at(19) },
        { gas: 76, ...at(20) },
        { label: 'step 1 of 10', gas: 81, ...at(21) },
        // spread over three lines; an escaped quote in the template
        { label: 'multi a line', gas: 104, ...at(36) },
        { label: 'the "quoted"', gas: 107, ...at(39) },
        // a comma inside a string argument is not a separator: before, the
        // arguments shifted by one and the budget was reported, hiding the
        // reading
        { label: 'alice, bob', gas: 141, ...at(56) },
        // eight characters outside the BMP earlier on the line: pact counts
        // them as one column each, a JavaScript string as two
        { label: 'after emoji', gas: 164, ...at(64) },
        // ...and a top-level reading after ten of them, labelled with what
        // stands before it on its line
        { label: '"🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴"', gas: 171, ...at(65) },
        // reset, call and reading on one line: each reading is labelled
        // with its own call, not with the line above
        { label: '(+ 1 2)', gas: 1, ...at(82) },
        { label: '(map (+ 1) [1 2])', gas: 1, ...at(82) }
      ]);
    });

    // The numbers the earlier, wording-based rule reported for these lines.
    test('a budget, a limit, a step or a chain id is never the reading', async () => {
      const gas = (await run('gas-print.repl')).measurements.map((m) => m.gas);
      for (const not of [150_000, 2, 10, 0, 9, 5, 777, 999_999, 1000, 99_992, 160_000]) {
        expect(gas).not.toContain(not);
      }
    });

    // A name is not followed back to what bound it. Scope cannot be read
    // off the text: line 69 prints a lambda parameter called `g` inside a
    // `let` that binds `g` to (env-gas), and its value is 99991.
    test('one value that is not written as (env-gas) is reported as derived', async () => {
      const p = await run('gas-print.repl');
      expect(p.measurements.filter((m) => m.derived)).toEqual([
        { label: 'LET', gas: 88, ...at(25), derived: true },
        { label: 'typed binding', gas: 92, ...at(29), derived: true },
        { label: 'doubled', gas: 184, ...at(30), derived: true },
        { label: 'per claim, two boards [1 of 2]', gas: 111, ...at(42), derived: true },
        { label: 'per claim, two boards [2 of 2]', gas: 111, ...at(42), derived: true },
        { label: 'remaining', gas: 149_882, ...at(43), derived: true },
        { label: 'via data', gas: 122, ...at(45), derived: true },
        { label: 'lambda', gas: 99_991, ...at(69), derived: true }
      ]);
    });

    // A name beside another value, a constant, two computed values, a plain
    // string: nothing ties a number on these lines to (env-gas). They are handed
    // over as text, and "round 7" / "gasoline 7" not at all.
    test('lines that mention gas without a traceable reading are passed through as text', async () => {
      const p = await run('gas-print.repl');
      expect(p.otherGasLines).toEqual([
        { ...at(33), text: 'shadowed gas 5 of 9' },
        { ...at(48), text: 'gas limit: 150000' },
        { ...at(49), text: 'gas price 0.5' },
        { ...at(50), text: 'gas before 2 after 4' },
        { ...at(51), text: 'batch gas, round 1 of 10' },
        // the template can be laid over this text in more than one way
        { ...at(57), text: 'GAS {"a": 1,"b": 2} [1, 2]: 147' },
        { ...at(61), text: '1 gas 777 x gas 159 x 5' },
        // a literal, and a name next to another value
        { ...at(64), text: 'GAS after emoji: 999999' },
        { ...at(71), text: 'gas 99992 of 150000' },
        // a print form that is not plain ASCII; a text printed over two
        // lines; a list of nothing but literals
        { ...at(74), text: 'GAS claim — 179' },
        { ...at(75), text: 'GAS two\nlines: 182' },
        { ...at(78), text: 'gas limit: [160000]' }
      ]);
      expect(p.otherGasLineCount).toBeUndefined();
      expect(p.measurementsTruncated).toBeUndefined();
      expect(p.measurementCount).toBeUndefined();
      expect(p.warning).toBeUndefined();
    });

    test('the maximum, the sum and overLimit cover derived readings too', async () => {
      const p = await run('gas-print.repl', { gasLimit: 100_000 });
      expect(p.maxGas).toBe(149_882);
      expect(p.overLimit).toBe(true);
      expect(p.measurements.filter((m) => m.overLimit)).toEqual([
        { label: 'remaining', gas: 149_882, ...at(43), derived: true, overLimit: true }
      ]);
    });
  });

  // The fixture also evaluates (fold ...) to 1275 and (+ 40 2) to 42. An
  // integer on a trace line is a reading only if its form is (env-gas).
  test('an integer that is not the value of (env-gas) is not a reading', async () => {
    const p = await run('gas-probe.repl');
    expect(p.measurements.map((m) => m.gas)).not.toContain(1275);
    expect(p.measurements.map((m) => m.gas)).not.toContain(42);
  });

  test('flags readings above gasLimit', async () => {
    const p = await run('gas-probe.repl', { gasLimit: 20 });
    expect(p.overLimit).toBe(true);
    expect(p.measurements.filter((m) => m.overLimit).map((m) => m.gas)).toEqual([32]);
    expect(p.measurements[1]!.overLimit).toBeUndefined();
  });

  test('a reading taken in a loaded file names that file', async () => {
    const p = await run('nested-top.repl');
    expect(p.measurements).toEqual([
      { label: '(+ 1 2)', gas: 1, file: 'nested/inner.repl', line: 7 }
    ]);
    // The outer file failed an expectation: the exit code says so.
    expect(p.exitCode).toBe(1);
  });

  test('warns when the file takes no reading', async () => {
    const p = await run('gas-no-probe.repl');
    expect(p.measurements).toEqual([]);
    expect(p.warning).toMatch(/No gas readings found/);
    expect(p.maxGas).toBeUndefined();
    expect(p.totalGas).toBeUndefined();
  });

  test('warns when every reading is 0 because no gas model is set', async () => {
    const p = await run('gas-unmetered.repl');
    expect(p.measurements).toEqual([
      { label: '(+ 1 2)', gas: 0, file: 'gas-unmetered.repl', line: 4 }
    ]);
    expect(p.warning).toMatch(/env-gasmodel/);
  });

  test('reports the interpreter error when the file does not load', async () => {
    const p = await run('broken.repl');
    expect(p.exitCode).toBe(1);
    expect(p.interpreterError).toContain('too many arguments');
    // `error` is what a refused call returns; a file that fails to load is
    // a result, and must not look like a refusal.
    expect(p).not.toHaveProperty('error');
    expect(p.measurements).toEqual([]);
  });

  test('a trace that names a file outside the workspace is ignored, not read', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: '../../../../etc/hostname:0:0-0:9:Trace: 7\nLoad successful\n',
      stderr: '',
      exitCode: 0
    });
    const p = (await tool({ file: 'gas-no-probe.repl' })).content[0]!;
    expect(p.measurements).toEqual([]);
  });

  test('rejects non-.repl extensions', async () => {
    await expect(tool({ file: 'module-clean.pact' })).rejects.toMatchObject({
      code: 'INVALID_FILE_TYPE'
    });
  });

  test('rejects missing files', async () => {
    await expect(tool({ file: 'nope.repl' })).rejects.toMatchObject({
      code: 'FILE_NOT_FOUND'
    });
  });

  test('rejects gasLimit above 150_000', async () => {
    await expect(
      tool({ file: 'gas-probe.repl', gasLimit: 999_999 })
    ).rejects.toBeDefined();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('wraps non-McpToolError spawn failures as EXECUTION_ERROR', async () => {
    mockSpawn.mockRejectedValueOnce(new Error('pact binary missing'));
    await expect(tool({ file: 'gas-probe.repl' })).rejects.toMatchObject({
      code: 'EXECUTION_ERROR'
    });
  });

  test('says so when pact printed more than the server keeps', async () => {
    mockSpawn.mockResolvedValueOnce({
      ...recorded('gas-probe.repl'),
      outputLimitHit: true
    });
    const p = (await tool({ file: 'gas-probe.repl' })).content[0]!;
    expect(p.truncated).toBe(true);
  });

  // What pact prints is fed in by hand here, at positions taken from the
  // recording, to reach cases a real run cannot produce cheaply.
  describe('printed lines pact did not produce', () => {
    const stdout = recorded('gas-print.repl').stdout;
    /** The `file:L:C-L:C:Print: ` prefix of the recorded line that starts so. */
    const positionOf = (startsWith: string): string => {
      const line = stdout
        .split('\n')
        .find((l) => l.includes(`:Print: "${startsWith}`));
      if (!line) throw new Error(`no recorded print starts with ${startsWith}`);
      return line.slice(0, line.indexOf(':Print: ') + ':Print: '.length);
    };
    const claim = positionOf('GAS claim: 32');
    const list = positionOf('GAS per claim');
    const plain = positionOf('batch gas');
    const feed = async (lines: string[]) => {
      mockSpawn.mockResolvedValueOnce({
        stdout: lines.join('\n') + '\nLoad successful\n',
        stderr: '',
        exitCode: 0
      } as never);
      return (await tool({ file: 'gas-print.repl' })).content[0]!;
    };

    test('text that is not the template at that position filled in is not a reading', async () => {
      const p = await feed([
        `${claim}"GAS claim: 12 extra"`,
        `${claim}"gas: 5"`,
        `${claim}"GAS claim: -5"`,
        `${claim}"GAS claim: 1.5"`,
        `${claim}"GAS claim: 99999999999999999999"`,
        `${claim}"GAS claim: 1,234"`,
        `${claim}"unrelated 7"`
      ]);
      expect(p.measurements).toEqual([]);
      // six mention gas; "unrelated 7" does not
      expect(p.otherGasLines).toHaveLength(6);
    });

    test('a position that is not a print form yields nothing', async () => {
      const p = await feed([
        'gas-print.repl:2:0-2:22:Print: "GAS claim: 5"',
        'gas-print.repl:9999:0-9999:5:Print: "GAS claim: 5"',
        'gas-print.repl:7:3-7:9:Print: "GAS claim: 5"',
        '../../../../etc/hostname:0:0-0:9:Print: "GAS claim: 5"'
      ]);
      expect(p.measurements).toEqual([]);
      expect(p.otherGasLines).toHaveLength(4);
    });

    // A file can print as many readings as it likes. The lists are capped;
    // the maximum, the sum and overLimit still cover every reading. Before,
    // the maximum was taken with a spread and 330,000 readings threw.
    test('a flood of readings is capped, not a crash', async () => {
      const sixty = `${list}"GAS per claim, two boards: [${Array(60).fill(1).join(', ')}]"`;
      const p = await feed([
        ...Array<string>(3_999).fill(sixty),
        `${claim}"GAS claim: 160000"`
      ]);
      expect(p.measurements).toHaveLength(500);
      expect(p.measurementsTruncated).toBe(true);
      expect(p.measurementCount).toBe(239_941);
      // the one reading over the limit is far past the 500 listed
      expect(p.maxGas).toBe(160_000);
      expect(p.overLimit).toBe(true);
      expect(p.totalGas).toBe(239_940 + 160_000);
    });

    test('a file pact names by its absolute path is read, and named relative to the workspace', async () => {
      const p = await feed([`${fixturesDir}/${claim}"GAS claim: 77"`]);
      expect(p.measurements).toEqual([
        { label: 'claim', gas: 77, file: 'gas-print.repl', line: 8 }
      ]);
    });

    // Each distinct position costs one look at the source. A file that
    // prints lines shaped like pact's own can name as many positions as it
    // likes, over a line as long as it likes: the work per position is
    // bounded, and so is the number of positions looked up.
    test('many positions over a very long source line cost little', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gas-positions-'));
      try {
        fs.writeFileSync(
          path.join(dir, 'wide.repl'),
          `(print (format "GAS claim: {}" [(env-gas)]))${' '.repeat(1_000_000)}\n`
        );
        const wideTool = createGasEstimateTool({ workspaceRoot: dir, pactBin: 'pact' });
        const lines = Array.from(
          { length: 20_000 },
          (_, k) => `wide.repl:0:${k}-0:1000000:Print: "GAS claim: 5"`
        );
        mockSpawn.mockResolvedValueOnce({
          stdout: lines.join('\n') + '\nLoad successful\n',
          stderr: '',
          exitCode: 0
        } as never);
        const started = Date.now();
        const p = (await wideTool({ file: 'wide.repl' })).content[0]!;
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(p.measurements).toEqual([]);
        expect(p.otherGasLineCount).toBe(20_000);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    // Printed text reaches the parser line by line. A value that prints a
    // line break splits the text, and the parser leaves out a line that
    // reads as pact's own closing line — so the pieces could be laid over
    // the template in a way the whole text could not.
    test('text that arrived over several lines is not read', async () => {
      const p = await feed([`${claim}"GAS claim: `, 'Load successful', '7"']);
      expect(p.measurements).toEqual([]);
      expect(p.otherGasLines).toHaveLength(1);
      const q = await feed([`${claim}"GAS claim: 7`]);
      expect(q.measurements).toEqual([]);
    });

    test('one file under many spellings is read once, and named one way', async () => {
      const read = vi.spyOn(fs, 'readFileSync');
      try {
        const spellings = Array.from(
          { length: 60 },
          (_, i) => `${'./'.repeat(i)}${claim}"GAS claim: ${i}"`
        );
        const p = await feed(spellings);
        expect(p.measurements).toHaveLength(60);
        expect(new Set(p.measurements.map((m) => m.file))).toEqual(
          new Set(['gas-print.repl'])
        );
        const reads = read.mock.calls.filter((c) =>
          String(c[0]).endsWith('gas-print.repl')
        );
        expect(reads).toHaveLength(1);
      } finally {
        read.mockRestore();
      }
    });

    // The label of a top-level reading is the code line before it. Looking
    // for that line once per position, over a block of long blank lines,
    // cost positions × block; it is looked for once per line.
    test('many readings on one line after a block of long blank lines cost little', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gas-labels-'));
      try {
        const n = 4_000;
        fs.writeFileSync(
          path.join(dir, 'row.repl'),
          `(+ 1 2)\n${(' '.repeat(2_000) + '\n').repeat(199)}${'(env-gas)'.repeat(n)}\n`
        );
        const rowTool = createGasEstimateTool({ workspaceRoot: dir, pactBin: 'pact' });
        const lines = Array.from(
          { length: n },
          (_, k) => `row.repl:200:${k * 9}-200:${k * 9 + 9}:Trace: ${k}`
        );
        mockSpawn.mockResolvedValueOnce({
          stdout: lines.join('\n') + '\nLoad successful\n',
          stderr: '',
          exitCode: 0
        } as never);
        const started = Date.now();
        const p = (await rowTool({ file: 'row.repl' })).content[0]!;
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(p.measurementCount).toBe(n);
        expect(p.measurements[0]).toMatchObject({ label: '(+ 1 2)', gas: 0 });
        expect(p.maxGas).toBe(n - 1);
        expect(p.positionLimitHit).toBeUndefined();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    // Past 5,000 distinct positions nothing more is looked up. A reading
    // lost that way must not look like a clean result: before, a file whose
    // only reading over the limit came last reported overLimit false.
    test('readings past the position limit are reported as missing, not as absent', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gas-limit-'));
      try {
        const n = 5_001;
        fs.writeFileSync(path.join(dir, 'many.repl'), '(env-gas)\n'.repeat(n));
        const manyTool = createGasEstimateTool({ workspaceRoot: dir, pactBin: 'pact' });
        const lines = Array.from(
          { length: n },
          (_, k) => `many.repl:${k}:0-${k}:9:Trace: ${k === n - 1 ? 160_000 : 0}`
        );
        mockSpawn.mockResolvedValueOnce({
          stdout: lines.join('\n') + '\nLoad successful\n',
          stderr: '',
          exitCode: 0
        } as never);
        const p = (await manyTool({ file: 'many.repl' })).content[0]!;
        expect(p.positionLimitHit).toBe(true);
        expect(p.warning).toMatch(/^Incomplete: /);
        expect(p.measurementCount).toBe(5_000);
        // the reading that was not looked up is not in the numbers...
        expect(p.maxGas).toBe(0);
        expect(p.overLimit).toBe(false);
        // ...and the result says they are incomplete
        expect(p.warning).toMatch(/do not cover them/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    // A loaded file the tool will not open — outside the workspace, or too
    // large. Its readings cannot be looked up; before, they vanished and
    // the result could say "every reading is 0".
    test('output from a file that cannot be read makes the result incomplete, and says so', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gas-unread-'));
      try {
        fs.mkdirSync(path.join(dir, 'ws'));
        fs.writeFileSync(path.join(dir, 'shared.repl'), '(env-gas)\n');
        fs.writeFileSync(path.join(dir, 'ws', 'main.repl'), '(env-gas)\n');
        fs.writeFileSync(path.join(dir, 'ws', 'huge.repl'), '(env-gas)\n');
        fs.truncateSync(path.join(dir, 'ws', 'huge.repl'), 9 * 1024 * 1024);
        const wsTool = createGasEstimateTool({
          workspaceRoot: path.join(dir, 'ws'),
          pactBin: 'pact'
        });
        mockSpawn.mockResolvedValueOnce({
          stdout: [
            '../shared.repl:0:0-0:9:Trace: 160000',
            'huge.repl:0:0-0:9:Trace: 157',
            'huge.repl:0:0-0:9:Print: "GAS claim: 5"',
            'main.repl:0:0-0:9:Trace: 0',
            'Load successful',
            ''
          ].join('\n'),
          stderr: '',
          exitCode: 0
        } as never);
        const p = (await wsTool({ file: 'main.repl' })).content[0]!;
        expect(p.measurements).toEqual([{ gas: 0, file: 'main.repl', line: 1 }]);
        expect(p.unreadSources).toEqual(['../shared.repl', 'huge.repl']);
        expect(p.warning).toMatch(/^Incomplete: 2 source file\(s\) could not be read/);
        expect(p.warning).toContain('../shared.repl, huge.repl');
        expect(p.warning).not.toMatch(/Every reading is 0/);
        expect(p.positionLimitHit).toBeUndefined();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    test('a complete result names no unread source', async () => {
      const p = await feed([`${claim}"GAS claim: 7"`]);
      expect(p.unreadSources).toBeUndefined();
      expect(p.warning).toBeUndefined();
    });

    test('lines passed through as text are capped at 20, with the count', async () => {
      const p = await feed(Array<string>(50).fill(`${plain}"batch gas, round 1 of 10"`));
      expect(p.otherGasLines).toHaveLength(20);
      expect(p.otherGasLineCount).toBe(50);
      expect(p.measurements).toEqual([]);
      expect(p.warning).toMatch(/otherGasLines/);
    });

    // What a file prints is its own to choose, and this runs after pact has
    // exited, where no timeout applies: every step has to be linear.
    test('long and repetitive lines cost little', async () => {
      const started = Date.now();
      const wide = [
        `"GAS claim: ${'9'.repeat(200_000)}"`,
        `"gas${' '.repeat(200_000)}5"`,
        `"GAS claim:${' '.repeat(480)}5"`,
        `"GAS claim: ${':'.repeat(480)}"`,
        `"GAS claim: ${'(('.repeat(240)}"`
      ];
      const p = await feed([
        ...wide.map((t) => claim + t),
        ...Array<string>(20_000).fill(`${claim}"a${' '.repeat(238)}b"`),
        ...Array<string>(20_000).fill(`${claim}"GAS claim:${' '.repeat(200)}7"`)
      ]);
      expect(p.measurements).toEqual([]);
      expect(p.otherGasLines!.every((l) => l.text.length <= 500)).toBe(true);
      expect(Date.now() - started).toBeLessThan(5_000);
    });
  });
});
