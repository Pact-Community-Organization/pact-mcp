/**
 * @fileoverview Access to what the real pact binary printed for a fixture
 *               (recorded by capture.sh). Tests that mock the spawn feed it
 *               these, never hand-written output.
 */

import fs from 'node:fs';
import path from 'node:path';

export const fixturesDir = import.meta.dirname;
const captured = path.join(fixturesDir, 'captured');

export interface Recorded {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Recorded `pact --trace <name>` for a .repl fixture. */
export function recorded(name: string): Recorded {
  return {
    stdout: fs.readFileSync(path.join(captured, `${name}.stdout`), 'utf-8'),
    stderr: fs.readFileSync(path.join(captured, `${name}.stderr`), 'utf-8'),
    exitCode: Number(
      fs.readFileSync(path.join(captured, `${name}.exit`), 'utf-8').trim()
    )
  };
}

/** Recorded `pact --check-shadowing <name>` for a .pact fixture. */
export function recordedShadow(name: string): Recorded {
  return {
    stdout: fs.readFileSync(path.join(captured, `${name}.shadow`), 'utf-8'),
    stderr: '',
    exitCode: 0
  };
}

export const recordedPactVersion = fs
  .readFileSync(path.join(captured, 'PACT_VERSION'), 'utf-8')
  .trim();
