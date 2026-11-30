/**
 * @fileoverview Tests for chainweb_poll tool.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createChainwebClient } from '../../src/client/fetch.js';
import { createPollTool } from '../../src/tools/poll.js';
import {
  startMockChainweb,
  type MockHandle
} from '../fixtures/mock-chainweb.js';

describe('chainweb_poll', () => {
  let mock: MockHandle;

  beforeAll(async () => {
    mock = await startMockChainweb();
  });
  afterAll(async () => {
    await mock.close();
  });

  function makeClient() {
    return createChainwebClient({
      baseUrl: mock.baseUrl,
      networkId: 'development',
      allowedOrigins: [],
      additionalAllowedOrigins: [mock.origin]
    });
  }

  test('returns unwrapped success result with block metadata', async () => {
    const tool = createPollTool({
      client: makeClient(),
      sleep: async () => {}
    });
    const { content } = await tool({
      chainId: '0',
      requestKeys: ['rk-1']
    });
    const out = content[0]!;
    expect(out.complete).toBe(true);
    expect(out.results).toHaveLength(1);
    expect(out.results[0]!.requestKey).toBe('rk-1');
    expect(out.results[0]!.status).toBe('success');
    expect(out.results[0]!.result).toBe(7); // {int: "7"} → 7
    expect(out.results[0]!.blockHeight).toBe(200);
    expect(out.results[0]!.blockHash).toBe('block-hash-mock');
  });

  test('pending keys are reported when timeout hits', async () => {
    mock.patch('poll', {}); // Empty response — nothing resolved.
    const tool = createPollTool({
      client: makeClient(),
      sleep: async () => {}
    });
    const { content } = await tool({
      chainId: '0',
      requestKeys: ['rk-a', 'rk-b'],
      timeoutMs: 50,
      intervalMs: 250
    });
    expect(content[0]!.complete).toBe(false);
    expect(content[0]!.results.map((r) => r.status)).toEqual([
      'pending',
      'pending'
    ]);
    mock.patch('poll', undefined);
  });

  test('unwraps failure error shape', async () => {
    mock.patch('poll', {
      'rk-f': {
        reqKey: 'rk-f',
        result: {
          status: 'failure',
          error: { message: 'row-not-found', info: { int: '404' } }
        },
        gas: 5,
        metaData: { blockHeight: 1, blockHash: 'h' }
      }
    });
    const tool = createPollTool({
      client: makeClient(),
      sleep: async () => {}
    });
    const { content } = await tool({
      chainId: '0',
      requestKeys: ['rk-f']
    });
    expect(content[0]!.results[0]!.status).toBe('failure');
    expect(content[0]!.results[0]!.result).toEqual({
      message: 'row-not-found',
      info: 404
    });
    mock.patch('poll', undefined);
  });

  test('rejects empty requestKeys array via zod', async () => {
    const tool = createPollTool({
      client: makeClient(),
      sleep: async () => {}
    });
    await expect(
      tool({ chainId: '0', requestKeys: [] })
    ).rejects.toBeDefined();
  });

  test('reports events, defpact state and block time', async () => {
    mock.patch('poll', {
      'rk-x': {
        reqKey: 'rk-x',
        result: { status: 'success', data: 'Write succeeded' },
        gas: 249,
        events: [
          {
            name: 'TRANSFER_XCHAIN',
            module: { namespace: null, name: 'coin' },
            params: ['alice', 'alice', 1.5, '1']
          },
          {
            name: 'MINTED',
            module: { namespace: 'free', name: 'token' },
            params: [{ int: 3 }]
          }
        ],
        continuation: {
          pactId: 'rk-x',
          step: 0,
          stepCount: 2,
          stepHasRollback: false,
          yield: {
            data: { amount: { decimal: '1.5' } },
            provenance: { targetChainId: '1', moduleHash: 'h' }
          }
        },
        metaData: {
          blockHeight: 300,
          blockHash: 'bh',
          blockTime: 1_700_000_100_000_000
        }
      }
    });
    const tool = createPollTool({ client: makeClient(), sleep: async () => {} });
    const { content } = await tool({ chainId: '0', requestKeys: ['rk-x'] });
    expect(content[0]!.results[0]).toEqual({
      requestKey: 'rk-x',
      status: 'success',
      result: 'Write succeeded',
      gasUsed: 249,
      blockHeight: 300,
      blockHash: 'bh',
      blockTime: '2023-11-14T22:15:00.000Z',
      events: [
        { name: 'coin.TRANSFER_XCHAIN', params: ['alice', 'alice', 1.5, '1'] },
        { name: 'free.token.MINTED', params: [3] }
      ],
      continuation: {
        pactId: 'rk-x',
        step: 0,
        stepCount: 2,
        stepHasRollback: false,
        targetChainId: '1',
        yield: { amount: '1.5' }
      }
    });
    mock.patch('poll', undefined);
  });

  test('a result with no events or defpact carries neither field', async () => {
    const tool = createPollTool({ client: makeClient(), sleep: async () => {} });
    const { content } = await tool({ chainId: '0', requestKeys: ['rk-plain'] });
    expect('events' in content[0]!.results[0]!).toBe(false);
    expect('continuation' in content[0]!.results[0]!).toBe(false);
  });

  // Most MCP clients give a tool call 60 s. A poll that outlives that is
  // thrown away by the client, result included.
  test('the default budget stays under a 60 s client limit', async () => {
    mock.patch('poll', {});
    let slept = 0;
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const tool = createPollTool({
        client: makeClient(),
        sleep: async (ms) => {
          slept += ms;
          now += ms;
        }
      });
      const { content } = await tool({ chainId: '0', requestKeys: ['rk-slow'] });
      expect(content[0]!.complete).toBe(false);
      expect(slept).toBeGreaterThanOrEqual(40_000);
      expect(slept).toBeLessThan(60_000);
    } finally {
      Date.now = realNow;
      mock.patch('poll', undefined);
    }
  });

  // "Not mined yet" and "the node cannot be reached" must not look alike.
  test('a node that never answers is an error, not a pending result', async () => {
    mock.patch('pollStatus', 503);
    mock.patch('poll', 'upstream down');
    const tool = createPollTool({ client: makeClient(), sleep: async () => {} });
    await expect(
      tool({ chainId: '0', requestKeys: ['rk-dead'], timeoutMs: 60 })
    ).rejects.toMatchObject({ code: 'CHAINWEB_HTTP_ERROR', retryable: true });
    mock.patch('pollStatus', undefined);
    mock.patch('poll', undefined);
  });

  test('a failure between answers is ridden out', async () => {
    mock.patch('pollStatus', 503);
    mock.patch('poll', 'upstream hiccup');
    let sleeps = 0;
    const tool = createPollTool({
      client: makeClient(),
      sleep: async () => {
        sleeps++;
        // The node recovers after the first failed attempt.
        mock.patch('pollStatus', undefined);
        mock.patch('poll', undefined);
      }
    });
    const { content } = await tool({ chainId: '0', requestKeys: ['rk-late'] });
    expect(content[0]!.complete).toBe(true);
    expect(sleeps).toBe(1);
  });

  test('a node that answers and has nothing yet is pending, not an error', async () => {
    mock.patch('poll', {});
    const tool = createPollTool({ client: makeClient(), sleep: async () => {} });
    const { content } = await tool({
      chainId: '0',
      requestKeys: ['rk-wait'],
      timeoutMs: 40
    });
    expect(content[0]!.complete).toBe(false);
    expect(content[0]!.results[0]!.status).toBe('pending');
    mock.patch('poll', undefined);
  });

  test('a null body and an impossible block time do not throw', async () => {
    mock.patch('poll', null);
    const tool = createPollTool({ client: makeClient(), sleep: async () => {} });
    const empty = await tool({ chainId: '0', requestKeys: ['rk-n'], timeoutMs: 30 });
    expect(empty.content[0]!.complete).toBe(false);
    mock.patch('poll', {
      'rk-t': {
        result: { status: 'success', data: 1 },
        metaData: { blockHeight: 1, blockHash: 'h', blockTime: 1e30 }
      }
    });
    const odd = await tool({ chainId: '0', requestKeys: ['rk-t'] });
    expect(odd.content[0]!.results[0]!.status).toBe('success');
    expect('blockTime' in odd.content[0]!.results[0]!).toBe(false);
    mock.patch('poll', undefined);
  });

  // "pending" must mean the node was asked.
  test('even a budget of one millisecond asks the node once', async () => {
    const before = mock.requests.length;
    const tool = createPollTool({ client: makeClient(), sleep: async () => {} });
    const { content } = await tool({
      chainId: '0',
      requestKeys: ['rk-quick'],
      timeoutMs: 1
    });
    expect(
      mock.requests.slice(before).filter((r) => /\/poll$/.test(r.url))
    ).toHaveLength(1);
    expect(content[0]!.results[0]!.status).toBe('success');
  });

  test('never sleeps past the deadline', async () => {
    mock.patch('poll', {});
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    const sleeps: number[] = [];
    try {
      const tool = createPollTool({
        client: makeClient(),
        sleep: async (ms) => {
          sleeps.push(ms);
          now += ms;
        }
      });
      await tool({
        chainId: '0',
        requestKeys: ['rk-slow'],
        timeoutMs: 12_000,
        intervalMs: 5_000
      });
      expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(12_000);
      expect(sleeps[sleeps.length - 1]).toBeLessThanOrEqual(5_000);
    } finally {
      Date.now = realNow;
      mock.patch('poll', undefined);
    }
  });
});
