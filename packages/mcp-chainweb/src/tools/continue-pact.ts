/**
 * @fileoverview chainweb_continue_pact - build and preflight a defpact step.
 *
 * Builds a continuation command (`cmd.payload.cont = { pactId, step,
 * rollback, proof, data }`) for the target chain, simulates it on the node,
 * and returns the unsigned command. It never submits: the caller signs
 * `unsignedTx.hash` outside this server and sends `{ cmd, hash, sigs }` with
 * `chainweb_send`.
 *
 * (Earlier versions also took `sigs` and submitted. That path could not
 * work against a real node: a command embeds its creation time and a nonce,
 * so the second call built a different command with a different hash than
 * the one the caller had signed.)
 *
 * The signer is SCOPED to `signerCapabilities` (default `coin.GAS`), unlike
 * `chainweb_deploy_module`, whose signer must be unscoped.
 *
 * `pactId`, `step` and the target chain come from the `continuation` object
 * that `chainweb_local` and `chainweb_poll` return for the previous step:
 * the next step index is `continuation.step + 1`.
 */

import { z } from 'zod';
import { Pact } from '@kadena/client';
import { McpToolError } from '@pact-community/mcp-shared';
import type { ChainwebClient } from '../client/fetch.js';
import {
  runLocalPreflight,
  extractErrorMessage
} from '../client/preflight.js';
import {
  TxMetaShape,
  clockAheadWarning,
  metaOverrides,
  type TxContinuation,
  type TxEvent
} from '../client/tx.js';

const CHAIN_ID_REGEX = /^(1?[0-9])$/;
const PUBKEY_REGEX = /^[0-9a-fA-F]{64}$/;
const PACT_ID_REGEX = /^[A-Za-z0-9_\-./]{1,256}$/;
const CAP_NAME_REGEX = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,127}$/;

/** 64KB envData cap. */
export const MAX_ENV_DATA_BYTES = 64 * 1024;
/** 2MB proof cap — SPV proofs are typically a few KB. */
export const MAX_PROOF_BYTES = 2 * 1024 * 1024;

export const ContinuePactInputShape = {
  pactId: z
    .string()
    .regex(PACT_ID_REGEX)
    .describe(
      'Defpact id: continuation.pactId from the previous step (the request key of the transaction that started the defpact).'
    ),
  step: z
    .number()
    .int()
    .min(0)
    .max(1024)
    .describe(
      'Index of the step to run: the previous continuation.step + 1 (the same index when rolling back).'
    ),
  rollback: z.boolean().default(false).describe('Run the rollback branch.'),
  targetChainId: z
    .string()
    .regex(CHAIN_ID_REGEX)
    .describe(
      'Chain id where the step executes (0..19): continuation.targetChainId for a cross-chain step, otherwise the chain the defpact started on.'
    ),
  proof: z
    .string()
    .optional()
    .describe(
      'Base64 SPV proof. Required when the continuation spans chains. Fetch via `chainweb_spv_proof`.'
    ),
  envData: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional transaction data for the continuation step.'),
  signerKey: z
    .string()
    .regex(PUBKEY_REGEX)
    .describe("Signer's public key (hex, 64 chars)."),
  signerCapabilities: z
    .array(
      z.object({
        name: z.string().regex(CAP_NAME_REGEX),
        args: z
          .array(z.unknown())
          .default([])
          .describe('Write a decimal as {"decimal":"1.0"}.')
      })
    )
    .min(1)
    .max(16)
    .optional()
    .describe(
      'Capabilities the signature is scoped to. Default: [{ name: "coin.GAS", args: [] }].'
    ),
  gasLimit: z
    .number()
    .int()
    .min(1)
    .max(150_000)
    .default(50_000)
    .describe('Gas limit (≤150_000).'),
  sender: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      'Account that pays for gas on the target chain (default: sender00, which exists on a devnet only).'
    ),
  ...TxMetaShape
};
export const ContinuePactInputSchema = z.object(ContinuePactInputShape);

export interface ContinuePactResult {
  targetChainId: string;
  preflight: {
    ok: boolean;
    gasUsed: number;
    error?: string;
    warnings?: string[];
    events?: TxEvent[];
    /** Defpact state after this step, when further steps remain. */
    continuation?: TxContinuation;
  };
  /**
   * Present iff the preflight passed: sign `hash`, then submit
   * `{ cmd, hash, sigs: [{ sig }] }` with `chainweb_send`.
   */
  unsignedTx?: { cmd: string; hash: string };
}

export interface ContinuePactToolConfig {
  client: ChainwebClient;
  defaultSender?: string;
}

export function createContinuePactTool(config: ContinuePactToolConfig) {
  const defaultSender = config.defaultSender ?? 'sender00';
  return async function continuePact(
    args: unknown
  ): Promise<{ content: ContinuePactResult[] }> {
    const input = ContinuePactInputSchema.parse(args);

    if (input.envData !== undefined) {
      const bytes = Buffer.byteLength(JSON.stringify(input.envData), 'utf-8');
      if (bytes > MAX_ENV_DATA_BYTES) {
        throw new McpToolError(
          'ENV_DATA_TOO_LARGE',
          `envData exceeds ${MAX_ENV_DATA_BYTES} bytes.`,
          false
        );
      }
    }
    if (input.proof !== undefined) {
      if (Buffer.byteLength(input.proof, 'utf-8') > MAX_PROOF_BYTES) {
        throw new McpToolError(
          'PROOF_TOO_LARGE',
          `proof exceeds ${MAX_PROOF_BYTES} bytes.`,
          false
        );
      }
    }

    const caps = input.signerCapabilities ?? [
      { name: 'coin.GAS', args: [] as unknown[] }
    ];

    // Proof is optional for same-chain continuations; required cross-chain.
    let builder = Pact.builder.continuation({
      pactId: input.pactId,
      step: input.step,
      rollback: input.rollback,
      ...(input.proof !== undefined ? { proof: input.proof } : {})
    });

    builder = builder.addSigner(input.signerKey, (withCap) =>
      caps.map((c) => withCap(c.name as never, ...(c.args as never[])))
    );

    builder = builder
      .setMeta({
        chainId: input.targetChainId as never,
        gasLimit: input.gasLimit,
        senderAccount: input.sender ?? defaultSender,
        ...metaOverrides(input)
      })
      .setNetworkId(config.client.networkId);

    if (input.envData) {
      for (const [k, v] of Object.entries(input.envData)) {
        builder = builder.addData(k, v as never);
      }
    }

    const unsigned = builder.createTransaction();
    const pre = await runLocalPreflight(
      config.client,
      input.targetChainId,
      unsigned,
      { preflight: true, signatureVerification: false }
    );

    const clock = clockAheadWarning(unsigned.cmd, pre.blockTimeSec);
    const warnings = clock ? [...pre.warnings, clock] : pre.warnings;

    if (pre.status === 'failure') {
      return {
        content: [
          {
            targetChainId: input.targetChainId,
            preflight: {
              ok: false,
              gasUsed: pre.gasUsed,
              error: extractErrorMessage(pre.result).slice(0, 1000)
            }
          }
        ]
      };
    }

    return {
      content: [
        {
          targetChainId: input.targetChainId,
          preflight: {
            ok: true,
            gasUsed: pre.gasUsed,
            ...(warnings.length > 0 ? { warnings } : {}),
            ...(pre.events.length > 0 ? { events: pre.events } : {}),
            ...(pre.continuation ? { continuation: pre.continuation } : {})
          },
          unsignedTx: { cmd: unsigned.cmd, hash: unsigned.hash }
        }
      ]
    };
  };
}
