/**
 * @fileoverview Output size caps — however much pact prints, what reaches
 *                the caller is bounded, and says when it was cut.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import { createReplRunTool } from '../../src/tools/repl-run.js';

vi.mock('@pact-community/mcp-shared', async () => {
  const actual = await vi.importActual<
    typeof import('@pact-community/mcp-shared')
  >('@pact-community/mcp-shared');
  return { ...actual, spawnWithOutput: vi.fn() };
});
import { spawnWithOutput } from '@pact-community/mcp-shared';
const mockSpawn = vi.mocked(spawnWithOutput);

const fixtures = path.resolve(import.meta.dirname, '../fixtures');

describe('stdout size cap', () => {
  beforeEach(() => vi.clearAllMocks());

  test('500KB stdout is never returned whole: reduced by default', async () => {
    const big = 'x'.repeat(500 * 1024);
    mockSpawn.mockResolvedValueOnce({
      stdout: 'Load successful\n' + big,
      stderr: '',
      exitCode: 0
    });
    const replRun = createReplRunTool({
      workspaceRoot: fixtures,
      pactBin: 'pact'
    });
    const res = await replRun({ file: 'simple.repl' });
    const payload = res.content[0]!;
    expect(payload.outputTrimmed).toBe(true);
    expect(payload.output.length).toBeLessThanOrEqual(8 * 1024 + 8);
  });

  test('500KB stdout with verbose truncates to ≤200KB with marker', async () => {
    const big = 'x'.repeat(500 * 1024);
    mockSpawn.mockResolvedValueOnce({
      stdout: 'Load successful\n' + big,
      stderr: '',
      exitCode: 0
    });
    const replRun = createReplRunTool({
      workspaceRoot: fixtures,
      pactBin: 'pact'
    });
    const res = await replRun({ file: 'simple.repl', verbose: true });
    const payload = res.content[0]!;
    expect(payload.truncated).toBe(true);
    expect(payload.output).toContain('[truncated at 200KB]');
    expect(payload.output.length).toBeLessThanOrEqual(200 * 1024 + 64);
  });

  test('500KB of printed lines is cut to the last 8KB and flagged', async () => {
    const line = (i: number) => `a.repl:${i}:0-${i}:9:Print: "${'p'.repeat(1000)}"`;
    mockSpawn.mockResolvedValueOnce({
      stdout:
        Array.from({ length: 500 }, (_, i) => line(i)).join('\n') +
        '\nLoad successful\n',
      stderr: '',
      exitCode: 0
    });
    const replRun = createReplRunTool({
      workspaceRoot: fixtures,
      pactBin: 'pact'
    });
    const payload = (await replRun({ file: 'simple.repl' })).content[0]!;
    expect(payload.truncated).toBe(true);
    expect(payload.output.length).toBeLessThanOrEqual(8 * 1024 + 8);
  });

  test('a huge interpreter error is cut', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: '',
      stderr: 'y'.repeat(500 * 1024) + '\nLoad failed\n',
      exitCode: 1
    });
    const replRun = createReplRunTool({
      workspaceRoot: fixtures,
      pactBin: 'pact'
    });
    const res = await replRun({ file: 'simple.repl' });
    const payload = res.content[0]!;
    expect(payload.interpreterError).toContain('[truncated]');
    expect(payload.interpreterError!.length).toBeLessThanOrEqual(8 * 1024 + 64);
  });

  test('output under the cap is untouched', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: 'Load successful\nshort output',
      stderr: '',
      exitCode: 0
    });
    const replRun = createReplRunTool({
      workspaceRoot: fixtures,
      pactBin: 'pact'
    });
    const res = await replRun({ file: 'simple.repl' });
    const payload = res.content[0]!;
    expect(payload.truncated).toBe(false);
    expect(payload.output).not.toContain('[truncated at 200KB]');
  });
});
