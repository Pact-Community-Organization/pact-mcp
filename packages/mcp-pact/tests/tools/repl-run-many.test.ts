/**
 * @fileoverview Unit tests for pact_repl_run_many tool. The spawn is mocked
 *               and fed output recorded from the real pact binary.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { createReplRunManyTool } from '../../src/tools/repl-run-many.js';
import { fixturesDir, recorded } from '../fixtures/recorded.js';

vi.mock('@pact-community/mcp-shared', async () => {
  const actual = await vi.importActual<
    typeof import('@pact-community/mcp-shared')
  >('@pact-community/mcp-shared');
  return { ...actual, spawnWithOutput: vi.fn() };
});

import { spawnWithOutput } from '@pact-community/mcp-shared';
const mockSpawn = vi.mocked(spawnWithOutput);

const make = (overrides: Partial<Parameters<typeof createReplRunManyTool>[0]> = {}) =>
  createReplRunManyTool({
    workspaceRoot: fixturesDir,
    pactBin: 'pact',
    ...overrides
  });

/** Answer each spawn with the recording of the file it was asked to run. */
function replayRecordings(): void {
  mockSpawn.mockImplementation(async (_cmd, argv) =>
    recorded((argv as string[])[1]!)
  );
}

describe('pact_repl_run_many', () => {
  beforeEach(() => vi.clearAllMocks());

  test('runs all files in order and totals files and expectations', async () => {
    replayRecordings();
    const p = (await make()({ files: ['batch-1.repl', 'batch-2.repl'] }))
      .content[0]!;
    expect(p.results.map((r) => r.file)).toEqual(['batch-1.repl', 'batch-2.repl']);
    expect(p.results.every((r) => r.ok)).toBe(true);
    expect(p.summary).toMatchObject({
      total: 2,
      passed: 2,
      failed: 0,
      notRun: 0,
      expectations: { total: 3, passed: 3, failed: 0 }
    });
    expect(p.aborted).toBeUndefined();
    expect(mockSpawn.mock.calls.map((c) => c[1])).toEqual([
      ['--trace', 'batch-1.repl'],
      ['--trace', 'batch-2.repl']
    ]);
  });

  test('a failing file in the middle does not stop the batch', async () => {
    replayRecordings();
    const p = (
      await make()({
        files: ['batch-1.repl', 'batch-fail.repl', 'batch-2.repl']
      })
    ).content[0]!;
    expect(p.results.map((r) => r.ok)).toEqual([true, false, true]);
    expect(p.results[1]!.failures).toEqual([
      {
        file: 'batch-fail.repl',
        line: 2,
        message: 'batch-fail expected: 1, received: 2'
      }
    ]);
    expect(p.summary).toMatchObject({ total: 3, passed: 2, failed: 1, notRun: 0 });
  });

  test('an interpreter error is reported per file', async () => {
    replayRecordings();
    const p = (await make()({ files: ['broken.repl'] })).content[0]!;
    expect(p.results[0]!.ok).toBe(false);
    expect(p.results[0]!.interpreterError).toContain('too many arguments');
    expect(p.results[0]).not.toHaveProperty('error');
  });

  test('failFast stops at the first failure and counts the rest as not run', async () => {
    replayRecordings();
    const p = (
      await make()({
        files: ['batch-1.repl', 'batch-fail.repl', 'batch-2.repl'],
        failFast: true
      })
    ).content[0]!;
    expect(p.results).toHaveLength(2);
    expect(p.aborted).toBe(true);
    expect(p.summary).toMatchObject({ total: 3, passed: 1, failed: 1, notRun: 1 });
    expect(mockSpawn).toHaveBeenCalledTimes(2);
  });

  test('output is left out by default and included with verbose', async () => {
    replayRecordings();
    const quiet = (await make()({ files: ['batch-1.repl'] })).content[0]!;
    expect('output' in quiet.results[0]!).toBe(false);
    const loud = (await make()({ files: ['batch-1.repl'], verbose: true }))
      .content[0]!;
    expect(loud.results[0]!.output).toContain('Expect: success batch1-a');
  });

  test('rejects path traversal before spawning anything', async () => {
    await expect(
      make()({ files: ['batch-1.repl', '../../../etc/passwd.repl'] })
    ).rejects.toMatchObject({ code: expect.stringMatching(/^FILE_/) });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('rejects non-.repl extensions before spawning', async () => {
    await expect(
      make()({ files: ['batch-1.repl', 'module-clean.pact'] })
    ).rejects.toMatchObject({ code: 'INVALID_FILE_TYPE' });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('rejects missing files before spawning any', async () => {
    await expect(
      make()({ files: ['batch-1.repl', 'does-not-exist.repl'] })
    ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('rejects empty array via zod', async () => {
    await expect(make()({ files: [] })).rejects.toBeDefined();
  });

  test('rejects >50 files via zod', async () => {
    const files = Array.from({ length: 51 }, () => 'batch-1.repl');
    await expect(make()({ files })).rejects.toBeDefined();
  });

  test('total budget exceeded sets timedOut and counts the rest as not run', async () => {
    const run = make({ totalBudgetMs: 30 });
    mockSpawn.mockImplementation(async (_cmd, argv) => {
      await new Promise((r) => setTimeout(r, 40));
      return recorded((argv as string[])[1]!);
    });
    const p = (
      await run({ files: ['batch-1.repl', 'batch-2.repl', 'batch-1.repl'] })
    ).content[0]!;
    expect(p.timedOut).toBe(true);
    expect(p.results.length).toBeLessThan(3);
    expect(p.summary.notRun).toBe(3 - p.results.length);
  });

  test('each file gets the per-file timeout, never more than the budget left', async () => {
    replayRecordings();
    await make({ totalBudgetMs: 5_000 })({
      files: ['batch-1.repl'],
      timeoutMs: 120_000
    });
    expect(mockSpawn.mock.calls[0]![2]!.timeout).toBeLessThanOrEqual(5_000);
    vi.clearAllMocks();
    replayRecordings();
    await make()({ files: ['batch-1.repl'], timeoutMs: 7_000 });
    expect(mockSpawn.mock.calls[0]![2]!.timeout).toBe(7_000);
  });

  test('a file that cannot be run is recorded as a failure and the batch goes on', async () => {
    mockSpawn
      .mockRejectedValueOnce(new Error('spawn pact ENOENT'))
      .mockImplementation(async (_cmd, argv) => recorded((argv as string[])[1]!));
    const p = (await make()({ files: ['batch-1.repl', 'batch-2.repl'] }))
      .content[0]!;
    expect(p.results[0]).toMatchObject({
      ok: false,
      exitCode: null,
      runError: expect.stringContaining('ENOENT')
    });
    expect(p.results[0]).not.toHaveProperty('error');
    expect(p.results[0]).not.toHaveProperty('interpreterError');
    expect(p.results[1]!.ok).toBe(true);
    expect(p.summary).toMatchObject({ passed: 1, failed: 1 });
  });
});
