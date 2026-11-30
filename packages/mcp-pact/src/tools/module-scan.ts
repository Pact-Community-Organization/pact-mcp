/**
 * @fileoverview pact_module_scan tool implementation
 * @description Static analysis of a .pact file for Pact 5 language traps.
 *
 *              Native-name shadowing is decided by the pact binary itself
 *              (`pact --check-shadowing`), which knows every native. When
 *              the binary is not available the scan falls back to a short
 *              list of common names and says so in `shadowCheck`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  resolveInsideWorkspace,
  spawnWithOutput,
  McpToolError
} from '@pact-community/mcp-shared';
import {
  collectTraps,
  finishAnalysis,
  parseShadowingReport,
  type DetectedTrap
} from '../analysis/traps.js';

const MAX_SOURCE_BYTES = 2 * 1024 * 1024; // 2 MB ceiling on module source

export const ModuleScanInputShape = {
  file: z
    .string()
    .min(1)
    .describe('Path to a .pact file, relative to the workspace root.')
};

export const ModuleScanInputSchema = z.object(ModuleScanInputShape);

export interface ModuleScanResult {
  file: string;
  /** No critical trap found. */
  passed: boolean;
  hasCritical: boolean;
  /** How many findings there are in all. */
  trapCount: number;
  /** The findings, by line; at most 200. */
  traps: DetectedTrap[];
  /** Set when there are more findings than `traps` holds. */
  trapsTruncated?: boolean;
  /**
   * How native shadowing was checked: 'pact' = by the pact binary, every
   * native; 'heuristic' = a short list of common names only.
   */
  shadowCheck: 'pact' | 'heuristic';
  /**
   * Set when pact could not parse the file. The pattern rules still ran,
   * but on text that is not valid Pact, so `passed` is false.
   */
  parseError?: string;
  /** Why the exact shadowing check was not possible, when it was not. */
  warnings?: string[];
}

export interface ModuleScanToolConfig {
  workspaceRoot: string;
  /** pact binary; when absent the shadowing check is heuristic. */
  pactBin?: string;
  childEnv?: NodeJS.ProcessEnv;
}

export function createModuleScanTool(config: ModuleScanToolConfig) {
  return async function moduleScan(
    args: unknown
  ): Promise<{ content: ModuleScanResult[] }> {
    const input = ModuleScanInputSchema.parse(args);

    if (!input.file.endsWith('.pact')) {
      throw new McpToolError(
        'INVALID_FILE_TYPE',
        'File must have .pact extension',
        false
      );
    }

    const resolved = resolveInsideWorkspace(config.workspaceRoot, input.file);

    if (!fs.existsSync(resolved)) {
      throw new McpToolError(
        'FILE_NOT_FOUND',
        `Pact file not found: ${input.file}`,
        false
      );
    }

    const stat = fs.statSync(resolved);
    if (stat.size > MAX_SOURCE_BYTES) {
      throw new McpToolError(
        'FILE_TOO_LARGE',
        `Pact file exceeds ${MAX_SOURCE_BYTES} bytes`,
        false
      );
    }

    const source = fs.readFileSync(resolved, 'utf-8');
    const shadow = await checkShadowing(config, resolved, source);

    const analysis = finishAnalysis([
      ...collectTraps(source, { skipShadowHeuristic: shadow.exact !== null }),
      ...(shadow.exact ?? [])
    ]);

    return {
      content: [
        {
          file: input.file,
          passed: !analysis.hasCritical && shadow.parseError === undefined,
          hasCritical: analysis.hasCritical,
          trapCount: analysis.count,
          traps: analysis.traps,
          ...(analysis.count > analysis.traps.length
            ? { trapsTruncated: true }
            : {}),
          shadowCheck: shadow.exact !== null ? 'pact' : 'heuristic',
          ...(shadow.parseError ? { parseError: shadow.parseError } : {}),
          ...(shadow.warning ? { warnings: [shadow.warning] } : {})
        }
      ]
    };
  };
}

/**
 * Ask pact which bindings shadow a native. `exact` is null when pact could
 * not give an answer, and the caller falls back to the heuristic.
 */
async function checkShadowing(
  config: ModuleScanToolConfig,
  resolved: string,
  source: string
): Promise<{
  exact: DetectedTrap[] | null;
  warning?: string;
  parseError?: string;
}> {
  if (!config.pactBin) return { exact: null };
  const cwd = fs.realpathSync(config.workspaceRoot);
  const rel = path.relative(cwd, resolved);
  let result: Awaited<ReturnType<typeof spawnWithOutput>>;
  try {
    result = await spawnWithOutput(
      config.pactBin,
      ['--check-shadowing', rel.startsWith('-') ? `./${rel}` : rel],
      { cwd, timeout: 20_000, ...(config.childEnv ? { env: config.childEnv } : {}) }
    );
  } catch (error) {
    return {
      exact: null,
      warning: `Native shadowing was checked against a short list only: the pact binary could not be run (${(error as Error).message ?? String(error)}).`
    };
  }
  // pact exits 0 whether or not it finds anything, and also when it cannot
  // parse the file (measured, Pact 5.4), so the answer is in the text: one
  // "L:C-L:C: Variable X shadows native ..." line per finding, nothing for a
  // clean file, and some other line when the file could not be read.
  const report = `${result.stdout}\n${result.stderr}`;
  const found = parseShadowingReport(report, source);
  const other = report
    .split('\n')
    .filter((l) => l.trim().length > 0 && !/shadows native/.test(l));
  if (other.length === 0 || found.length > 0) return { exact: found };
  return {
    exact: null,
    parseError: other.slice(0, 5).join('\n').slice(0, 600),
    warning:
      'pact could not parse the file, so native shadowing was checked against a short list only.'
  };
}
