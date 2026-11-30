/**
 * @fileoverview chainweb_deploy_module - build and preflight a module deploy.
 *
 * The tool builds the deploy transaction, simulates it on the node, and
 * returns the unsigned command. It never submits: the caller signs
 * `unsignedTx.hash` outside this server and sends `{ cmd, hash, sigs }` with
 * `chainweb_send`.
 *
 * (Earlier versions also took `sigs` and submitted. That path could not
 * work against a real node: a command embeds its creation time and a nonce,
 * so the second call built a different command with a different hash than
 * the one the caller had signed.)
 *
 * Guarded by construction:
 *
 *   1. The signer is UNSCOPED — `.addSigner(publicKey)` with no capability
 *      list. A module's governance is checked with `enforce-keyset` /
 *      `enforce-guard`, which a signature scoped to capabilities does not
 *      satisfy. A deploy that needs several signers, or a separate gas
 *      payer, is built with `chainweb_local` (`signers`, `preflight`,
 *      `returnUnsignedTx`) instead.
 *
 *   2. `createTableCalls` are appended to the module code inside the SAME
 *      transaction. A separate `(create-table ...)` transaction fails with
 *      "Module admin is necessary for operation".
 *
 *   3. Module code size ≤512KB. Typical Pact modules are <50KB; the cap
 *      catches accidental blob submission.
 *
 *   4. This server NEVER accepts private keys or signatures here.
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
  type TxEvent
} from '../client/tx.js';

const CHAIN_ID_REGEX = /^(1?[0-9])$/;
const PUBKEY_REGEX = /^[0-9a-fA-F]{64}$/;

/** 512KB hard cap on the combined module code + create-table calls. */
export const MAX_MODULE_CODE_BYTES = 512 * 1024;
/** 64KB envData cap (same rationale as continue_pact). */
export const MAX_ENV_DATA_BYTES = 64 * 1024;

export const DeployModuleInputShape = {
  chainId: z.string().regex(CHAIN_ID_REGEX).describe('Chain id 0..19.'),
  module: z
    .object({
      code: z
        .string()
        .min(1)
        .describe(
          'Pact source to deploy, including any (namespace ...) and (define-keyset ...) forms it needs.'
        )
    })
    .describe('Pact module to deploy.'),
  envData: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Optional transaction data read by the code, e.g. { "ns": "free", "admin-keyset": { "keys": [...], "pred": "keys-all" } }.'
    ),
  signerKey: z
    .string()
    .regex(PUBKEY_REGEX)
    .describe(
      "Signer's public key (hex, 64 chars). Signs without a capability list, which module governance requires."
    ),
  gasLimit: z
    .number()
    .int()
    .min(1)
    .max(150_000)
    .default(50_000)
    .describe('Gas limit (≤150_000).'),
  createTableCalls: z
    .array(z.string().min(1).max(1024))
    .max(64)
    .optional()
    .describe(
      'Optional `(create-table ...)` expressions appended to the module in the SAME tx. A separate tx for create-table fails with "Module admin is necessary for operation".'
    ),
  sender: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      'Account that pays for gas (default: sender00, which exists on a devnet only). It must exist on the chain and be controlled by signerKey.'
    ),
  ...TxMetaShape
};
export const DeployModuleInputSchema = z.object(DeployModuleInputShape);

export interface DeployModuleResult {
  chainId: string;
  preflight: {
    ok: boolean;
    gasUsed: number;
    error?: string;
    warnings?: string[];
    events?: TxEvent[];
  };
  /**
   * Present iff the preflight passed: sign `hash`, then submit
   * `{ cmd, hash, sigs: [{ sig }] }` with `chainweb_send`.
   */
  unsignedTx?: { cmd: string; hash: string };
}

export interface DeployModuleToolConfig {
  client: ChainwebClient;
  defaultSender?: string;
}

export function createDeployModuleTool(config: DeployModuleToolConfig) {
  const defaultSender = config.defaultSender ?? 'sender00';
  return async function deployModule(
    args: unknown
  ): Promise<{ content: DeployModuleResult[] }> {
    const input = DeployModuleInputSchema.parse(args);

    // Compose final code: module + create-table calls (same tx).
    const code = [input.module.code, ...(input.createTableCalls ?? [])].join('\n');

    if (Buffer.byteLength(code, 'utf-8') > MAX_MODULE_CODE_BYTES) {
      throw new McpToolError(
        'MODULE_CODE_TOO_LARGE',
        `Module code (+ create-table calls) exceeds ${MAX_MODULE_CODE_BYTES} bytes.`,
        false
      );
    }

    if (input.envData !== undefined) {
      const envDataBytes = Buffer.byteLength(
        JSON.stringify(input.envData),
        'utf-8'
      );
      if (envDataBytes > MAX_ENV_DATA_BYTES) {
        throw new McpToolError(
          'ENV_DATA_TOO_LARGE',
          `envData exceeds ${MAX_ENV_DATA_BYTES} bytes.`,
          false
        );
      }
    }

    // UNSCOPED signer — do NOT add a capability callback here.
    let builder = Pact.builder
      .execution(code)
      .addSigner(input.signerKey)
      .setMeta({
        chainId: input.chainId as never,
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
    const pre = await runLocalPreflight(config.client, input.chainId, unsigned, {
      preflight: true,
      signatureVerification: false
    });

    const clock = clockAheadWarning(unsigned.cmd, pre.blockTimeSec);
    const warnings = clock ? [...pre.warnings, clock] : pre.warnings;

    if (pre.status === 'failure') {
      return {
        content: [
          {
            chainId: input.chainId,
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
          chainId: input.chainId,
          preflight: {
            ok: true,
            gasUsed: pre.gasUsed,
            ...(warnings.length > 0 ? { warnings } : {}),
            ...(pre.events.length > 0 ? { events: pre.events } : {})
          },
          unsignedTx: { cmd: unsigned.cmd, hash: unsigned.hash }
        }
      ]
    };
  };
}
