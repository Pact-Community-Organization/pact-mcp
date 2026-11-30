/**
 * @fileoverview chainweb_poll - poll /poll endpoint for tx results.
 *
 * Uses /poll (NOT /listen): a proxy in front of a node commonly cuts a
 * request off after 60 s, and /listen holds its connection open until the
 * transaction is mined. /poll is an idempotent "give me anything you have
 * right now" request we call repeatedly until the result appears or the
 * budget runs out.
 *
 * The default budget (45 s) stays under the 60 s request limit most MCP
 * clients apply. A call that outlives the client's limit is discarded by
 * the client, result and all; a call that returns `complete: false` can
 * simply be repeated.
 */

import { z } from 'zod';
import { McpToolError } from '@pact-community/mcp-shared';
import type { ChainwebClient } from '../client/fetch.js';
import { unwrapPactValue, type PactValue } from '../client/unwrap.js';
import {
  summarizeContinuation,
  summarizeEvents,
  type TxContinuation,
  type TxEvent
} from '../client/tx.js';

export const PollInputShape = {
  chainId: z
    .string()
    .regex(/^\d+$/)
    .describe('Chain id (decimal string, e.g. "0").'),
  requestKeys: z
    .array(z.string().min(1))
    .min(1)
    .max(20)
    .describe('Request keys returned by /send.'),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(600_000)
    .optional()
    .describe(
      'How long to keep polling, in ms (default 45000, max 600000). Keep it under your client\'s tool-call time limit — often 60 s — and call again while complete is false.'
    ),
  intervalMs: z
    .number()
    .int()
    .positive()
    .min(250)
    .max(30_000)
    .optional()
    .describe('Delay between /poll calls (default 5000).')
};
export const PollInputSchema = z.object(PollInputShape);

export interface PollResultEntry {
  requestKey: string;
  status: 'success' | 'failure' | 'pending';
  result: PactValue;
  gasUsed: number;
  blockHeight: number;
  blockHash: string;
  /** Block time as ISO-8601 UTC; absent while pending. */
  blockTime?: string;
  /** Events the transaction emitted; present when there are any. */
  events?: TxEvent[];
  /** Defpact state after this step; present when the tx ran a defpact. */
  continuation?: TxContinuation;
}

export interface PollResult {
  results: PollResultEntry[];
  /** True iff all requestKeys yielded a terminal status within timeout. */
  complete: boolean;
}

export interface PollToolConfig {
  client: ChainwebClient;
  /** Override sleep — used by tests to drive polling without real delays. */
  sleep?: (ms: number) => Promise<void>;
}

interface RawPollEntry {
  reqKey?: string;
  txId?: number | null;
  result?: { status?: string; data?: unknown; error?: unknown };
  gas?: number;
  logs?: unknown;
  events?: unknown;
  continuation?: unknown;
  metaData?: {
    blockHeight?: number;
    blockHash?: string;
    blockTime?: number;
    prevBlockHash?: string;
  };
}
type RawPollResponse = Record<string, RawPollEntry>;

const DEFAULT_TIMEOUT = 45_000;
const DEFAULT_INTERVAL = 5_000;
/** Longest a single /poll request may take. */
const REQUEST_LIMIT_MS = 30_000;

export function createPollTool(config: PollToolConfig) {
  const sleep =
    config.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return async function poll(
    args: unknown
  ): Promise<{ content: PollResult[] }> {
    const input = PollInputSchema.parse(args);
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT;
    const intervalMs = input.intervalMs ?? DEFAULT_INTERVAL;

    const path =
      `/chainweb/0.0/${config.client.networkId}/chain/${input.chainId}` +
      `/pact/api/v1/poll`;
    const deadline = Date.now() + timeoutMs;
    const seen = new Map<string, PollResultEntry>();
    // "Not mined yet" and "the node cannot be reached" must not look alike.
    // A transient failure between answers is ridden out; a budget in which
    // the node never answered once ends in that failure, not in `pending`.
    let answered = false;
    let lastFailure: McpToolError | null = null;

    // Sleep between attempts, but never past the deadline: the budget is for
    // the whole call.
    const pause = async (): Promise<void> => {
      const left = deadline - Date.now();
      if (left > 0) await sleep(Math.min(intervalMs, left));
    };

    // At least one attempt, however small the budget: "pending" must mean
    // the node was asked.
    for (let attempt = 0; attempt === 0 || Date.now() < deadline; attempt++) {
      const pending = input.requestKeys.filter((k) => !seen.has(k));
      if (pending.length === 0) break;

      let resp: RawPollResponse | null;
      try {
        resp = await config.client.postJson<RawPollResponse | null>(
          path,
          { requestKeys: pending },
          // One request may not outlive the budget for the whole call.
          {
            signal: AbortSignal.timeout(
              Math.max(1_000, Math.min(REQUEST_LIMIT_MS, deadline - Date.now()))
            )
          }
        );
      } catch (err) {
        if (err instanceof McpToolError && err.retryable) {
          // A 5xx, a timeout, a refused connection: try again while the
          // budget lasts.
          lastFailure = err;
          await pause();
          continue;
        }
        throw err;
      }
      answered = true;

      if (resp && typeof resp === 'object') {
        for (const [key, entry] of Object.entries(resp)) {
          if (seen.has(key)) continue;
          const mapped = mapEntry(key, entry);
          if (mapped) seen.set(key, mapped);
        }
      }

      if (seen.size >= input.requestKeys.length) break;
      await pause();
    }

    if (!answered && lastFailure) throw lastFailure;

    // Fill in pending placeholders for unresolved keys.
    const results: PollResultEntry[] = input.requestKeys.map(
      (k) =>
        seen.get(k) ?? {
          requestKey: k,
          status: 'pending',
          result: null,
          gasUsed: 0,
          blockHeight: -1,
          blockHash: ''
        }
    );
    const complete = results.every((r) => r.status !== 'pending');
    return { content: [{ results, complete }] };
  };
}

function mapEntry(
  requestKey: string,
  raw: RawPollEntry
): PollResultEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const status = raw.result?.status;
  if (status !== 'success' && status !== 'failure') {
    // Some node builds return empty {} for pending keys → treat as not seen.
    return null;
  }
  const blockTimeMicros = raw.metaData?.blockTime;
  const events = summarizeEvents(raw.events);
  const continuation = summarizeContinuation(raw.continuation);
  return {
    requestKey,
    status,
    result: unwrapPactValue(
      (status === 'success' ? raw.result?.data : raw.result?.error) ?? null
    ),
    gasUsed: typeof raw.gas === 'number' ? raw.gas : 0,
    blockHeight: raw.metaData?.blockHeight ?? -1,
    blockHash: raw.metaData?.blockHash ?? '',
    ...isoTime(blockTimeMicros),
    ...(events.length > 0 ? { events } : {}),
    ...(continuation ? { continuation } : {})
  };
}

/** Block time (microseconds) as ISO-8601, or nothing if it is not a date. */
function isoTime(micros: unknown): { blockTime?: string } {
  if (typeof micros !== 'number' || !Number.isFinite(micros)) return {};
  const date = new Date(micros / 1000);
  return Number.isNaN(date.getTime()) ? {} : { blockTime: date.toISOString() };
}
