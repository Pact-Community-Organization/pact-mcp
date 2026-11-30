/**
 * @fileoverview Unit tests for pact_module_scan tool.
 *
 * `scan` uses the stand-in pact binary, which replays what the real
 * `pact --check-shadowing` printed for each fixture; `heuristic` runs with
 * no binary at all.
 */

import { describe, test, expect } from 'vitest';
import path from 'node:path';
import { createModuleScanTool } from '../../src/tools/module-scan.js';
import { fixturesDir } from '../fixtures/recorded.js';

const scan = createModuleScanTool({
  workspaceRoot: fixturesDir,
  pactBin: path.join(fixturesDir, 'mock-pact.sh')
});
const heuristic = createModuleScanTool({ workspaceRoot: fixturesDir });

const run = async (file: string, tool = scan) =>
  (await tool({ file })).content[0]!;

describe('pact_module_scan', () => {
  test('passes a clean module with no traps', async () => {
    const payload = await run('module-clean.pact');
    expect(payload).toMatchObject({
      passed: true,
      hasCritical: false,
      trapCount: 0,
      traps: [],
      shadowCheck: 'pact'
    });
    expect(payload.parseError).toBeUndefined();
  });

  test('detects a three-argument +', async () => {
    const payload = await run('module-trap-plus.pact');
    expect(payload.hasCritical).toBe(true);
    expect(payload.traps).toEqual([
      expect.objectContaining({
        kind: 'NON_BINARY_OPERATOR',
        severity: 'critical',
        line: 12,
        snippet: '(+ a b c)',
        message: "'+' takes at most 2 arguments; found 3",
        fix: 'Nest the calls: (+ a (+ b c)).'
      })
    ]);
  });

  test('detects every operator that takes at most two arguments', async () => {
    const payload = await run('module-trap-operators.pact');
    expect(payload.traps.map((t) => [t.kind, t.snippet])).toEqual([
      ['NON_BINARY_OPERATOR', '(- a b c)'],
      ['NON_BINARY_OPERATOR', '(* a b c)'],
      ['NON_BINARY_OPERATOR', '(/ a b c)'],
      ['NON_BINARY_OPERATOR', '(and a b c)'],
      ['NON_BINARY_OPERATOR', '(or a b c)']
    ]);
  });

  // The whole point of masking: nothing in this fixture is code that traps.
  test('ignores traps written in comments and strings', async () => {
    const payload = await run('module-trap-comments.pact');
    expect(payload.traps).toEqual([]);
    expect(payload.passed).toBe(true);
  });

  test('ignores them with the heuristic shadow check too', async () => {
    const payload = await run('module-trap-comments.pact', heuristic);
    expect(payload.traps).toEqual([]);
  });

  test('detects TRY_DML', async () => {
    const payload = await run('module-trap-try-dml.pact');
    expect(payload.traps).toEqual([
      expect.objectContaining({ kind: 'TRY_DML', severity: 'critical', line: 18 })
    ]);
    expect(payload.traps[0]!.message).toContain("'write'");
  });

  // Allowed on some nodes, refused on others, invisible in the REPL: worth
  // reporting, not worth failing the scan over.
  test('reports a table read inside enforce at medium severity', async () => {
    const payload = await run('module-trap-enforce-read.pact');
    expect(payload.traps).toHaveLength(1);
    expect(payload.traps[0]).toMatchObject({
      kind: 'ENFORCE_DB_READ',
      severity: 'medium'
    });
    expect(payload.traps[0]!.message).toContain('KDA-CE');
    expect(payload.hasCritical).toBe(false);
    expect(payload.passed).toBe(true);
  });

  test('detects native shadowing through pact, at the lines pact reports', async () => {
    const payload = await run('module-trap-shadow.pact');
    expect(payload.shadowCheck).toBe('pact');
    expect(
      payload.traps.map((t) => [t.kind, t.severity, t.line, t.message.split("'")[1]])
    ).toEqual([
      ['BUILTIN_SHADOW', 'critical', 12, 'exp'],
      ['BUILTIN_SHADOW', 'critical', 13, 'abs']
    ]);
  });

  test('without a pact binary the shadow check is a heuristic and says so', async () => {
    const payload = await run('module-trap-shadow.pact', heuristic);
    expect(payload.shadowCheck).toBe('heuristic');
    expect(payload.traps.some((t) => t.kind === 'BUILTIN_SHADOW')).toBe(true);
  });

  // `take` is a core native: the module does not load. `expect` is a native
  // only in the REPL: the module loads (measured on pact 5.4, and on
  // mainnet01, where a binding named `expect` evaluates and `take` does not).
  test('a REPL-only native name is medium; a core native name is critical', async () => {
    const payload = await run('module-shadow-repl-native.pact');
    expect(
      payload.traps.map((t) => [t.severity, t.line, t.message.split("'")[1]])
    ).toEqual([
      ['medium', 9, 'expect'],
      ['critical', 12, 'take']
    ]);
    expect(payload.traps[0]!.message).toContain('loads and deploys');
  });

  test('the heuristic list does not know `take`; pact does', async () => {
    const withPact = await run('module-shadow-repl-native.pact');
    const without = await run('module-shadow-repl-native.pact', heuristic);
    expect(withPact.traps.some((t) => t.message.includes("'take'"))).toBe(true);
    expect(without.traps).toEqual([]);
  });

  test('detects BARE_PACT_ID', async () => {
    const payload = await run('module-trap-bare-pact-id.pact');
    expect(payload.traps).toEqual([
      expect.objectContaining({ kind: 'BARE_PACT_ID', severity: 'high', line: 15 })
    ]);
  });

  test('detects governance that always passes, and only the governance capability', async () => {
    const payload = await run('module-trap-governance.pact');
    expect(payload.traps).toHaveLength(1);
    expect(payload.traps[0]).toMatchObject({
      kind: 'GOVERNANCE_ALWAYS_TRUE',
      severity: 'critical',
      line: 6
    });
    expect(payload.traps[0]!.message).toContain("'OPEN'");
    expect(payload.passed).toBe(false);
  });

  test('detects deprecated guard constructors', async () => {
    const payload = await run('module-trap-deprecated-guard.pact');
    expect(payload.traps.map((t) => [t.kind, t.severity, t.line])).toEqual([
      ['DEPRECATED_GUARD', 'high', 9],
      ['DEPRECATED_GUARD', 'high', 10]
    ]);
    expect(payload.traps[0]!.message).toContain('create-pact-guard');
    expect(payload.traps[1]!.message).toContain('create-module-guard');
    expect(payload.passed).toBe(true);
  });

  test('sorts traps by 1-based line number', async () => {
    const payload = await run('module-trap-mixed.pact');
    expect(payload.traps.map((t) => t.kind)).toEqual([
      'NON_BINARY_OPERATOR',
      'ENFORCE_DB_READ',
      'BUILTIN_SHADOW'
    ]);
    const lines = payload.traps.map((t) => t.line);
    expect(lines).toEqual([...lines].sort((a, b) => a - b));
  });

  // A file pact cannot parse has not been checked, whatever the patterns say.
  test('a file pact cannot parse does not pass, and carries the parse error', async () => {
    const payload = await run('module-unparseable.pact');
    expect(payload.passed).toBe(false);
    expect(payload.parseError).toContain('Expected');
    expect(payload.shadowCheck).toBe('heuristic');
    expect(payload.warnings?.[0]).toContain('could not parse');
  });

  test('a pact binary that cannot be run degrades to the heuristic with a warning', async () => {
    const tool = createModuleScanTool({
      workspaceRoot: fixturesDir,
      pactBin: path.join(fixturesDir, 'no-such-pact-binary')
    });
    const payload = await run('module-trap-shadow.pact', tool);
    expect(payload.shadowCheck).toBe('heuristic');
    expect(payload.warnings?.[0]).toContain('could not be run');
    expect(payload.traps.some((t) => t.kind === 'BUILTIN_SHADOW')).toBe(true);
  });

  test('rejects non-.pact extensions', async () => {
    await expect(scan({ file: 'simple.repl' })).rejects.toMatchObject({
      code: 'INVALID_FILE_TYPE'
    });
  });

  test('rejects missing files', async () => {
    await expect(scan({ file: 'nope.pact' })).rejects.toMatchObject({
      code: 'FILE_NOT_FOUND'
    });
  });

  test('rejects path traversal', async () => {
    await expect(
      scan({ file: '../../../../etc/passwd.pact' })
    ).rejects.toMatchObject({ code: expect.stringMatching(/^FILE_/) });
  });

  test('rejects invalid input', async () => {
    await expect(scan({ file: '' })).rejects.toBeDefined();
    await expect(scan({})).rejects.toBeDefined();
  });

  test('says so when there are more findings than it returns', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-scan-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'many.pact'),
        '(defun f () (create-pact-guard "g"))\n'.repeat(300)
      );
      const payload = (
        await createModuleScanTool({ workspaceRoot: dir })({ file: 'many.pact' })
      ).content[0]!;
      expect(payload.trapCount).toBe(300);
      expect(payload.traps).toHaveLength(200);
      expect(payload.trapsTruncated).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a file with few findings carries no truncation flag', async () => {
    const payload = await run('module-trap-plus.pact');
    expect('trapsTruncated' in payload).toBe(false);
  });
});
