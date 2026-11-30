import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A throwaway home directory for test runs.
 *
 * The servers write their audit log under $HOME/.pact-community. A test run
 * must not append to the audit log of whoever runs it, so every package's
 * vitest config sets HOME to this directory.
 */
export const testHome = path.join(os.tmpdir(), 'pact-mcp-test-home');
fs.mkdirSync(testHome, { recursive: true });
