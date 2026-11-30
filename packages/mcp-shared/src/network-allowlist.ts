/**
 * @fileoverview Network access allowlist for MCP servers
 * @description Implements the pact-mcp security baseline network security controls
 */

import { McpToolError } from './errors.js';

/**
 * Options for createAllowlistedFetch.
 *
 * `additionalAllowedOrigins` is an opt-in extension for in-process test
 * harnesses that need to point the fetch wrapper at an ephemeral-port mock
 * server (e.g. `http://127.0.0.1:{rand}`). Production servers pass only
 * `allowedOrigins`; the extension is supplied programmatically by test code,
 * never from an environment variable.
 */
export interface AllowlistedFetchOptions {
  /** Extra exact-match origins merged with the primary allowlist. */
  additionalAllowedOrigins?: string[];
  /**
   * Time limit for a request that brings no `signal` of its own
   * (default 30 000 ms). Without one, a node that accepts the connection and
   * never answers holds the tool call open for ever.
   */
  timeoutMs?: number;
}

/** Default request time limit. */
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

/**
 * Create allowlisted fetch wrapper
 * 
 * Validates URL.origin against allowlist before making requests.
 * Defends against subdomain attacks (e.g., localhost.evil.com).
 * 
 * @param allowedOrigins List of allowed origins (exact match)
 * @param options Optional extension for programmatic test overrides
 * @returns Fetch-like function with origin validation
 */
export function createAllowlistedFetch(
  allowedOrigins: string[],
  options?: AllowlistedFetchOptions
): typeof fetch {
  const mergedOrigins = options?.additionalAllowedOrigins
    ? [...allowedOrigins, ...options.additionalAllowedOrigins]
    : allowedOrigins;
  return async function allowlistedFetch(
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> {
    let url: URL;

    // Parse URL from various input types
    if (input instanceof URL) {
      url = input;
    } else if (typeof input === 'string') {
      url = new URL(input);
    } else if (input instanceof Request) {
      url = new URL(input.url);
    } else {
      throw new McpToolError(
        'NETWORK_INVALID_INPUT',
        'Invalid fetch input type',
        false
      );
    }

    // Extract origin for exact matching
    const origin = url.origin;

    // Check against allowlist (exact match only)
    if (!mergedOrigins.includes(origin)) {
      throw new McpToolError(
        'NETWORK_ALLOWLIST_VIOLATION',
        `Network request to '${origin}' not allowed. Allowed origins: ${mergedOrigins.join(', ')}`,
        false
      );
    }

    // Origin approved - proceed with request
    const timeoutMs = options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    const signal = init?.signal ?? AbortSignal.timeout(timeoutMs);
    try {
      // `redirect: 'error'`: the origin was checked above, and a redirect
      // would send the request — body included — to an origin that was not.
      return await fetch(input, { ...(init ?? {}), signal, redirect: 'error' });
    } catch (error) {
      const name = (error as { name?: string } | null)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new McpToolError(
          'NETWORK_TIMEOUT',
          `No response from '${origin}' in time (limit ${init?.signal ? 'set by the caller' : `${timeoutMs} ms`}).`,
          true
        );
      }
      throw new McpToolError(
        'NETWORK_REQUEST_FAILED',
        `Network request to '${origin}' failed: ${describeFetchError(error)}`,
        true // Network errors may be retryable
      );
    }
  };
}

/**
 * `fetch` reports every transport failure as "TypeError: fetch failed" and
 * puts the reason (ECONNREFUSED, ENOTFOUND, a TLS error) on `cause`. The
 * reason is what tells a stopped devnet from a wrong host name.
 */
function describeFetchError(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } } | null)?.cause;
  const base = error instanceof Error ? error.message : String(error);
  if (cause?.code) return `${base} (${cause.code})`;
  if (cause?.message) return `${base} (${cause.message})`;
  return base;
}

/**
 * Validate origin against allowlist
 * 
 * Helper function for manual origin checking without making a request.
 * 
 * @param origin Origin to validate (e.g., "https://example.com")
 * @param allowedOrigins List of allowed origins
 * @returns true if origin is allowed
 */
export function validateOrigin(origin: string, allowedOrigins: string[]): boolean {
  return allowedOrigins.includes(origin);
}