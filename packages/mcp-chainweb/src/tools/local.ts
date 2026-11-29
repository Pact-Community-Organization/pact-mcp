/**
 * @fileoverview chainweb_local - local execution of arbitrary Pact.
 *
 * Side-effect-free: executes against the node's local read-only pact service.
 * Returns the Pact result with all JSON-boundary types unwrapped, plus the
 * events the code emitted and, for a defpact, the state the next step needs.
 *
 * Query params on /local:
 *   preflight=false (default)  → evaluate the code only; what a read wants.
 *   preflight=true             → simulate the whole transaction, gas purchase
 *                                included: `sender` must exist and its key
 *                                must be listed in `signers`, or the node
 *                                answers "Failed to buy gas".
 *   signatureVerification=false → signers are named, never signed for.
 *
 * With `returnUnsignedTx` the tool also hands back the exact command it
 * simulated, so the caller can sign it and submit it with `chainweb_send`.
 * That is how any transaction is built — a transfer, a governance call, a
 * deploy with several signers — without this server ever holding a key.
 */

import { z } from 'zod';
import { Pact } from '@kadena/client';
import type { ChainwebClient } from '../client/fetch.js';
import type { PactValue } from '../client/unwrap.js';
import { runLocalPreflight } from '../client/preflight.js';
import {
  TxMetaShape,
  clockAheadWarning,
  metaOverrides,
  type TxContinuation,
  type TxEvent
} from '../client/tx.js';

export const LocalInputShape = {
  chainId: z
    .string()
    .regex(/^\d+$/)
    .describe('Chain id (decimal string, e.g. "0").'),
  code: z
    .string()
    .min(1)
    .describe('Pact code to execute. Nothing is written to the chain.'),
  data: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Optional transaction data, read in Pact with read-msg / read-keyset. A keyset is { "keys": [...], "pred": "keys-all" }.'
    ),
  sender: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      'Sender account in the transaction metadata (default: sender00). Only checked when preflight is true.'
    ),
  signers: z
    .array(
      z.object({
        publicKey: z
          .string()
          .regex(/^[0-9a-fA-F]{64}$/)
          .describe('ED25519 public key hex (64 chars).'),
        capabilities: z
          .array(
            z.object({
              name: z
                .string()
                .min(1)
                .describe('Fully qualified capability, e.g. "coin.TRANSFER".'),
              args: z
                .array(z.unknown())
                .default([])
                .describe(
                  'Capability arguments. Write a decimal as {"decimal":"1.0"}: a bare JSON 1.0 arrives as the integer 1 and the capability will not match.'
                )
            })
          )
          .optional()
      })
    )
    .optional()
    .describe(
      'Optional signer list (public keys + capabilities). Never signed for; lets keyset and capability checks pass in the simulation.'
    ),
  gasLimit: z
    .number()
    .int()
    .positive()
    .max(150_000)
    .optional()
    .describe('Gas limit (≤150_000, the chainweb hard ceiling).'),
  preflight: z
    .boolean()
    .optional()
    .describe(
      'false (default): evaluate the code only — use this for reads. true: simulate the full transaction including the gas purchase; needs an existing sender whose key is in signers.'
    ),
  returnUnsignedTx: z
    .boolean()
    .optional()
    .describe(
      'true: when the simulation succeeds, also return unsignedTx { cmd, hash } — the exact transaction that was simulated. Sign hash with each signer key outside this server, then submit { cmd, hash, sigs } with chainweb_send. Use together with preflight=true.'
    ),
  ...TxMetaShape
};
export const LocalInputSchema = z.object(LocalInputShape);

export interface LocalResult {
  status: 'success' | 'failure';
  /** Unwrapped Pact result value, or unwrapped error object. */
  result: PactValue;
  gasUsed: number;
  /** Events emitted; present when there are any. */
  events?: TxEvent[];
  /** Defpact state after this step; present when the code ran a defpact. */
  continuation?: TxContinuation;
  /** Height of the block the simulation ran against. */
  blockHeight?: number;
  /** Node warnings, and a clock warning for a transaction to be signed. */
  warnings?: string[];
  /** The simulated command, when `returnUnsignedTx` was set and it succeeded. */
  unsignedTx?: { cmd: string; hash: string };
}

export interface LocalToolConfig {
  client: ChainwebClient;
  /** Default sender account used if input.sender is omitted. */
  defaultSender?: string;
}

export function createLocalTool(config: LocalToolConfig) {
  const defaultSender = config.defaultSender ?? 'sender00';
  return async function local(
    args: unknown
  ): Promise<{ content: LocalResult[] }> {
    const input = LocalInputSchema.parse(args);

    // Build an unsigned transaction via @kadena/client.
    let builder = Pact.builder.execution(input.code);
    if (input.data) {
      for (const [k, v] of Object.entries(input.data)) {
        builder = builder.addData(k, v as never);
      }
    }
    if (input.signers && input.signers.length > 0) {
      for (const s of input.signers) {
        if (s.capabilities && s.capabilities.length > 0) {
          builder = builder.addSigner(s.publicKey, (withCap) =>
            s.capabilities!.map((c) =>
              withCap(c.name, ...(c.args as never[]))
            )
          );
        } else {
          builder = builder.addSigner(s.publicKey);
        }
      }
    }
    const chainId = input.chainId;
    const tx = builder
      .setMeta({
        chainId: chainId as never,
        gasLimit: input.gasLimit ?? 150_000,
        senderAccount: input.sender ?? defaultSender,
        ...metaOverrides(input)
      })
      .setNetworkId(config.client.networkId)
      .createTransaction();

    const pre = await runLocalPreflight(config.client, input.chainId, tx, {
      preflight: input.preflight ?? false
    });
    // Only a transaction that is going to be signed and sent has a clock
    // to get wrong; a read is never refused for its creation time.
    const clock = input.returnUnsignedTx
      ? clockAheadWarning(tx.cmd, pre.blockTimeSec)
      : null;
    const warnings = clock ? [...pre.warnings, clock] : pre.warnings;
    return {
      content: [
        {
          status: pre.status,
          result: pre.result,
          gasUsed: pre.gasUsed,
          ...(pre.events.length > 0 ? { events: pre.events } : {}),
          ...(pre.continuation ? { continuation: pre.continuation } : {}),
          ...(pre.blockHeight !== undefined
            ? { blockHeight: pre.blockHeight }
            : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          // A transaction whose simulation failed is not offered for
          // signing.
          ...(input.returnUnsignedTx && pre.status === 'success'
            ? { unsignedTx: { cmd: tx.cmd, hash: tx.hash } }
            : {})
        }
      ]
    };
  };
}
