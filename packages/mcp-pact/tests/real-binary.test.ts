/**
 * @fileoverview The tools against a LIVE pact binary.
 *
 * Every other suite replays recordings (tests/fixtures/captured). This one
 * runs the real interpreter over the same fixtures, so it is the check that
 * the recordings — and therefore the parsers built on them — still match
 * what pact prints.
 *
 * It runs wherever a pact binary is found (PACT_COMMUNITY_PACT_BIN, else
 * `pact` on PATH) and is skipped elsewhere. Set
 * PACT_COMMUNITY_REQUIRE_PACT=true to make a missing binary a failure
 * instead of a skip — for a CI job that installs pact, where "skipped"
 * would mean nothing was verified.
 */

import { describe, test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createReplRunTool } from '../src/tools/repl-run.js';
import { createReplRunManyTool } from '../src/tools/repl-run-many.js';
import { createGasEstimateTool } from '../src/tools/gas-estimate.js';
import { createModuleScanTool } from '../src/tools/module-scan.js';
import {
  fixturesDir,
  recorded,
  recordedShadow,
  recordedPactVersion
} from './fixtures/recorded.js';

const pactBin = process.env['PACT_COMMUNITY_PACT_BIN'] ?? 'pact';
const probe = spawnSync(pactBin, ['--version'], { encoding: 'utf-8' });
const liveVersion = probe.status === 0 ? probe.stdout.trim() : null;
const required = process.env['PACT_COMMUNITY_REQUIRE_PACT'] === 'true';

const childEnv = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  LC_ALL: 'C.UTF-8',
  LANG: 'C.UTF-8'
};
const config = { workspaceRoot: fixturesDir, pactBin, childEnv };

describe('pact binary availability', () => {
  test.runIf(required)('a pact binary is present (PACT_COMMUNITY_REQUIRE_PACT)', () => {
    expect(liveVersion, `no working pact binary at '${pactBin}'`).not.toBeNull();
  });
});

