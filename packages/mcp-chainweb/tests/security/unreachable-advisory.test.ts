/**
 * @fileoverview The one advisory the audit is told to ignore, and the
 *               measurement that licenses ignoring it.
 *
 * `decode-uri-component` (GHSA-qr28-fpjm-wq7f) is in the lockfile through
 *   @kadena/client → @walletconnect/sign-client → … → query-string
 * Its only patched release is ESM-only and `query-string@7` loads it with
 * `require`, so no override can fix it. The audit ignores it
 * (`pnpm.auditConfig.ignoreGhsas` in the root package.json) on one ground:
 * this server never loads that code. `@kadena/client` references
 * WalletConnect in its types only.
 *
 * That ground is a fact about the dependency graph, and a dependency bump
 * can change it. This test is the fact, measured: it loads the built
 * server in a fresh process, runs each of the six tools that build a
 * transaction with `@kadena/client` up to the network call, and fails if any
 * package on the vulnerable path was loaded. If it goes red, the exception
 * in package.json is no longer justified and must be removed.
 *
 * Scope of the measurement: `mcp-chainweb` is the only package in this
 * repository that depends on `@kadena/client` (asserted below), so it is the
 * only one through which the path exists. What is measured is what the
 * server loads while building transactions; signing is not something this
 * server does.
 */

import { describe, test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const probe = path.resolve(import.meta.dirname, '../fixtures/probe-module-graph.mjs');
const repoRoot = path.resolve(import.meta.dirname, '../../../..');

function probeRun(): { packages: string[]; reached: string[] } {
  const run = spawnSync(process.execPath, [probe], {
    encoding: 'utf-8',
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '/tmp' }
  });
  if (run.status !== 0) {
    throw new Error(`module-graph probe failed: ${run.stderr.slice(0, 800)}`);
  }
  return JSON.parse(run.stdout) as { packages: string[]; reached: string[] };
}

describe('the ignored decode-uri-component advisory is unreachable', () => {
  const { packages, reached } = probeRun();

  // A probe that saw nothing would pass everything below.
  test('the probe sees what the server loads', () => {
    expect(packages).toContain('@kadena/client');
    expect(packages.length).toBeGreaterThanOrEqual(3);
  });

  // A tool whose call stopped before the network built no transaction.
  test('all six transaction-building tools were exercised', () => {
    expect(reached.sort()).toEqual([
      'continuePact',
      'deployModule',
      'keys',
      'local',
      'principalNamespace',
      'readTable'
    ]);
    // …and they are all of them: every source file that imports the client.
    const toolsDir = path.resolve(import.meta.dirname, '../../src');
    const importers: string[] = [];
    const walk = (dir: string): void => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isDirectory()) walk(full);
        else if (
          name.endsWith('.ts') &&
          // Any way of naming the package: either quote, a subpath, a
          // dynamic import or a require.
          /['"]@kadena\/client(?:\/[^'"]*)?['"]/.test(fs.readFileSync(full, 'utf-8'))
        ) {
          importers.push(path.basename(name, '.ts'));
        }
      }
    };
    walk(toolsDir);
    expect(importers.sort()).toEqual([
      'continue-pact',
      'deploy-module',
      'keys',
      'local',
      'principal-namespace',
      'read-table'
    ]);
  });

  test('mcp-chainweb is the only package that depends on @kadena/client', () => {
    const packagesDir = path.join(repoRoot, 'packages');
    const dependents = fs.readdirSync(packagesDir).filter((name) => {
      const file = path.join(packagesDir, name, 'package.json');
      if (!fs.existsSync(file)) return false;
      const pkg = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      return '@kadena/client' in { ...pkg.dependencies, ...pkg.devDependencies };
    });
    expect(dependents).toEqual(['mcp-chainweb']);
  });

  test('neither the vulnerable package nor anything on its path is loaded', () => {
    const onThePath = packages.filter(
      (p) =>
        p === 'decode-uri-component' ||
        p === 'query-string' ||
        p.startsWith('@walletconnect/')
    );
    expect(onThePath).toEqual([]);
  });

  test('the exception is exactly this one advisory, nothing broader', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8')
    ) as { pnpm?: { auditConfig?: Record<string, unknown> } };
    expect(pkg.pnpm?.auditConfig).toEqual({
      ignoreGhsas: ['GHSA-qr28-fpjm-wq7f']
    });
  });
});
