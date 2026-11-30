/**
 * @fileoverview Pieces every transaction-shaped tool shares: the metadata a
 * caller may set, and the parts of a command result — events and defpact
 * state — that a node returns beside the value.
 *
 * Shapes measured on chainweb-node 3.2 (mainnet01) and 3.2.1 (devnet).
 */

import { z } from 'zod';
import { McpToolError } from '@pact-community/mcp-shared';
import { unwrapPactValue, type PactValue } from './unwrap.js';

/** Chainweb refuses a transaction whose TTL exceeds two days. */
export const MAX_TTL_SECONDS = 172_800;

/**
 * Optional transaction metadata, spread into the input shape of every tool
 * that builds a transaction.
 */
export const TxMetaShape = {
  gasPrice: z
    .number()
    .positive()
    .max(1)
    .optional()
    .describe('Gas price in KDA per unit of gas (default 0.0000001).'),
  ttl: z
    .number()
    .int()
    .min(60)
    .max(MAX_TTL_SECONDS)
    .optional()
    .describe(
      'Seconds the transaction stays valid after creationTime (default 900). Raise it when signing takes time, e.g. on a hardware wallet.'
    ),
  creationTime: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Creation time in Unix seconds (default: this machine\'s clock). A node rejects a transaction created in its future, so on a machine whose clock runs ahead pass the chain time from chainweb_chain_time instead.'
    )
};

export interface TxMetaInput {
  gasPrice?: number | undefined;
  ttl?: number | undefined;
  creationTime?: number | undefined;
}

export const DEFAULT_GAS_PRICE = 1e-7;

/** The optional meta fields a caller set, in the form the builder takes. */
export function metaOverrides(input: TxMetaInput): {
  gasPrice: number;
  ttl?: number;
  creationTime?: number;
} {
  return {
    gasPrice: input.gasPrice ?? DEFAULT_GAS_PRICE,
    ...(input.ttl !== undefined ? { ttl: input.ttl } : {}),
    ...(input.creationTime !== undefined
      ? { creationTime: input.creationTime }
      : {})
  };
}

/** One emitted event, e.g. `{ name: "coin.TRANSFER", params: [...] }`. */
export interface TxEvent {
  /** Fully qualified: `[namespace.]module.EVENT`. */
  name: string;
  params: PactValue;
}

export function summarizeEvents(raw: unknown): TxEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: TxEvent[] = [];
  for (const e of raw) {
    if (!e || typeof e !== 'object') continue;
    const ev = e as {
      name?: unknown;
      params?: unknown;
      module?: { namespace?: unknown; name?: unknown };
    };
    const ns = typeof ev.module?.namespace === 'string' ? `${ev.module.namespace}.` : '';
    const mod = typeof ev.module?.name === 'string' ? `${ev.module.name}.` : '';
    out.push({
      name: `${ns}${mod}${String(ev.name ?? '')}`,
      params: unwrapPactValue(ev.params ?? [])
    });
  }
  return out;
}

/**
 * State of a defpact after a step. `pactId`, `step` and — for a cross-chain
 * step — `targetChainId` are what the next `chainweb_continue_pact` needs.
 */
export interface TxContinuation {
  pactId: string;
  /** Index of the step that just ran. */
  step: number;
  stepCount: number;
  stepHasRollback: boolean;
  /** Chain the next step must run on, when this step yielded cross-chain. */
  targetChainId?: string;
  /** Data yielded to the next step, if any. */
  yield?: PactValue;
}

export function summarizeContinuation(raw: unknown): TxContinuation | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as {
    pactId?: unknown;
    step?: unknown;
    stepCount?: unknown;
    stepHasRollback?: unknown;
    yield?: { data?: unknown; provenance?: { targetChainId?: unknown } } | null;
  };
  if (typeof c.pactId !== 'string') return null;
  const target = c.yield?.provenance?.targetChainId;
  return {
    pactId: c.pactId,
    step: typeof c.step === 'number' ? c.step : 0,
    stepCount: typeof c.stepCount === 'number' ? c.stepCount : 0,
    stepHasRollback: c.stepHasRollback === true,
    ...(typeof target === 'string' ? { targetChainId: target } : {}),
    ...(c.yield && c.yield.data !== undefined
      ? { yield: unwrapPactValue(c.yield.data) }
      : {})
  };
}

/**
 * The network and chain a serialized command was built for.
 * Throws `INVALID_TX` when `cmd` is not a Pact command.
 */
export function readCommandTarget(cmd: string): {
  networkId: string | null;
  chainId: string | null;
} {
  let parsed: { networkId?: unknown; meta?: { chainId?: unknown } };
  try {
    parsed = JSON.parse(cmd) as typeof parsed;
  } catch {
    throw new McpToolError(
      'INVALID_TX',
      'signedTx.cmd is not valid JSON; pass the cmd string exactly as it was signed.',
      false
    );
  }
  return {
    networkId: typeof parsed?.networkId === 'string' ? parsed.networkId : null,
    chainId:
      typeof parsed?.meta?.chainId === 'string' ? parsed.meta.chainId : null
  };
}

/** Seconds a creation time may run ahead of the latest block unremarked. */
export const CLOCK_AHEAD_WARN_SECONDS = 60;

/**
 * A warning for a transaction whose creation time is well ahead of the
 * chain's latest block, or null.
 *
 * A node refuses such a transaction at /send ("Transaction creation time
 * too far in the future") although its simulation passed, because /local
 * does not apply that check. It happens when this machine's clock runs
 * ahead, and on a devnet whose chain has stopped producing blocks. Saying
 * so when the transaction is built saves a signature on one that cannot be
 * sent.
 */
export function clockAheadWarning(
  cmd: string,
  blockTimeSec: number | undefined
): string | null {
  if (blockTimeSec === undefined) return null;
  let creationTime: unknown;
  try {
    creationTime = (JSON.parse(cmd) as { meta?: { creationTime?: unknown } })
      .meta?.creationTime;
  } catch {
    return null;
  }
  if (typeof creationTime !== 'number') return null;
  const ahead = creationTime - blockTimeSec;
  if (ahead <= CLOCK_AHEAD_WARN_SECONDS) return null;
  return `creationTime is ${ahead} s ahead of the chain's latest block. A node refuses a transaction created too far in its future, so chainweb_send may reject this one. Rebuild it with creationTime set to creationTimeSec from chainweb_chain_time. (If the gap keeps growing, the chain has stopped producing blocks.)`;
}
