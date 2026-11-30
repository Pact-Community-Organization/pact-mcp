/**
 * @fileoverview Opt-in lane against a LIVE devnet, through the built binary.
 *
 * The unit suites talk to a mock. This lane is the check that the mock and
 * the tools still agree with a real chainweb-node: it reads, then builds,
 * signs, submits and polls real transactions — a transfer, a module deploy
 * and a cross-chain transfer with its SPV proof and continuation.
 *
 * Enable it with:
 *
 *   PACT_COMMUNITY_ENABLE_DEVNET_E2E=true            read path
 *   PACT_COMMUNITY_CHAINWEB_BASE_URL=http://localhost:8080
 *   PACT_COMMUNITY_CHAINWEB_NETWORK_ID=development
 *
 *   PACT_COMMUNITY_DEVNET_E2E_SECRET_KEY=<hex>       also the write path:
 *   PACT_COMMUNITY_DEVNET_E2E_PUBLIC_KEY=<hex>       an ED25519 key that
 *   PACT_COMMUNITY_DEVNET_E2E_SENDER=sender00        controls SENDER on
 *                                                    chains 0 and 1
 *
 * The key signs inside this test process, never inside the server. Use a
 * devnet account only.
 *
 * To run the lane against an INSTALLED package instead of this checkout —
 * the check to make on a packed tarball before it is published:
 *
 *   PACT_COMMUNITY_DEVNET_E2E_BIN=<dir>/node_modules/@pact-community/mcp-chainweb/dist/bin.js
 *   PACT_COMMUNITY_DEVNET_E2E_LOCKFILE=<dir>/node_modules/@pact-community/mcp-chainweb/tools.lock.json
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const runDevnetE2E = process.env['PACT_COMMUNITY_ENABLE_DEVNET_E2E'] === 'true';
const secretKey = process.env['PACT_COMMUNITY_DEVNET_E2E_SECRET_KEY'];
const publicKey = process.env['PACT_COMMUNITY_DEVNET_E2E_PUBLIC_KEY'] ?? '';
const sender = process.env['PACT_COMMUNITY_DEVNET_E2E_SENDER'] ?? 'sender00';
const runWrites = runDevnetE2E && !!secretKey && publicKey.length === 64;

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..', '..');
const repoRoot = path.resolve(packageRoot, '..', '..');
const binPath =
  process.env['PACT_COMMUNITY_DEVNET_E2E_BIN'] ??
  path.resolve(packageRoot, 'dist/bin.js');
const lockfilePath =
  process.env['PACT_COMMUNITY_DEVNET_E2E_LOCKFILE'] ??
  path.resolve(repoRoot, 'tools.lock.json');
const networkId =
  process.env['PACT_COMMUNITY_CHAINWEB_NETWORK_ID'] ?? 'development';

const describeIf = runDevnetE2E ? describe : describe.skip;
const testWrite = runWrites ? test : test.skip;

type Payload = Record<string, any>;

function sign(hash: string): { sig: string } {
  const key = crypto.createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.from(secretKey!, 'hex')
    ]),
    format: 'der',
    type: 'pkcs8'
  });
  return {
    sig: crypto.sign(null, Buffer.from(hash, 'base64url'), key).toString('hex')
  };
}

describeIf('devnet e2e lane (opt-in)', () => {
  let client: Client;

  async function call(name: string, args: Payload): Promise<Payload> {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ text: string }>)[0]!.text;
    let parsed: Payload;
    try {
      parsed = JSON.parse(text) as Payload;
    } catch {
      throw new Error(`${name} returned non-JSON: ${text.slice(0, 500)}`);
    }
    if (res.isError && !('status' in parsed)) {
      throw new Error(`${name} failed: ${text.slice(0, 1000)}`);
    }
    return parsed;
  }

  /**
   * The chain's own clock, for creationTime. A devnet's latest block is
   * often behind wall-clock time, and a transaction stamped ahead of it is
   * refused at /send; stamping with the chain's time works on any devnet.
   */
  async function chainNow(chainId: string): Promise<number> {
    const time = await call('chainweb_chain_time', { chainId });
    return time['creationTimeSec'] as number;
  }

  /** Sign what a build tool returned, submit it, and wait for the result. */
  async function signSendPoll(
    chainId: string,
    unsignedTx: { cmd: string; hash: string }
  ): Promise<Payload> {
    const sent = await call('chainweb_send', {
      chainId,
      signedTx: { ...unsignedTx, sigs: [sign(unsignedTx.hash)] }
    });
    expect(typeof sent['requestKey']).toBe('string');
    for (let attempt = 0; attempt < 12; attempt++) {
      const polled = await call('chainweb_poll', {
        chainId,
        requestKeys: [sent['requestKey']],
        timeoutMs: 45_000,
        intervalMs: 3_000
      });
      if (polled['complete']) return polled['results'][0] as Payload;
    }
    throw new Error(`transaction ${sent['requestKey']} was not mined in time`);
  }

  beforeAll(async () => {
    if (!fs.existsSync(binPath)) {
      throw new Error(`Binary not built: ${binPath}. Run pnpm build first.`);
    }
    if (!fs.existsSync(lockfilePath)) {
      throw new Error(`Missing lockfile: ${lockfilePath}`);
    }

    const workspaceRoot = process.env['PACT_COMMUNITY_WORKSPACE_ROOT'] ?? repoRoot;
    const baseUrl = process.env['PACT_COMMUNITY_CHAINWEB_BASE_URL'] ?? 'http://localhost:8081';

    const transport = new StdioClientTransport({
      command: 'node',
      args: [binPath],
      env: {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        HOME: process.env['HOME'] ?? '/tmp',
        PACT_COMMUNITY_WORKSPACE_ROOT: workspaceRoot,
        PACT_COMMUNITY_CHAINWEB_MODE: 'devnet',
        PACT_COMMUNITY_CHAINWEB_PROFILE: 'devnet',
        PACT_COMMUNITY_CHAINWEB_BASE_URL: baseUrl,
        PACT_COMMUNITY_CHAINWEB_NETWORK_ID: networkId,
        PACT_COMMUNITY_TOOLS_LOCKFILE: lockfilePath
      }
    });

    client = new Client({ name: 'devnet-e2e-client', version: '0.0.0' }, { capabilities: {} });
    await client.connect(transport);
  }, 30_000);

  afterAll(async () => {
    if (client) await client.close();
  });

  test('read path: info, chain time, local, read_table', async () => {
    const info = await call('chainweb_info', {});
    expect(info['networkId']).toBe(networkId);
    expect(info['chainIds'][0]).toBe('0');
    expect(info['chainHeights']['0']).toBeGreaterThan(0);

    const time = await call('chainweb_chain_time', { chainId: '0' });
    expect(time['creationTimeSec']).toBeGreaterThan(1_600_000_000);

    const local = await call('chainweb_local', { chainId: '0', code: '(+ 1 2)' });
    expect(local).toMatchObject({ status: 'success', result: 3 });

    // A single-field object named like a type wrapper keeps its structure.
    const shaped = await call('chainweb_local', {
      chainId: '0',
      code: '{"time": (time "2026-01-01T00:00:00Z")}'
    });
    expect(shaped['result']).toEqual({ time: '2026-01-01T00:00:00Z' });

    // chainweb_keys is exercised further down, on the table this lane
    // creates. Listing the keys of coin.coin-table here cost a long-running
    // devnet over ten seconds per chain and left its node too busy to mine
    // the transactions that follow: a key listing walks the whole table.

    const missing = await call('chainweb_read_table', {
      chainId: '0',
      module: 'coin',
      table: 'coin-table',
      key: 'mcp-e2e-no-such-account'
    });
    expect(missing['keyFound']).toBe(false);
  }, 60_000);

  testWrite('transfer: build, sign, send, poll, and read the events', async () => {
    const built = await call('chainweb_local', {
      chainId: '0',
      code: `(coin.transfer "${sender}" "sender01" 0.000001)`,
      preflight: true,
      returnUnsignedTx: true,
      sender,
      gasLimit: 2_000,
      ttl: 1_800,
      creationTime: await chainNow('0'),
      signers: [
        {
          publicKey,
          capabilities: [
            { name: 'coin.GAS', args: [] },
            {
              name: 'coin.TRANSFER',
              args: [sender, 'sender01', { decimal: '0.000001' }]
            }
          ]
        }
      ]
    });
    expect(built['status']).toBe('success');
    expect(built['events'][0]).toEqual({
      name: 'coin.TRANSFER',
      params: [sender, 'sender01', 0.000001]
    });

    const mined = await signSendPoll('0', built['unsignedTx']);
    expect(mined['status']).toBe('success');
    expect(mined['blockHeight']).toBeGreaterThan(0);
    expect(mined['blockTime']).toMatch(/^20\d\d-/);
    expect(mined['events'][0]).toEqual({
      name: 'coin.TRANSFER',
      params: [sender, 'sender01', 0.000001]
    });
  }, 600_000);

  testWrite('a transaction is refused when sent to the wrong chain', async () => {
    const built = await call('chainweb_local', {
      chainId: '0',
      code: '(+ 1 2)',
      preflight: true,
      returnUnsignedTx: true,
      sender,
      gasLimit: 1_000,
      creationTime: await chainNow('0'),
      signers: [{ publicKey, capabilities: [{ name: 'coin.GAS', args: [] }] }]
    });
    const res = await client.callTool({
      name: 'chainweb_send',
      arguments: {
        chainId: '1',
        signedTx: {
          ...built['unsignedTx'],
          sigs: [sign(built['unsignedTx'].hash)]
        }
      }
    });
    expect(res.isError).toBe(true);
    expect((res.content as Array<{ text: string }>)[0]!.text).toContain(
      'TX_CHAIN_MISMATCH'
    );
  }, 60_000);

  testWrite('module deploy, then write and read its table', async () => {
    const name = `mcp-e2e-${Date.now().toString(36)}`;
    const deploy = await call('chainweb_deploy_module', {
      chainId: '0',
      module: {
        code: `(namespace "free")
(module ${name} GOV
  (defcap GOV () (enforce false "immutable"))
  (defschema note v:integer)
  (deftable notes:{note})
  (defun put:string (k:string v:integer) (write notes k {"v": v}))
  (defun get-v:integer (k:string) (at "v" (read notes k))))`
      },
      createTableCalls: [`(create-table free.${name}.notes)`],
      signerKey: publicKey,
      sender,
      gasLimit: 100_000,
      ttl: 1_800,
      creationTime: await chainNow('0')
    });
    expect(deploy['preflight']).toMatchObject({ ok: true });
    const deployed = await signSendPoll('0', deploy['unsignedTx']);
    expect(deployed['status']).toBe('success');

    const put = await call('chainweb_local', {
      chainId: '0',
      code: `(free.${name}.put "k1" 5)`,
      preflight: true,
      returnUnsignedTx: true,
      sender,
      gasLimit: 2_000,
      creationTime: await chainNow('0'),
      signers: [{ publicKey, capabilities: [{ name: 'coin.GAS', args: [] }] }]
    });
    expect(put['status']).toBe('success');
    expect((await signSendPoll('0', put['unsignedTx']))['status']).toBe('success');

    const row = await call('chainweb_read_table', {
      chainId: '0',
      module: `free.${name}`,
      table: 'notes',
      key: 'k1'
    });
    expect(row).toMatchObject({ keyFound: true, row: { v: 5 } });

    const keys = await call('chainweb_keys', {
      chainId: '0',
      module: `free.${name}`,
      table: 'notes'
    });
    expect(keys['keys']).toEqual(['k1']);
  }, 900_000);

  testWrite('cross-chain transfer: start, SPV proof, continue on the target chain', async () => {
    const start = await call('chainweb_local', {
      chainId: '0',
      code: `(coin.transfer-crosschain "${sender}" "${sender}" (read-keyset "ks") "1" 0.000001)`,
      data: { ks: { keys: [publicKey], pred: 'keys-all' } },
      preflight: true,
      returnUnsignedTx: true,
      sender,
      gasLimit: 2_000,
      ttl: 1_800,
      creationTime: await chainNow('0'),
      signers: [
        {
          publicKey,
          capabilities: [
            { name: 'coin.GAS', args: [] },
            {
              name: 'coin.TRANSFER_XCHAIN',
              args: [sender, sender, { decimal: '0.000001' }, '1']
            }
          ]
        }
      ]
    });
    expect(start['continuation']).toMatchObject({
      step: 0,
      stepCount: 2,
      targetChainId: '1'
    });

    const mined = await signSendPoll('0', start['unsignedTx']);
    expect(mined['status']).toBe('success');
    const cont = mined['continuation'] as Payload;
    expect(cont).toMatchObject({ step: 0, stepCount: 2, targetChainId: '1' });

    // The proof exists once the target chain has seen the source block.
    let proof: string | undefined;
    for (let attempt = 0; attempt < 60 && !proof; attempt++) {
      const spv = await call('chainweb_spv_proof', {
        sourceChainId: '0',
        targetChainId: cont['targetChainId'],
        requestKey: cont['pactId']
      });
      if (spv['ready']) proof = spv['proof'] as string;
      else await new Promise((r) => setTimeout(r, 10_000));
    }
    expect(typeof proof).toBe('string');

    const next = await call('chainweb_continue_pact', {
      pactId: cont['pactId'],
      step: cont['step'] + 1,
      targetChainId: cont['targetChainId'],
      proof,
      signerKey: publicKey,
      sender,
      gasLimit: 2_000,
      ttl: 1_800,
      creationTime: await chainNow(cont['targetChainId'])
    });
    expect(next['preflight']).toMatchObject({ ok: true });

    const finished = await signSendPoll(cont['targetChainId'], next['unsignedTx']);
    expect(finished['status']).toBe('success');
    expect(
      (finished['events'] as Array<{ name: string }>).map((e) => e.name)
    ).toContain('coin.TRANSFER_XCHAIN_RECD');
  }, 1_500_000);
});