describe.skipIf(liveVersion === null)('tools against the live pact binary', () => {
  const replRun = createReplRunTool(config);

  test('a passing file', async () => {
    const p = (await replRun({ file: 'simple.repl' })).content[0]!;
    expect(p).toMatchObject({
      success: true,
      exitCode: 0,
      expectations: { total: 3, passed: 3, failed: 0 },
      failures: []
    });
  });

  test('a failing file: counts, and each failure with its line', async () => {
    const p = (await replRun({ file: 'failing.repl' })).content[0]!;
    expect(p.success).toBe(false);
    expect(p.expectations).toEqual({ total: 3, passed: 1, failed: 2 });
    expect(p.failures.map((f) => [f.file, f.line])).toEqual([
      ['failing.repl', 3],
      ['failing.repl', 4]
    ]);
  });

  test('an interpreter error', async () => {
    const p = (await replRun({ file: 'broken.repl' })).content[0]!;
    expect(p.success).toBe(false);
    expect(p.interpreterError).toContain('too many arguments');
    expect(p.expectations).toEqual({ total: 1, passed: 1, failed: 0 });
  });

  test('output names files relative to the workspace, never by absolute path', async () => {
    const p = (await replRun({ file: 'nested-top.repl', verbose: true })).content[0]!;
    expect(p.output).toContain('nested/inner.repl:');
    expect(JSON.stringify(p)).not.toContain(fixturesDir);
  });

  test('a file with no expectations passes with a warning', async () => {
    const p = (await replRun({ file: 'no-expectations.repl' })).content[0]!;
    expect(p.success).toBe(true);
    expect(p.warnings?.[0]).toContain('verified nothing');
  });

  test('a batch', async () => {
    const p = (
      await createReplRunManyTool(config)({
        files: ['batch-1.repl', 'batch-fail.repl', 'batch-2.repl']
      })
    ).content[0]!;
    expect(p.summary).toMatchObject({
      total: 3,
      passed: 2,
      failed: 1,
      notRun: 0,
      expectations: { total: 4, passed: 3, failed: 1 }
    });
  });

  test('gas readings: found, labelled, and only where (env-gas) was called', async () => {
    const p = (await createGasEstimateTool(config)({ file: 'gas-probe.repl' }))
      .content[0]!;
    expect(p.measurements.map((m) => [m.label, m.line])).toEqual([
      ['(map (+ 1) (enumerate 1 100))', 7],
      ['fold fifty', 11],
      ['claim', 14],
      ['transfer', 15]
    ]);
    expect(p.measurements.every((m) => m.gas > 0)).toBe(true);
  });

  test('gas readings without a gas model are 0 and warned about', async () => {
    const p = (await createGasEstimateTool(config)({ file: 'gas-unmetered.repl' }))
      .content[0]!;
    expect(p.maxGas).toBe(0);
    expect(p.warning).toMatch(/env-gasmodel/);
  });

  test('module scan: shadowing decided by pact itself', async () => {
    const scan = createModuleScanTool(config);
    const shadow = (await scan({ file: 'module-shadow-repl-native.pact' })).content[0]!;
    expect(shadow.shadowCheck).toBe('pact');
    expect(shadow.traps.map((t) => [t.severity, t.line])).toEqual([
      ['medium', 9],
      ['critical', 12]
    ]);
    const clean = (await scan({ file: 'module-trap-comments.pact' })).content[0]!;
    expect(clean.traps).toEqual([]);
    const bad = (await scan({ file: 'module-unparseable.pact' })).content[0]!;
    expect(bad.passed).toBe(false);
    expect(bad.parseError).toBeDefined();
  });

  // What the REPL-only classification rests on: pact loads a module whose
  // parameter is named `expect` and rejects one named `take`.
  test('pact loads a binding named like a REPL-only native and rejects a core one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-shadow-'));
    const load = (param: string): string => {
      fs.writeFileSync(
        path.join(dir, 'm.pact'),
        `(module m G (defcap G () (enforce false "x")) (defun f (${param}:integer) ${param}))\n`
      );
      fs.writeFileSync(path.join(dir, 'm.repl'), '(load "m.pact")\n');
      const r = spawnSync(pactBin, ['m.repl'], { cwd: dir, encoding: 'utf-8', env: childEnv });
      return `${r.stdout}${r.stderr}`;
    };
    try {
      expect(load('expect')).toContain('Load successful');
      expect(load('take')).toContain('shadows native');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a workspace under a directory with parentheses and spaces works', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pact ws (v2) '));
    try {
      fs.copyFileSync(
        path.join(fixturesDir, 'simple.repl'),
        path.join(dir, 'simple.repl')
      );
      const p = (
        await createReplRunTool({ ...config, workspaceRoot: dir })({
          file: 'simple.repl'
        })
      ).content[0]!;
      expect(p.success).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Byte-for-byte drift check, when the live binary is the recorded version.
  describe.skipIf(liveVersion !== recordedPactVersion)(
    `recordings match the live binary (${recordedPactVersion})`,
    () => {
      const repls = fs.readdirSync(fixturesDir).filter((f) => f.endsWith('.repl'));
      const pacts = fs.readdirSync(fixturesDir).filter((f) => f.endsWith('.pact'));

      test('at least one fixture of each kind is compared', () => {
        expect(repls.length).toBeGreaterThan(5);
        expect(pacts.length).toBeGreaterThan(5);
      });

      test.each(repls)('--trace %s', (file) => {
        const live = spawnSync(pactBin, ['--trace', file], {
          cwd: fixturesDir,
          encoding: 'utf-8',
          env: childEnv
        });
        const rec = recorded(file);
        expect(live.stdout).toBe(rec.stdout);
        expect(live.stderr).toBe(rec.stderr);
        expect(live.status).toBe(rec.exitCode);
      });

      test.each(pacts)('--check-shadowing %s', (file) => {
        const live = spawnSync(pactBin, ['--check-shadowing', file], {
          cwd: fixturesDir,
          encoding: 'utf-8',
          env: childEnv
        });
        expect(`${live.stdout}${live.stderr}`).toBe(recordedShadow(file).stdout);
      });
    }
  );
});
