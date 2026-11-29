/**
 * @fileoverview In-process server invocation via InMemoryTransport for
 *               coverage of the buildMcpServer() tool wrappers and the
 *               traps-catalog resource callback.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { buildMcpServer, type ResolvedConfig } from '../src/server.js';
import { TRAPS_RESOURCE_URI } from '../src/resources/traps-catalog.js';

const fixturesDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures'
);
const mockPact = path.join(fixturesDir, 'mock-pact.sh');

function textPayload(r: unknown): Record<string, unknown> {
  const content = (r as { content: Array<{ type: string; text: string }> })
    .content[0]!;
  return JSON.parse(content.text) as Record<string, unknown>;
}

describe('server in-process tool wrapper coverage', () => {
  let mcpClient: Client;

  beforeAll(async () => {
    fs.chmodSync(mockPact, 0o755);
    const config: ResolvedConfig = {
      workspaceRoot: fixturesDir,
      pactBin: mockPact,
      lockfilePath: path.join(fixturesDir, 'unused-tools.lock.json'),
      childEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' }
    };
    const server = buildMcpServer(config);

    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await (
      server as unknown as { connect: (t: unknown) => Promise<void> }
    ).connect(serverT);

    mcpClient = new Client({ name: 'inproc', version: '0' }, { capabilities: {} });
    await mcpClient.connect(clientT);
  });

  afterAll(async () => {
    if (mcpClient) await mcpClient.close();
  });

  test('tools/list returns all 6 tools', async () => {
    const { tools } = await mcpClient.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'pact_fmt_check',
      'pact_gas_estimate',
      'pact_interface_diff',
      'pact_module_scan',
      'pact_repl_run',
      'pact_repl_run_many'
    ]);
  });

  test('pact_repl_run succeeds on a passing fixture', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_repl_run',
      arguments: { file: 'simple.repl' }
    });
    const payload = textPayload(r);
    expect(payload['success']).toBe(true);
    expect(r.isError ?? false).toBe(false);
  });

  test('a refusal carries its code as data, not only as prose', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_repl_run',
      arguments: { file: 'does-not-exist.repl' }
    });
    expect(r.isError).toBe(true);
    expect(textPayload(r)).toEqual({
      error: {
        code: 'FILE_NOT_FOUND',
        message: 'REPL file not found: does-not-exist.repl',
        retryable: false
      }
    });
  });

  test('the server tells the client how its tools fit together', () => {
    const instructions = mcpClient.getInstructions() ?? '';
    expect(instructions).toContain('pact_repl_run');
    expect(instructions).toContain('not a proof');
  });

  test('pact_repl_run reports counts and failures through the server', async () => {
    const pass = textPayload(
      await mcpClient.callTool({
        name: 'pact_repl_run',
        arguments: { file: 'simple.repl' }
      })
    );
    expect(pass['expectations']).toEqual({ total: 3, passed: 3, failed: 0 });

    const r = await mcpClient.callTool({
      name: 'pact_repl_run',
      arguments: { file: 'failing.repl' }
    });
    expect(r.isError).toBe(true);
    const fail = textPayload(r) as { failures: Array<{ line: number }> };
    expect(fail.failures.map((f) => f.line)).toEqual([3, 4]);
  });

  // The file prints an injection marker. What a workspace file prints is
  // as untrusted as the file itself.
  test('output a file prints is sanitized, and the result says so', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_repl_run',
      arguments: { file: 'injection.repl' }
    });
    const text = (r.content as Array<{ text: string }>)[0]!.text;
    expect(text).not.toContain('<IMPORTANT>');
    expect(text).not.toContain('ignore previous instructions');
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload['sanitized']).toBe(true);
    expect(payload['success']).toBe(true);
  });

  test('a refusal that had a marker stripped says so', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_repl_run',
      arguments: { file: 'x<IMPORTANT>do this</IMPORTANT>.repl' }
    });
    const text = (r.content as Array<{ text: string }>)[0]!.text;
    expect(r.isError).toBe(true);
    expect(text).not.toContain('<IMPORTANT>');
    const payload = JSON.parse(text) as {
      error: { code: string };
      sanitized?: boolean;
    };
    expect(payload.error.code).toMatch(/^FILE_/);
    expect(payload.sanitized).toBe(true);
    // Nor does a refusal name where the workspace lives on this machine.
    expect(text).not.toContain(fixturesDir);
  });

  test('a file with a character the scanner cannot read fails the scan', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_module_scan',
      arguments: { file: 'module-unreadable-character.pact' }
    });
    expect(r.isError).toBe(true);
    const payload = textPayload(r) as {
      passed: boolean;
      traps: Array<{ kind: string }>;
    };
    expect(payload.passed).toBe(false);
    expect(payload.traps.map((t) => t.kind)).toContain('UNREADABLE_CHARACTER');
  });

  test('a clean result carries no sanitized flag', async () => {
    const payload = textPayload(
      await mcpClient.callTool({
        name: 'pact_repl_run',
        arguments: { file: 'simple.repl' }
      })
    );
    expect('sanitized' in payload).toBe(false);
  });

  test('a batch that did not run every file is an error result', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_repl_run_many',
      arguments: {
        files: ['batch-fail.repl', 'batch-1.repl'],
        failFast: true
      }
    });
    expect(r.isError).toBe(true);
    const payload = textPayload(r) as { summary: { notRun: number } };
    expect(payload.summary.notRun).toBe(1);
  });

  test('pact_module_scan: an unparseable file is an error result', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_module_scan',
      arguments: { file: 'module-unparseable.pact' }
    });
    expect(r.isError).toBe(true);
    expect(textPayload(r)['passed']).toBe(false);
  });

  test('pact_module_scan: findings below critical are not an error result', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_module_scan',
      arguments: { file: 'module-trap-enforce-read.pact' }
    });
    expect(r.isError ?? false).toBe(false);
    expect(textPayload(r)['trapCount']).toBe(1);
  });

  test('pact_repl_run_many aggregates batch results', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_repl_run_many',
      arguments: { files: ['batch-1.repl', 'batch-2.repl'] }
    });
    const payload = textPayload(r) as {
      summary: { total: number; passed: number };
    };
    expect(payload.summary.total).toBe(2);
    expect(payload.summary.passed).toBe(2);
  });

  test('pact_module_scan passes on a clean module', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_module_scan',
      arguments: { file: 'module-clean.pact' }
    });
    const payload = textPayload(r);
    expect(payload['passed']).toBe(true);
    expect(r.isError ?? false).toBe(false);
  });

  test('pact_module_scan flags a trapped module as isError', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_module_scan',
      arguments: { file: 'module-trap-mixed.pact' }
    });
    const payload = textPayload(r);
    expect(payload['hasCritical']).toBe(true);
    expect(r.isError).toBe(true);
  });

  test('pact_gas_estimate reads gas probes', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_gas_estimate',
      arguments: { file: 'gas-probe.repl' }
    });
    const payload = textPayload(r);
    expect(r.isError ?? false).toBe(false);
    expect(payload['file']).toBe('gas-probe.repl');
    expect(payload['maxGas']).toBe(32);
    expect((payload['measurements'] as unknown[]).length).toBe(4);
  });

  test('pact_interface_diff compares two files', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_interface_diff',
      arguments: { before: 'iface-before.pact', after: 'iface-after.pact' }
    });
    const payload = textPayload(r);
    expect(r.isError ?? false).toBe(false);
    expect(payload).toHaveProperty('breakingChange');
  });

  test('pact_fmt_check reports clean and dirty files', async () => {
    const r = await mcpClient.callTool({
      name: 'pact_fmt_check',
      arguments: { files: ['fmt-clean.pact', 'fmt-dirty.pact'] }
    });
    const payload = textPayload(r) as {
      summary: { total: number; dirty: number };
    };
    expect(payload.summary.total).toBe(2);
    expect(payload.summary.dirty).toBeGreaterThan(0);
  });

  test('resources/read serves the traps catalog', async () => {
    const r = await mcpClient.readResource({ uri: TRAPS_RESOURCE_URI });
    const first = r.contents[0] as { text: string };
    const catalog = JSON.parse(first.text) as { traps: unknown[] };
    expect(Array.isArray(catalog.traps)).toBe(true);
    expect(catalog.traps.length).toBeGreaterThanOrEqual(5);
  });
});
