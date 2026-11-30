/**
 * @fileoverview resolveInsideWorkspace against a real directory tree: what
 *               it refuses, and what a refusal gives away.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveInsideWorkspace } from '../src/fs-guard.js';

describe('resolveInsideWorkspace (real file system)', () => {
  let base: string;
  let root: string;

  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fs-guard-')));
    root = path.join(base, 'workspace');
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'sub', 'a.repl'), '');
    fs.writeFileSync(path.join(base, 'outside-exists.repl'), '');
    fs.symlinkSync(path.join(base, 'outside-exists.repl'), path.join(root, 'link.repl'));
    fs.symlinkSync(base, path.join(root, 'linkdir'));
  });
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  const refusal = (userPath: string): { code: string; message: string } => {
    try {
      resolveInsideWorkspace(root, userPath);
    } catch (error) {
      const e = error as { code: string; message: string };
      return { code: e.code, message: e.message };
    }
    throw new Error(`'${userPath}' was accepted`);
  };

  it('resolves a file inside the workspace', () => {
    expect(resolveInsideWorkspace(root, 'sub/a.repl')).toBe(
      path.join(root, 'sub', 'a.repl')
    );
    expect(resolveInsideWorkspace(root, 'sub/../sub/a.repl')).toBe(
      path.join(root, 'sub', 'a.repl')
    );
  });

  // The answer for a path that leaves the workspace must not depend on
  // what is out there.
  it('refuses a path outside the same way whether or not it exists', () => {
    const exists = refusal('../outside-exists.repl');
    const missing = refusal('../no-such-file.repl');
    const missingDir = refusal('../no-such-dir/x.repl');
    expect(exists.code).toBe('FILE_OUTSIDE_WORKSPACE');
    expect(missing.code).toBe('FILE_OUTSIDE_WORKSPACE');
    expect(missingDir.code).toBe('FILE_OUTSIDE_WORKSPACE');
    expect(missing.message.replace('no-such-file', 'outside-exists')).toBe(
      exists.message
    );
  });

  it('refuses an absolute-looking path and a symlink that leaves the workspace', () => {
    expect(refusal('../../../../etc/hostname').code).toBe('FILE_OUTSIDE_WORKSPACE');
    expect(refusal('link.repl').code).toBe('FILE_OUTSIDE_WORKSPACE');
    expect(refusal('linkdir/outside-exists.repl').code).toBe('FILE_OUTSIDE_WORKSPACE');
    expect(refusal('linkdir/new-file.repl').code).toBe('FILE_OUTSIDE_WORKSPACE');
  });

  it('a refusal never names where the workspace is', () => {
    for (const p of [
      '../outside-exists.repl',
      'link.repl',
      'linkdir/new-file.repl',
      'missing-dir/x.repl'
    ]) {
      const { message } = refusal(p);
      expect(message).not.toContain(base);
      expect(message).not.toContain(root);
    }
  });

  it('a missing file inside the workspace resolves, for the caller to report', () => {
    expect(resolveInsideWorkspace(root, 'sub/not-yet.repl')).toBe(
      path.join(root, 'sub', 'not-yet.repl')
    );
  });
});
