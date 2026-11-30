/**
 * @fileoverview Tests for MCP audit logging
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createAuditLogger, hashInput } from '../src/audit-log.js';

// Mock filesystem and home directory
vi.mock('node:fs');
vi.mock('node:os');

const mockFs = vi.mocked(fs);
const mockOs = vi.mocked(os);

beforeEach(() => {
  vi.clearAllMocks();
  
  // Mock home directory
  mockOs.homedir.mockReturnValue('/mock/home');
  
  // Mock filesystem operations
  mockFs.existsSync.mockReturnValue(false);
  mockFs.mkdirSync.mockImplementation(() => {});
  mockFs.writeFileSync.mockImplementation(() => {});
  
  // Mock console.error for write failures
  vi.spyOn(console, 'error').mockImplementation(() => {});
  
  // Mock Date for deterministic timestamps
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-04-21T10:30:45.123Z'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('audit-log', () => {
  describe('createAuditLogger', () => {
    it('should create audit directory if it does not exist', () => {
      mockFs.existsSync.mockReturnValue(false);
      
      const logger = createAuditLogger('test-server');
      
      expect(mockFs.mkdirSync).toHaveBeenCalledWith(
        '/mock/home/.pact-community',
        { recursive: true, mode: 0o700 }
      );
    });

    it('should not create directory if it already exists', () => {
      mockFs.existsSync.mockReturnValue(true);
      
      const logger = createAuditLogger('test-server');
      
      expect(mockFs.mkdirSync).not.toHaveBeenCalled();
    });

    it('should return correct log path for current date', () => {
      const logger = createAuditLogger('test-server');
      
      expect(logger.getLogPath()).toBe('/mock/home/.pact-community/mcp-audit.log.2026-04-21');
    });
  });

  describe('logging', () => {
    it('should log entry with correct format', () => {
      const logger = createAuditLogger('test-server');
      
      logger.log({
        tool: 'test-tool',
        inputHash: 'sha256:abc123',
        exitStatus: 0,
        durationMs: 1500
      });

      const expectedLogEntry = JSON.stringify({
        timestamp: '2026-04-21T10:30:45.123Z',
        server: 'test-server',
        tool: 'test-tool',
        inputHash: 'sha256:abc123',
        exitStatus: 0,
        durationMs: 1500
      }) + '\n';

      expect(mockFs.writeFileSync).toHaveBeenCalledWith(
        '/mock/home/.pact-community/mcp-audit.log.2026-04-21',
        expectedLogEntry,
        { flag: 'a', mode: 0o600 }
      );
    });

    it('should handle string exit status', () => {
      const logger = createAuditLogger('test-server');
      
      logger.log({
        tool: 'test-tool',
        inputHash: 'sha256:def456',
        exitStatus: 'NETWORK_ERROR',
        durationMs: 500
      });

      const expectedLogEntry = JSON.stringify({
        timestamp: '2026-04-21T10:30:45.123Z',
        server: 'test-server',
        tool: 'test-tool',
        inputHash: 'sha256:def456',
        exitStatus: 'NETWORK_ERROR',
        durationMs: 500
      }) + '\n';

      expect(mockFs.writeFileSync).toHaveBeenCalledWith(
        '/mock/home/.pact-community/mcp-audit.log.2026-04-21',
        expectedLogEntry,
        { flag: 'a', mode: 0o600 }
      );
    });

    it('should handle write failures gracefully', () => {
      mockFs.writeFileSync.mockImplementation(() => {
        throw new Error('Permission denied');
      });

      const logger = createAuditLogger('test-server');
      
      // Should not throw, just log to stderr
      expect(() => {
        logger.log({
          tool: 'test-tool',
          inputHash: 'sha256:abc123',
          exitStatus: 0,
          durationMs: 100
        });
      }).not.toThrow();

      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('[MCP-AUDIT] Failed to write audit log')
      );
    });
  });

  describe('daily rotation', () => {
    it('should use different log files for different dates', () => {
      const logger = createAuditLogger('test-server');
      
      // Log on 2026-04-21
      logger.log({
        tool: 'test-tool',
        inputHash: 'sha256:day1',
        exitStatus: 0,
        durationMs: 100
      });

      // Advance to next day
      vi.setSystemTime(new Date('2026-04-22T10:30:45.123Z'));
      
      logger.log({
        tool: 'test-tool',
        inputHash: 'sha256:day2',
        exitStatus: 0,
        durationMs: 200
      });

      // Should have written to different files
      expect(mockFs.writeFileSync).toHaveBeenCalledWith(
        '/mock/home/.pact-community/mcp-audit.log.2026-04-21',
        expect.stringContaining('sha256:day1'),
        expect.any(Object)
      );

      expect(mockFs.writeFileSync).toHaveBeenCalledWith(
        '/mock/home/.pact-community/mcp-audit.log.2026-04-22',
        expect.stringContaining('sha256:day2'),
        expect.any(Object)
      );
    });
  });

  describe('hashInput', () => {
    it('is a SHA-256 digest, not a slice of the input', () => {
      const secretish = { code: '(coin.transfer "alice" "bob" 1.0)', chainId: '2' };
      const digest = hashInput(secretish);

      expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(digest).not.toContain('coin');
      // The old form was base64 of the first 24 input bytes: reversible.
      const leaked = Buffer.from(JSON.stringify(secretish)).toString('base64').slice(0, 32);
      expect(digest).not.toContain(leaked);
    });

    it('is stable for equal input and differs for different input', () => {
      expect(hashInput({ a: 1 })).toBe(hashInput({ a: 1 }));
      expect(hashInput({ a: 1 })).not.toBe(hashInput({ a: 2 }));
    });

    it('hashes a missing argument object and survives an unserializable one', () => {
      expect(hashInput(undefined)).toBe(hashInput(null));
      const loop: Record<string, unknown> = {};
      loop['self'] = loop;
      expect(hashInput(loop)).toBe('sha256:unserializable');
    });
  });
});
