/**
 * @fileoverview Unit tests for pact_repl_run tool. The spawn is mocked and
 *               fed output recorded from the real pact binary.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { createReplRunTool } from '../../src/tools/repl-run.js';
import { fixturesDir, recorded } from '../fixtures/recorded.js';

vi.mock('@pact-community/mcp-shared', async () => {
  const actual = await vi.importActual<
    typeof import('@pact-community/mcp-shared')
  >('@pact-community/mcp-shared');
  return {
    ...actual,
    spawnWithOutput: vi.fn()
  };
});

import { spawnWithOutput, McpSpawnError } from '@pact-community/mcp-shared';
const mockSpawn = vi.mocked(spawnWithOutput);

const config = { workspaceRoot: fixturesDir, pactBin: 'pact' };
const replRun = createReplRunTool(config);

async function run(file: string, extra: Record<string, unknown> = {}) {
  mockSpawn.mockResolvedValueOnce(recorded(file));
  return (await replRun({ file, ...extra })).content[0]!;
}

describe('pact_repl_run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('a passing file: success, with the number of expectations that ran', async () => {
    const payload = await run('simple.repl');
    expect(payload).toMatchObject({
      file: 'simple.repl',
      success: true,
      loadStatus: 'success',
      exitCode: 0,
      expectations: { total: 3, passed: 3, failed: 0 },
      failures: [],
      truncated: false
    });
    expect(payload.interpreterError).toBeUndefined();
    expect(payload.warnings).toBeUndefined();
  });

  test('runs pact with --trace on the workspace-relative path, from the workspace root', async () => {
    mockSpawn.mockResolvedValueOnce(recorded('simple.repl'));
    await replRun({ file: 'nested/inner.repl' });
    const [cmd, argv, opts] = mockSpawn.mock.calls[0]!;
    expect(cmd).toBe('pact');
    expect(argv).toEqual(['--trace', 'nested/inner.repl']);
    expect(opts!.cwd).toBe(fixturesDir);
  });

  test('failed expectations: not a success, each failure with file and line', async () => {
    const payload = await run('failing.repl');
    expect(payload.success).toBe(false);
    expect(payload.loadStatus).toBe('failed');
    expect(payload.exitCode).toBe(1);
    expect(payload.expectations).toEqual({ total: 3, passed: 1, failed: 2 });
    expect(payload.failures).toEqual([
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

  test('an interpreter error: not a success, the error text, what ran before it', async () => {
    const payload = await run('broken.repl');
    expect(payload.success).toBe(false);
    expect(payload.loadStatus).toBe('failed');
    expect(payload.expectations).toEqual({ total: 1, passed: 1, failed: 0 });
    expect(payload.interpreterError).toContain(
      'broken.repl:3:0: Attempted to apply a closure to too many arguments'
    );
    expect(payload.interpreterError).not.toContain('Load failed');
    // `error` is the refusal object; a file that fails to load is a result.
    expect(payload).not.toHaveProperty('error');
  });

  test('a failure in the outer file is reported when the file loads another', async () => {
    const payload = await run('nested-top.repl');
    expect(payload.success).toBe(false);
    expect(payload.expectations).toEqual({ total: 2, passed: 1, failed: 1 });
    expect(payload.failures[0]).toMatchObject({ file: 'nested-top.repl', line: 3 });
  });

  // A file that asserts nothing passes whatever the code under test does.
  test('a file that ran no expectations succeeds WITH a warning', async () => {
    const payload = await run('no-expectations.repl');
    expect(payload.success).toBe(true);
    expect(payload.expectations).toEqual({ total: 0, passed: 0, failed: 0 });
    expect(payload.warnings?.[0]).toContain('verified nothing');
  });

  test('exit 0 with a recorded FAILURE line is still not a success', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout:
        'a.repl:0:0-0:9:FAILURE: masked expected: 1, received: 2\nLoad successful\n',
      stderr: '',
      exitCode: 0
    });
    const payload = (await replRun({ file: 'simple.repl' })).content[0]!;
    expect(payload.success).toBe(false);
    expect(payload.failures).toHaveLength(1);
  });

  test('a non-zero exit is never a success, whatever was printed', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: recorded('simple.repl').stdout,
      stderr: '',
      exitCode: 3
    });
    const payload = (await replRun({ file: 'simple.repl' })).content[0]!;
    expect(payload.success).toBe(false);
  });

  test('output with neither "Load successful" nor "Load failed" is loadStatus error', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: '',
      stderr: 'pact: unrecognised option',
      exitCode: 1
    });
    const payload = (await replRun({ file: 'simple.repl' })).content[0]!;
    expect(payload.loadStatus).toBe('error');
    expect(payload.success).toBe(false);
    expect(payload.expectations).toBeNull();
    expect(payload.interpreterError).toBe('pact: unrecognised option');
  });

  test('small output is returned whole', async () => {
    const payload = await run('simple.repl');
    expect(payload.output).toBe(recorded('simple.repl').stdout.trimEnd());
    expect(payload.outputTrimmed).toBeUndefined();
  });

  test('large output is reduced to what the file printed; counts are unaffected', async () => {
    const noise = Array.from(
      { length: 400 },
      (_, i) => `big.repl:${i}:0-${i}:30:Trace: "Expect: success case ${i}"`
    ).join('\n');
    mockSpawn.mockResolvedValueOnce({
      stdout: `${noise}\nbig.repl:400:0-400:9:Print: "summary line"\nLoad successful\n`,
      stderr: '',
      exitCode: 0
    });
    const payload = (await replRun({ file: 'simple.repl' })).content[0]!;
    expect(payload.expectations).toEqual({ total: 400, passed: 400, failed: 0 });
    expect(payload.output).toBe('"summary line"');
    expect(payload.outputTrimmed).toBe(true);
    expect(payload.truncated).toBe(false);
  });

  test('verbose returns the full trace even when large', async () => {
    const noise = Array.from(
      { length: 400 },
      (_, i) => `big.repl:${i}:0-${i}:30:Trace: "Expect: success case ${i}"`
    ).join('\n');
    mockSpawn.mockResolvedValueOnce({
      stdout: `${noise}\nLoad successful\n`,
      stderr: '',
      exitCode: 0
    });
    const payload = (await replRun({ file: 'simple.repl', verbose: true }))
      .content[0]!;
    expect(payload.output).toContain('case 399');
    expect(payload.outputTrimmed).toBeUndefined();
  });

  test('truncates verbose output above the 200KB cap', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: 'Load successful\n' + 'x'.repeat(300 * 1024),
      stderr: '',
      exitCode: 0
    });
    const payload = (await replRun({ file: 'simple.repl', verbose: true }))
      .content[0]!;
    expect(payload.truncated).toBe(true);
    expect(payload.output).toContain('truncated at 200KB');
    expect(payload.output.length).toBeLessThanOrEqual(200 * 1024 + 40);
  });

  test('a run stopped for printing too much is not a success and says so', async () => {
    mockSpawn.mockResolvedValueOnce({
      ...recorded('simple.repl'),
      outputLimitHit: true
    });
    const payload = (await replRun({ file: 'simple.repl' })).content[0]!;
    expect(payload.success).toBe(false);
    expect(payload.truncated).toBe(true);
    expect(payload.warnings?.join(' ')).toContain('more output than the server keeps');
  });

  test('passes the timeout through, defaulting under a 60 s client limit', async () => {
    await run('simple.repl');
    expect(mockSpawn.mock.calls[0]![2]!.timeout).toBe(50_000);
    await run('simple.repl', { timeoutMs: 240_000 });
    expect(mockSpawn.mock.calls[1]![2]!.timeout).toBe(240_000);
  });

  test('a timeout is reported as REPL_TIMEOUT, retryable, naming the fix', async () => {
    mockSpawn.mockRejectedValueOnce(
      new McpSpawnError('Process timeout after 50000ms', true, 'SPAWN_TIMEOUT')
    );
    await expect(replRun({ file: 'simple.repl' })).rejects.toMatchObject({
      code: 'REPL_TIMEOUT',
      retryable: true,
      message: expect.stringContaining('timeoutMs')
    });
  });

  test('rejects a timeout outside 1 s .. 10 min', async () => {
    await expect(replRun({ file: 'simple.repl', timeoutMs: 999 })).rejects.toBeDefined();
    await expect(
      replRun({ file: 'simple.repl', timeoutMs: 600_001 })
    ).rejects.toBeDefined();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('rejects path traversal', async () => {
    await expect(
      replRun({ file: '../../../etc/passwd.repl' })
    ).rejects.toMatchObject({ code: expect.stringMatching(/^FILE_/) });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('rejects non-.repl files', async () => {
    await expect(replRun({ file: 'module-clean.pact' })).rejects.toMatchObject({
      code: 'INVALID_FILE_TYPE'
    });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('rejects a missing file', async () => {
    await expect(replRun({ file: 'missing.repl' })).rejects.toMatchObject({
      code: 'FILE_NOT_FOUND'
    });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('wraps an unexpected spawn exception as EXECUTION_ERROR', async () => {
    mockSpawn.mockRejectedValueOnce(new Error('ENOENT pact'));
    await expect(replRun({ file: 'simple.repl' })).rejects.toMatchObject({
      code: 'EXECUTION_ERROR'
    });
  });

  test('passes a tool error from the spawn layer through unchanged', async () => {
    mockSpawn.mockRejectedValueOnce(new McpSpawnError('Process error: boom'));
    await expect(replRun({ file: 'simple.repl' })).rejects.toMatchObject({
      code: 'SPAWN_ERROR'
    });
  });

  test('forwards the allowlisted child env', async () => {
    const tool = createReplRunTool({
      ...config,
      childEnv: { PATH: '/usr/bin', LC_ALL: 'C.UTF-8' }
    });
    mockSpawn.mockResolvedValueOnce(recorded('simple.repl'));
    await tool({ file: 'simple.repl' });
    expect(mockSpawn.mock.calls[0]![2]!.env).toEqual({
      PATH: '/usr/bin',
      LC_ALL: 'C.UTF-8'
    });
  });
});
