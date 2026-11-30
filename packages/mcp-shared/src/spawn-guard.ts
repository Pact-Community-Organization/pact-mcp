/**
 * @fileoverview Safe process spawning for MCP servers  
 * @description Implements the pact-mcp security baseline process execution security controls
 */

import { spawn, type SpawnOptions, type ChildProcess } from 'node:child_process';
import { McpToolError } from './errors.js';

/**
 * MCP spawn error for process execution failures
 */
export class McpSpawnError extends McpToolError {
  constructor(
    message: string,
    retryable: boolean = false,
    code: string = 'SPAWN_ERROR'
  ) {
    super(code, message, retryable);
  }
}

/**
 * Safe spawn options (subset of SpawnOptions with security restrictions)
 */
export interface SafeSpawnOptions {
  /** Working directory */
  cwd?: string;
  /** Environment variables */
  env?: NodeJS.ProcessEnv;
  /** stdio configuration */
  stdio?: 'pipe' | 'inherit' | 'ignore' | Array<'pipe' | 'inherit' | 'ignore' | number>;
  /** Timeout in milliseconds */
  timeout?: number;
  /** Kill signal */
  killSignal?: NodeJS.Signals;
  /** Max buffer size for stdio */
  maxBuffer?: number;
  /** User ID (only allowed if not root) */
  uid?: number;
  /** Group ID */
  gid?: number;
}

/**
 * Spawn process with security restrictions
 * 
 * Security controls:
 * - Forces shell: false to prevent command injection
 * - Validates argv is string[] to prevent object injection
 * - Rejects shell metacharacters in command/args
 * - Enforces argument type checking
 * 
 * @param command Command to execute (no shell interpretation)
 * @param argv Array of string arguments
 * @param options Safe spawn options
 * @returns ChildProcess instance
 * @throws McpSpawnError on security violations
 */
export function spawnSafe(
  command: string,
  argv: string[] = [],
  options: SafeSpawnOptions = {}
): ChildProcess {
  // Validate command is string
  if (typeof command !== 'string') {
    throw new McpSpawnError('Command must be a string');
  }

  // Validate argv is string array
  if (!Array.isArray(argv)) {
    throw new McpSpawnError('Arguments must be an array');
  }

  for (let i = 0; i < argv.length; i++) {
    if (typeof argv[i] !== 'string') {
      throw new McpSpawnError(`Argument at index ${i} must be a string, got ${typeof argv[i]}`);
    }
  }

  // Check for shell metacharacters (defense in depth)
  const shellMetaChars = /[;&|`$()<>{}[\]!?*~#]/;
  if (shellMetaChars.test(command)) {
    throw new McpSpawnError(`Command contains shell metacharacters: ${command}`);
  }

  for (const arg of argv) {
    if (shellMetaChars.test(arg)) {
      throw new McpSpawnError(`Argument contains shell metacharacters: ${arg}`);
    }
  }

  // Build secure spawn options
  const secureOptions: SpawnOptions = {
    ...options,
    shell: false, // NEVER allow shell interpretation
    detached: false // Keep process attached for proper cleanup
  };

  // Additional validation for security-sensitive options
  if (secureOptions.uid === 0) {
    throw new McpSpawnError('Cannot spawn process as root (uid 0)');
  }

  try {
    return spawn(command, argv, secureOptions);
  } catch (error) {
    throw new McpSpawnError(
      `Process spawn failed: ${error}`,
      isRetryableSpawnError(error)
    );
  }
}

/**
 * Check if spawn error might be retryable
 */
function isRetryableSpawnError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const nodeError = error as NodeJS.ErrnoException;
    
    // These errors might be temporary
    const retryableCodes = ['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM'];
    return retryableCodes.includes(nodeError.code || '');
  }
  
  return false;
}

/** Default cap on captured stdout and on captured stderr (32 MiB each). */
export const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

/** How long a child gets to exit after the first signal before SIGKILL. */
const KILL_GRACE_MS = 2_000;

/**
 * Spawn process and capture output
 *
 * Captures stdout/stderr and waits for completion.
 *
 * - `timeout`: the child is signalled, then killed outright if it has not
 *   exited two seconds later; the promise rejects with code `SPAWN_TIMEOUT`.
 * - `maxBuffer`: bytes kept per stream (default 32 MiB). A child that prints
 *   more is killed and the result comes back with `outputLimitHit: true`,
 *   so a runaway process cannot exhaust the server's memory.
 *
 * @param command Command to execute
 * @param argv Command arguments
 * @param options Spawn options
 * @returns Promise with exit code and output
 */
export async function spawnWithOutput(
  command: string,
  argv: string[] = [],
  options: SafeSpawnOptions = {}
): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputLimitHit?: boolean;
}> {
  return new Promise((resolve, reject) => {
    // The time limit and the output cap are enforced here. Passing them on
    // would have Node signal the child a second time on its own.
    const { timeout: _timeout, maxBuffer: _maxBuffer, ...spawnOptions } = options;
    const child = spawnSafe(command, argv, {
      ...spawnOptions,
      stdio: 'pipe'
    });

    const maxBytes = options.maxBuffer ?? DEFAULT_MAX_OUTPUT_BYTES;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputLimitHit = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const stop = (): void => {
      child.kill(options.killSignal || 'SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      killTimer.unref?.();
    };

    const collect = (chunks: Buffer[], seen: number, data: unknown): number => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
      const room = maxBytes - seen;
      if (room > 0) chunks.push(buf.length > room ? buf.subarray(0, room) : buf);
      if (buf.length > room && !outputLimitHit) {
        outputLimitHit = true;
        stop();
      }
      return seen + buf.length;
    };

    if (child.stdout) {
      child.stdout.on('data', (data) => {
        stdoutBytes = collect(stdoutChunks, stdoutBytes, data);
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (data) => {
        stderrBytes = collect(stderrChunks, stderrBytes, data);
      });
    }

    const finish = (): void => {
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };

    child.on('close', (exitCode) => {
      // The child is gone: nothing is left to escalate against, even when
      // the promise was already settled by the timeout.
      if (killTimer) clearTimeout(killTimer);
      if (settled) return;
      finish();
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
        stderr: Buffer.concat(stderrChunks).toString('utf-8'),
        ...(outputLimitHit ? { outputLimitHit: true } : {})
      });
    });

    child.on('error', (error) => {
      if (settled) return;
      finish();
      reject(new McpSpawnError(`Process error: ${error}`));
    });

    if (options.timeout) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        stop();
        reject(
          new McpSpawnError(
            `Process timeout after ${options.timeout}ms`,
            true,
            'SPAWN_TIMEOUT'
          )
        );
      }, options.timeout);
    }
  });
}
