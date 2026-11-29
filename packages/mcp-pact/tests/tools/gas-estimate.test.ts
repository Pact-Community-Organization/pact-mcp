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
    expect(p.error).toContain('too many arguments');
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
      ['"gas-probe claim two=12"', { label: 'claim two', gas: 12 }]
    ])('%s', async (text, expected) => {
      expect(await printed(text)).toEqual([
        { ...expected, file: 'gas-no-probe.repl', line: 1 }
      ]);
    });

    test.each([
      '"Gas: abc"',
      '"no gas here 12"',
      '"gas-probe: = 5"',
      '": Gas: 5"',
      '"total 42"'
    ])('%s is not a reading', async (text) => {
      expect(await printed(text)).toEqual([]);
    });

    // What a file prints is its own to choose. A pattern with two lazy gaps
    // took seconds on one such line, after the child had exited, where no
    // timeout applies.
    test('a very long printed line is skipped, quickly', async () => {
      const started = Date.now();
      expect(await printed(`"gas-probe:${' '.repeat(200_000)}b"`)).toEqual([]);
      expect(await printed(`"a${' '.repeat(200_000)}b: Gas: 5"`)).toEqual([]);
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });
});
