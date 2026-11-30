/**
 * @fileoverview The fixtures' cleanup helpers delete recursively. These
 *               tests pin what they are allowed to delete.
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFakeDocker,
  cleanupFakeDocker,
  createTempWorkspace,
  cleanupTempWorkspace
} from './fake-docker.js';

const sandboxes: string[] = [];
afterEach(() => {
  while (sandboxes.length > 0) {
    fs.rmSync(sandboxes.pop()!, { recursive: true, force: true });
  }
});

/** A directory standing in for os.tmpdir(), with things in it worth keeping. */
function sandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-guard-'));
  sandboxes.push(dir);
  fs.writeFileSync(path.join(dir, 'someone-elses-file.txt'), 'keep');
  fs.mkdirSync(path.join(dir, 'someone-elses-dir'));
  fs.writeFileSync(path.join(dir, 'someone-elses-dir', 'inner.txt'), 'keep');
  return dir;
}

describe('fixture cleanup', () => {
  it('removes the directory createFakeDocker made, and only that', () => {
    const script = createFakeDocker({ stdout: 'x' });
    const dir = path.dirname(script);
    expect(path.basename(dir)).toMatch(/^fake-docker-/);
    cleanupFakeDocker(script);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(os.tmpdir())).toBe(true);
  });

  // The bug: a script written straight into the temp directory was handed
  // to cleanupFakeDocker, which removed the directory the script was in —
  // the temp directory itself, with everything in it.
  it('refuses a script it did not create, and leaves the directory it is in alone', () => {
    const dir = sandbox();
    const script = path.join(dir, 'not-a-fixture');
    fs.writeFileSync(script, '#!/bin/sh\n', { mode: 0o755 });

    expect(() => cleanupFakeDocker(script)).toThrow(/refusing to remove/);

    expect(fs.readFileSync(path.join(dir, 'someone-elses-file.txt'), 'utf-8')).toBe('keep');
    expect(
      fs.readFileSync(path.join(dir, 'someone-elses-dir', 'inner.txt'), 'utf-8')
    ).toBe('keep');
    expect(fs.existsSync(script)).toBe(true);
  });

  it('removes a workspace once, and refuses any other directory', () => {
    const ws = createTempWorkspace({ 'dao/docker-compose.yml': 'services: {}\n' });
    cleanupTempWorkspace(ws);
    expect(fs.existsSync(ws)).toBe(false);
    // a second call no longer owns it
    expect(() => cleanupTempWorkspace(ws)).toThrow(/refusing to remove/);

    const dir = sandbox();
    expect(() => cleanupTempWorkspace(dir)).toThrow(/refusing to remove/);
    expect(fs.existsSync(path.join(dir, 'someone-elses-file.txt'))).toBe(true);
  });
});
