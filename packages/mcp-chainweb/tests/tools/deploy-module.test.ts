/**
 * @fileoverview Tests for chainweb_deploy_module.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createChainwebClient } from '../../src/client/fetch.js';
import { createDeployModuleTool } from '../../src/tools/deploy-module.js';
import { createSendTool } from '../../src/tools/send.js';
import {
  makeTestKey,
  startMockChainweb,
  type MockHandle
} from '../fixtures/mock-chainweb.js';

const SIGNER_KEY =
  '368820f80c324bbc7c2b0610688a7da43e39f91d118732671cd9c7500ff43cca';
const SMALL_MODULE = `(module demo GOVERNANCE
  (defcap GOVERNANCE () true)
  (defun hello () "world"))`;

describe('chainweb_deploy_module', () => {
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

  test('returns the simulated transaction, unsigned, and submits nothing', async () => {
    mock.patch('local', {
      reqKey: 'rk',
      result: { status: 'success', data: 'Loaded module demo' },
      gas: 12_000
    });
    const before = mock.requests.length;
    const tool = createDeployModuleTool({ client: makeClient() });
    const { content } = await tool({
      chainId: '0',
      module: { code: SMALL_MODULE },
      signerKey: SIGNER_KEY
    });
    expect(content[0]!.preflight.ok).toBe(true);
    expect(content[0]!.preflight.gasUsed).toBe(12_000);
    expect(typeof content[0]!.unsignedTx!.cmd).toBe('string');
    expect(typeof content[0]!.unsignedTx!.hash).toBe('string');
    const after = mock.requests.slice(before);
    expect(after.some((r) => /\/send$/.test(r.url))).toBe(false);
    // The simulation is a full preflight: it includes the gas purchase.
    expect(after.find((r) => /\/local/.test(r.url))!.url).toContain(
      'preflight=true'
    );
  });

  // The property this tool exists for: what it hands out can be signed and
  // sent. The mock node verifies signatures as a real node does, so this
  // goes red if the tool ever returns one command and a later step submits
  // another — the defect of the old `sigs` parameter, which rebuilt the
  // command (new creation time, new nonce, new hash) on the second call.
  test('the returned transaction, once signed, is accepted by chainweb_send', async () => {
    const key = makeTestKey();
    mock.patch('local', {
      result: { status: 'success', data: 'Loaded module demo' },
      gas: 11_500
    });
    mock.patch('send', { requestKeys: ['deploy-req-key-abc'] });
    const client = makeClient();
    const { content } = await createDeployModuleTool({ client })({
      chainId: '0',
      module: { code: SMALL_MODULE },
      signerKey: key.publicKey
    });
    const unsigned = content[0]!.unsignedTx!;

    const before = mock.requests.length;
    const sent = await createSendTool({ client })({
      chainId: '0',
      signedTx: { ...unsigned, sigs: [key.sign(unsigned.hash)] }
    });
    expect(sent.content[0]!.requestKey).toBe('deploy-req-key-abc');
    const posted = JSON.parse(
      mock.requests.slice(before).find((r) => /\/send$/.test(r.url))!.body
    ) as { cmds: Array<{ cmd: string; hash: string }> };
    expect(posted.cmds[0]!.cmd).toBe(unsigned.cmd);
    expect(posted.cmds[0]!.hash).toBe(unsigned.hash);
    mock.patch('send', undefined);
  });

  test('two builds of the same deploy are different transactions', async () => {
    mock.patch('local', {
      result: { status: 'success', data: 'Loaded module demo' },
      gas: 1
    });
    const tool = createDeployModuleTool({ client: makeClient() });
    const args = {
      chainId: '0',
      module: { code: SMALL_MODULE },
      signerKey: SIGNER_KEY
    };
    const a = (await tool(args)).content[0]!.unsignedTx!;
    await new Promise((r) => setTimeout(r, 5));
    const b = (await tool(args)).content[0]!.unsignedTx!;
    // Which is why a signature can only be submitted with the command it
    // was made for, never by asking the builder a second time.
    expect(b.hash).not.toBe(a.hash);
  });

  test('a signature for a different build is refused by the node', async () => {
    const key = makeTestKey();
    mock.patch('local', {
      result: { status: 'success', data: 'Loaded module demo' },
      gas: 1
    });
    const client = makeClient();
    const tool = createDeployModuleTool({ client });
    const args = {
      chainId: '0',
      module: { code: SMALL_MODULE },
      signerKey: key.publicKey
    };
    const first = (await tool(args)).content[0]!.unsignedTx!;
    await new Promise((r) => setTimeout(r, 5));
    const second = (await tool(args)).content[0]!.unsignedTx!;
    await expect(
      createSendTool({ client })({
        chainId: '0',
        signedTx: { ...second, sigs: [key.sign(first.hash)] }
      })
    ).rejects.toMatchObject({ code: 'CHAINWEB_HTTP_ERROR' });
  });

  test('`sigs` is no longer an input: it is ignored, nothing is submitted', async () => {
    mock.patch('local', {
      result: { status: 'success', data: 'Loaded module demo' },
      gas: 1
    });
    const before = mock.requests.length;
    const tool = createDeployModuleTool({ client: makeClient() });
    const { content } = await tool({
      chainId: '0',
      module: { code: SMALL_MODULE },
      signerKey: SIGNER_KEY,
      sigs: [{ sig: 'a'.repeat(128) }]
    });
    expect(content[0]!.unsignedTx).toBeDefined();
    expect(
      mock.requests.slice(before).some((r) => /\/send$/.test(r.url))
    ).toBe(false);
  });

  test('preflight failure → no unsignedTx, the node error, NO /send call', async () => {
    mock.patch('local', {
      reqKey: 'rk',
      result: {
        status: 'failure',
        error: { message: 'governance check failed' }
      },
      gas: 5_000
    });
    const before = mock.requests.length;
    const tool = createDeployModuleTool({ client: makeClient() });
    const { content } = await tool({
      chainId: '0',
      module: { code: SMALL_MODULE },
      signerKey: SIGNER_KEY
    });
    expect(content[0]!.unsignedTx).toBeUndefined();
    expect(content[0]!.preflight.ok).toBe(false);
    expect(content[0]!.preflight.error).toContain('governance check failed');
    const after = mock.requests.slice(before);
    expect(after.some((r) => /\/send$/.test(r.url))).toBe(false);
  });

  test('ttl, gasPrice and creationTime reach the transaction', async () => {
    mock.patch('local', {
      result: { status: 'success', data: 'Loaded' },
      gas: 1
    });
    const tool = createDeployModuleTool({ client: makeClient() });
    const { content } = await tool({
      chainId: '0',
      module: { code: SMALL_MODULE },
      signerKey: SIGNER_KEY,
      sender: 'k:payer',
      ttl: 7200,
      gasPrice: 0.000001,
      creationTime: 1_795_000_000
    });
    const meta = (
      JSON.parse(content[0]!.unsignedTx!.cmd) as {
        meta: Record<string, unknown>;
      }
    ).meta;
    expect(meta).toMatchObject({
      ttl: 7200,
      gasPrice: 0.000001,
      creationTime: 1_795_000_000,
      sender: 'k:payer'
    });
  });

  test('appends createTableCalls inside the SAME tx', async () => {
    mock.patch('local', {
      reqKey: 'rk',
      result: { status: 'success', data: 'Loaded' },
      gas: 100
    });
    const before = mock.requests.length;
    const tool = createDeployModuleTool({ client: makeClient() });
    await tool({
      chainId: '0',
      module: { code: SMALL_MODULE },
      signerKey: SIGNER_KEY,
      createTableCalls: [
        '(create-table demo.accounts)',
        '(create-table demo.votes)'
      ]
    });
    const last = mock.requests.slice(before).find((r) =>
      /\/local/.test(r.url)
    );
    const parsed = JSON.parse(last!.body) as { cmd: string };
    const inner = JSON.parse(parsed.cmd) as {
      payload: { exec: { code: string } };
    };
    expect(inner.payload.exec.code).toContain('(create-table demo.accounts)');
    expect(inner.payload.exec.code).toContain('(create-table demo.votes)');
    expect(inner.payload.exec.code).toContain('(module demo GOVERNANCE');
  });

  test('envData is attached to the tx', async () => {
    mock.patch('local', {
      reqKey: 'rk',
      result: { status: 'success', data: 'Loaded' },
      gas: 100
    });
    const before = mock.requests.length;
    const tool = createDeployModuleTool({ client: makeClient() });
    await tool({
      chainId: '0',
      module: { code: SMALL_MODULE },
      signerKey: SIGNER_KEY,
      envData: { ns: 'n_abc', foo: 'bar' }
    });
    const last = mock.requests.slice(before).find((r) =>
      /\/local/.test(r.url)
    );
    const parsed = JSON.parse(last!.body) as { cmd: string };
    const inner = JSON.parse(parsed.cmd) as {
      payload: { exec: { data: Record<string, unknown> } };
    };
    expect(inner.payload.exec.data.ns).toBe('n_abc');
    expect(inner.payload.exec.data.foo).toBe('bar');
  });
});
