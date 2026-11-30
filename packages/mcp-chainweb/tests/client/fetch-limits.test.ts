/**
 * @fileoverview How much a node sends is the node's choice; how much the
 *               server keeps is its own.
 */

import { describe, test, expect } from 'vitest';
import http from 'node:http';
import { createChainwebClient, MAX_RESPONSE_BYTES } from '../../src/client/fetch.js';

async function withServer(
  handler: http.RequestListener,
  run: (origin: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await run(origin);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const clientFor = (origin: string) =>
  createChainwebClient({
    baseUrl: origin,
    networkId: 'development',
    allowedOrigins: [],
    additionalAllowedOrigins: [origin]
  });

describe('response size limit', () => {
  test('the cap is 16 MiB', () => {
    expect(MAX_RESPONSE_BYTES).toBe(16 * 1024 * 1024);
  });

  test('a body that grows past the cap is refused, not buffered', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const chunk = 'x'.repeat(1024 * 1024);
        let sent = 0;
        const pump = (): void => {
          while (sent < 20) {
            sent++;
            if (!res.write(chunk)) {
              res.once('drain', pump);
              return;
            }
          }
          res.end();
        };
        pump();
      },
      async (origin) => {
        await expect(clientFor(origin).getJson('/info')).rejects.toMatchObject({
          code: 'CHAINWEB_RESPONSE_TOO_LARGE'
        });
      }
    );
  }, 20_000);

  test('a declared length over the cap is refused before the body is read', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': String(64 * 1024 * 1024)
        });
        res.write('{');
      },
      async (origin) => {
        await expect(clientFor(origin).getJson('/info')).rejects.toMatchObject({
          code: 'CHAINWEB_RESPONSE_TOO_LARGE'
        });
      }
    );
  });

  test('an ordinary response is read whole', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pad: 'y'.repeat(300_000) }));
      },
      async (origin) => {
        const body = await clientFor(origin).getJson<{ ok: boolean; pad: string }>('/x');
        expect(body.ok).toBe(true);
        expect(body.pad.length).toBe(300_000);
      }
    );
  });

  test('an error response is still reported with its status', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('upstream down');
      },
      async (origin) => {
        await expect(clientFor(origin).getJson('/x')).rejects.toMatchObject({
          code: 'CHAINWEB_HTTP_ERROR',
          message: expect.stringContaining('503')
        });
      }
    );
  });
});
