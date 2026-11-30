/**
 * @fileoverview Tests for chainweb_local tool.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createChainwebClient } from '../../src/client/fetch.js';
import { createLocalTool } from '../../src/tools/local.js';
import {
  startMockChainweb,
  type MockHandle
} from '../fixtures/mock-chainweb.js';

describe('chainweb_local', () => {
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

  test('unwraps {int: N} success result', async () => {
    mock.patch('local', {
      reqKey: 'rk',
      result: { status: 'success', data: { int: '99' } },
      gas: 55,
      logs: 'hash',
      txId: null
    });
    const tool = createLocalTool({ client: makeClient() });
    const { content } = await tool({
      chainId: '0',
      code: '(+ 1 2)'
    });
    expect(content[0]!.status).toBe('success');
    expect(content[0]!.result).toBe(99);
    expect(content[0]!.gasUsed).toBe(55);
  });

  test('unwraps nested object result', async () => {
    mock.patch('local', {
      reqKey: 'rk',
      result: {
        status: 'success',
        data: {
          balance: { decimal: '1234.5678' },
          votes: { int: '10' }
        }
      },
      gas: 20,
      logs: null
    });
    const tool = createLocalTool({ client: makeClient() });
    const { content } = await tool({
      chainId: '0',
      code: '(coin.get-balance "alice")'
    });
    expect(content[0]!.result).toEqual({
      balance: '1234.5678',
      votes: 10
    });
  });

  test('returns status=failure with unwrapped error', async () => {
    mock.patch('local', {
      reqKey: 'rk',
      result: {
        status: 'failure',
        error: { message: 'keyset failure' }
      },
      gas: 0
    });
    const tool = createLocalTool({ client: makeClient() });
    const { content } = await tool({
      chainId: '0',
      code: '(dao-token.pause)'
    });
    expect(content[0]!.status).toBe('failure');
    expect(content[0]!.result).toMatchObject({ message: 'keyset failure' });
  });

  test('forwards env-data into payload', async () => {
    mock.patch('local', undefined);
    const tool = createLocalTool({ client: makeClient() });
    const before = mock.requests.length;
    await tool({
      chainId: '0',
      code: '(read-msg "amount")',
      data: { amount: 42 }
    });
    const req = mock.requests.slice(before).find((r) => /\/local/.test(r.url));
    expect(req).toBeDefined();
    expect(req!.body).toContain('amount');
  });

  test('supports preflight=false for read-only probes', async () => {
    mock.patch('local', {
      reqKey: 'rk',
      result: { status: 'success', data: { int: '3' } },
      gas: 0,
      logs: null
    });
    const tool = createLocalTool({ client: makeClient() });
    const before = mock.requests.length;
    const { content } = await tool({
      chainId: '0',
      code: '(+ 1 2)',
      preflight: false
    });
    expect(content[0]!.status).toBe('success');
    const req = mock.requests.slice(before).find((r) => /\/local/.test(r.url));
    expect(req).toBeDefined();
    expect(req!.url).toContain('preflight=false');
  });

  test('default is evaluate-only: the request asks for preflight=false', async () => {
    mock.patch('local', undefined);
    const tool = createLocalTool({ client: makeClient() });
    const before = mock.requests.length;
    const { content } = await tool({ chainId: '0', code: '(+ 1 2)' });
    expect(content[0]!.status).toBe('success');
    const req = mock.requests.slice(before).find((r) => /\/local/.test(r.url));
    expect(req!.url).toContain('preflight=false');
  });

  test('preflight=true: reads the result from under preflightResult', async () => {
    mock.patch('local', {
      preflightResult: {
        reqKey: 'rk',
        result: { status: 'success', data: { int: 3 } },
        gas: 97,
        logs: 'hash'
      },
      preflightWarnings: ['a node warning']
    });
    const tool = createLocalTool({ client: makeClient() });
    const before = mock.requests.length;
    const { content } = await tool({
      chainId: '0',
      code: '(+ 1 2)',
      preflight: true
    });
    const req = mock.requests.slice(before).find((r) => /\/local/.test(r.url));
    expect(req!.url).toContain('preflight=true');
    expect(content[0]).toEqual({
      status: 'success',
      result: 3,
      gasUsed: 97,
      warnings: ['a node warning']
    });
    mock.patch('local', undefined);
  });

  test('preflight=true failure surfaces the node message, not an empty result', async () => {
    mock.patch('local', {
      preflightResult: {
        reqKey: 'rk',
        result: {
          status: 'failure',
          error: { message: 'Failed to buy gas: Keyset failure (keys-all)' }
        },
        gas: 150000,
        logs: null
      },
      preflightWarnings: []
    });
    const tool = createLocalTool({ client: makeClient() });
    const { content } = await tool({
      chainId: '0',
      code: '(+ 1 2)',
      preflight: true
    });
    expect(content[0]!.status).toBe('failure');
    expect(content[0]!.result).toMatchObject({
      message: 'Failed to buy gas: Keyset failure (keys-all)'
    });
    expect(content[0]!.gasUsed).toBe(150000);
    mock.patch('local', undefined);
  });

  test('rejects gasLimit > 150_000', async () => {
    const tool = createLocalTool({ client: makeClient() });
    await expect(
      tool({ chainId: '0', code: '(+ 1 2)', gasLimit: 999_999 })
    ).rejects.toBeDefined();
  });

  test('signers with capabilities are forwarded', async () => {
    const tool = createLocalTool({ client: makeClient() });
    const before = mock.requests.length;
    await tool({
      chainId: '0',
      code: '(+ 1 2)',
      signers: [
        {
          publicKey:
            '368820f80c324bbc7c2b0610688a7da43e39f91d118732671cd9c7500ff43cca',
          capabilities: [{ name: 'coin.GAS', args: [] }]
        }
      ]
    });
    const req = mock.requests.slice(before).find((r) => /\/local/.test(r.url));
    expect(req!.body).toContain('coin.GAS');
    expect(req!.body).toContain('368820f80c324bbc');
  });

  test('returnUnsignedTx hands back exactly the command that was simulated', async () => {
    const tool = createLocalTool({ client: makeClient() });
    const before = mock.requests.length;
    const { content } = await tool({
      chainId: '3',
      code: '(coin.transfer "a" "b" 1.0)',
      preflight: true,
      returnUnsignedTx: true,
      sender: 'k:payer',
      ttl: 3600,
      signers: [
        {
          publicKey:
            '368820f80c324bbc7c2b0610688a7da43e39f91d118732671cd9c7500ff43cca',
          capabilities: [
            { name: 'coin.TRANSFER', args: ['a', 'b', { decimal: '1.0' }] }
          ]
        }
      ]
    });
    const req = mock.requests.slice(before).find((r) => /\/local/.test(r.url))!;
    const posted = JSON.parse(req.body) as { cmd: string; hash: string };
    expect(content[0]!.unsignedTx).toEqual({ cmd: posted.cmd, hash: posted.hash });
    const cmd = JSON.parse(posted.cmd) as {
      meta: Record<string, unknown>;
      signers: Array<{ clist: Array<{ args: unknown[] }> }>;
    };
    expect(cmd.meta).toMatchObject({ chainId: '3', sender: 'k:payer', ttl: 3600 });
    // The decimal survives as a decimal; a bare 1.0 would arrive as integer 1.
    expect(cmd.signers[0]!.clist[0]!.args[2]).toEqual({ decimal: '1.0' });
  });

  test('without returnUnsignedTx no transaction is returned', async () => {
    const tool = createLocalTool({ client: makeClient() });
    const { content } = await tool({ chainId: '0', code: '(+ 1 2)' });
    expect('unsignedTx' in content[0]!).toBe(false);
  });

  test('events and defpact state are part of the result', async () => {
    mock.patch('local', {
      result: { status: 'success', data: 'ok' },
      gas: 9,
      events: [
        {
          name: 'TRANSFER',
          module: { namespace: null, name: 'coin' },
          params: ['a', 'b', 2]
        }
      ],
      continuation: {
        pactId: 'p1',
        step: 0,
        stepCount: 2,
        stepHasRollback: true,
        yield: null
      },
      metaData: { blockHeight: 77 }
    });
    const tool = createLocalTool({ client: makeClient() });
    const { content } = await tool({ chainId: '0', code: '(x)' });
    expect(content[0]).toEqual({
      status: 'success',
      result: 'ok',
      gasUsed: 9,
      events: [{ name: 'coin.TRANSFER', params: ['a', 'b', 2] }],
      continuation: {
        pactId: 'p1',
        step: 0,
        stepCount: 2,
        stepHasRollback: true
      },
      blockHeight: 77
    });
    mock.patch('local', undefined);
  });

  test('a failed simulation offers no transaction to sign', async () => {
    mock.patch('local', {
      result: { status: 'failure', error: { message: 'Insufficient funds' } },
      gas: 10
    });
    const tool = createLocalTool({ client: makeClient() });
    const { content } = await tool({
      chainId: '0',
      code: '(coin.transfer "a" "b" 1.0)',
      preflight: true,
      returnUnsignedTx: true
    });
    expect(content[0]!.status).toBe('failure');
    expect('unsignedTx' in content[0]!).toBe(false);
    mock.patch('local', undefined);
  });

  test('warns when creationTime is well ahead of the chain, only for a transaction to sign', async () => {
    const tool = createLocalTool({ client: makeClient() });
    mock.patch('local', {
      result: { status: 'success', data: 1 },
      gas: 1,
      metaData: { blockHeight: 9, blockTime: 1_700_000_000_000_000 }
    });
    const ahead = await tool({
      chainId: '0',
      code: '(+ 1 2)',
      preflight: true,
      returnUnsignedTx: true,
      creationTime: 1_700_000_600
    });
    expect(ahead.content[0]!.warnings?.[0]).toContain('600 s ahead');
    const inStep = await tool({
      chainId: '0',
      code: '(+ 1 2)',
      preflight: true,
      returnUnsignedTx: true,
      creationTime: 1_700_000_030
    });
    expect(inStep.content[0]!.warnings).toBeUndefined();
    const read = await tool({ chainId: '0', code: '(+ 1 2)', creationTime: 1_700_000_600 });
    expect(read.content[0]!.warnings).toBeUndefined();
    mock.patch('local', undefined);
  });
});
