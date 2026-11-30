/**
 * @fileoverview Unit tests for pact_gas_estimate. The spawn is mocked and
 *               fed output recorded from the real pact binary; the tool
 *               reads the real fixture sources to tell a gas reading from
 *               any other integer.
 */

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

  // The wording real suites use. Before, only two fixed shapes were read
  // and a suite printing "GAS claim: 412" reported no readings at all.
  test('reads a printed line that names gas and ends in the number', async () => {
    const p = await run('gas-print.repl');
    expect(p.measurements).toEqual([
      { label: 'claim', gas: 32, file: 'gas-print.repl', line: 8 },
      {
        label: 'transfer, 24 recipients (the cap)',
        gas: 35,
        file: 'gas-print.repl',
        line: 9
      },
      { label: 'buy', gas: 40, file: 'gas-print.repl', line: 10 },
      {
        label: 'S6 transfer to a long account',
        gas: 43,
        file: 'gas-print.repl',
        line: 11
      },
      {
        label: 'S3 transfer alice => true',
        gas: 48,
        file: 'gas-print.repl',
        line: 12
      },
      { gas: 53, file: 'gas-print.repl', line: 13 },
      // the reading, then the budget it is held to: the budget is not one
      {
        label: 'WORST-CASE DRAW (10 winners)',
        gas: 55,
        file: 'gas-print.repl',
        line: 14
      },
      // a list of readings is one reading each
      {
        label: 'per claim, two boards [1 of 2]',
        gas: 63,
        file: 'gas-print.repl',
        line: 15
      },
      {
        label: 'per claim, two boards [2 of 2]',
        gas: 63,
        file: 'gas-print.repl',
        line: 15
      }
    ]);
    expect(p.warning).toBeUndefined();
  });

  // The same fixture prints "gas price 0.5", "round 7", "gasoline 7" and
  // "gas limit raised": a decimal, no mention of gas, another word, no number.
  test('a printed line is not a reading without both the word and a whole number', async () => {
    const budgets = (await run('gas-print.repl')).measurements.map((m) => m.gas);
    expect(budgets).not.toContain(150_000);
    const p = await run('gas-print.repl');
    expect(p.measurements).toHaveLength(9);
    expect(p.measurements.map((m) => m.gas)).not.toContain(7);
    expect(p.measurements.map((m) => m.gas)).not.toContain(5);
  });

  test('a long printed line is skipped, and quickly', async () => {
    const long = 'gas '.repeat(40_000) + ': 9';
    mockSpawn.mockResolvedValueOnce({
      stdout: `gas-print.repl:7:0-7:44:Print: "${long}"\nLoad successful\n`,
      stderr: '',
      exitCode: 0,
      timedOut: false,
      outputLimitHit: false
    } as never);
    const started = Date.now();
    const p = (await tool({ file: 'gas-print.repl' })).content[0]!;
    expect(p.measurements).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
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

  describe('printed readings', () => {
    const printed = async (text: string) => {
      mockSpawn.mockResolvedValueOnce({
        stdout: `gas-no-probe.repl:0:0-0:9:Print: ${text}\nLoad successful\n`,
        stderr: '',
        exitCode: 0
      });
      return (await tool({ file: 'gas-no-probe.repl' })).content[0]!.measurements;
    };

    test.each([
      ['"transfer: Gas: 500"', { label: 'transfer', gas: 500 }],
      ['"transfer : gas: 7"', { label: 'transfer', gas: 7 }],
      ['"Gas: 700"', { gas: 700 }],
      ['"gas-probe: claim = 900"', { label: 'claim', gas: 900 }],
      ['"gas-probe claim two=12"', { label: 'claim two', gas: 12 }],
      ['"GAS claim: 412"', { label: 'claim', gas: 412 }],
      ['"claim gas 412"', { label: 'claim', gas: 412 }],
      ['"gas: buy = 412"', { label: 'buy', gas: 412 }],
      ['"gas station refill gas: 9"', { label: 'gas station refill', gas: 9 }],
      ['"gas => 412"', { gas: 412 }],
      // the budget a reading is held to is not the reading
      ['"GAS claim: 32 / 150000"', { label: 'claim', gas: 32 }],
      ['"GAS claim: 32 out of 150000"', { label: 'claim', gas: 32 }],
      // taking the word out must not leave broken brackets behind
      ['"transfer (gas): 412"', { label: 'transfer', gas: 412 }],
      ['"claim (gas used): 412"', { label: 'claim (used)', gas: 412 }],
      ['"transfer [gas]: 412"', { label: 'transfer', gas: 412 }],
      ['"DRAW GAS (10 winners): 4175 of 150000"', { label: 'DRAW (10 winners)', gas: 4175 }],
      // A reading with nothing to call it is still a reading.
      ['"gas-probe: = 5"', { gas: 5 }],
      ['": Gas: 5"', { gas: 5 }]
    ])('%s', async (text, expected) => {
      expect(await printed(text)).toEqual([
        { ...expected, file: 'gas-no-probe.repl', line: 1 }
      ]);
    });

    test.each([
      '"Gas: abc"',
      '"total 42"',
      '"total 42 of 150000"',
      // A number that merely comes last: a limit, a counter, a comparison.
      '"no gas here 12"',
      '"gas: 32, limit 150000"',
      '"gas claim 412 budget 150000"',
      '"gas 412 < 150000"',
      '"batch gas, round 1 of 10"',
      // The word names a setting, not a reading.
      '"gas limit: 150000"',
      '"gas price 1"',
      '"GAS budget = 150000"',
      '"gas model: 2"',
      '"gas. 412"',
      '"gas ;comment 5"',
      '"gas412"',
      '"readings: [1, 2]"',
      '"gas: [1, x]"',
      '"gas: [1.5, 2]"',
      '"gas: []"',
      '"gas ] 5]"',
      '"gas price 0.5"',
      '"gas used v2"',
      '"gasoline 7"',
      '"biogas 7"',
      '"gas -5"',
      '"gas 99999999999999999999"'
    ])('%s is not a reading', async (text) => {
      expect(await printed(text)).toEqual([]);
    });

    // What a file prints is its own to choose. A pattern with two lazy gaps
    // took seconds on one such line, after the child had exited, where no
    // timeout applies.
    // 240 characters of printed text, not counting the quotes pact adds.
    test('reads a line of exactly 240 characters and skips one of 241', async () => {
      const tail = ' gas: 7';
      const at = (n: number) => `"${'x'.repeat(n - tail.length)}${tail}"`;
      expect(await printed(at(240))).toHaveLength(1);
      expect(await printed(at(241))).toEqual([]);
    });

    // A file can print as many readings as it likes. The list is capped;
    // the maximum, the sum and overLimit still cover all of them. Before,
    // the maximum was taken with a spread and 330,000 readings threw.
    test('a flood of readings is capped, not a crash', async () => {
      const at = 'gas-no-probe.repl:0:0-0:9:Print: ';
      const sixty = `${at}"gas: [${Array(60).fill(1).join(', ')}]"`;
      const lines = [...Array(3_999).fill(sixty), `${at}"gas: 160000"`];
      mockSpawn.mockResolvedValueOnce({
        stdout: lines.join('\n') + '\nLoad successful\n',
        stderr: '',
        exitCode: 0
      } as never);
      const p = (await tool({ file: 'gas-no-probe.repl' })).content[0]!;
      expect(p.measurements).toHaveLength(500);
      expect(p.measurementsTruncated).toBe(true);
      expect(p.measurementCount).toBe(239_941);
      // the one reading over the limit is far past the 500 listed
      expect(p.maxGas).toBe(160_000);
      expect(p.overLimit).toBe(true);
      expect(p.totalGas).toBe(239_940 + 160_000);
    });

    test('a result that lists every reading does not say it was cut', async () => {
      const p = await run('gas-print.repl');
      expect(p.measurementsTruncated).toBeUndefined();
      expect(p.measurementCount).toBeUndefined();
    });

    test('a printed list is one reading per element', async () => {
      expect(await printed('"GAS per claim: [812, 1904, 7]"')).toEqual([
        { label: 'per claim [1 of 3]', gas: 812, file: 'gas-no-probe.repl', line: 1 },
        { label: 'per claim [2 of 3]', gas: 1904, file: 'gas-no-probe.repl', line: 1 },
        { label: 'per claim [3 of 3]', gas: 7, file: 'gas-no-probe.repl', line: 1 }
      ]);
    });

    test('a very long printed line is skipped, quickly', async () => {
      const started = Date.now();
      expect(await printed(`"gas-probe:${' '.repeat(200_000)}b"`)).toEqual([]);
      expect(await printed(`"a${' '.repeat(200_000)}b: Gas: 5"`)).toEqual([]);
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });
});
