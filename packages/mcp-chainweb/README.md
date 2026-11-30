# @pact-community/mcp-chainweb

MCP server exposing eleven Chainweb tools for Pact development: read chain
state, simulate, build transactions for external signing, submit and follow
them (devnet-first with read-only public profiles).

**Status:** devnet default, `testnet06`/`mainnet` read-only

## Tools

| Name | Purpose | Changes a chain |
|---|---|---|
| `chainweb_info` | Network id, node version, chain ids, latest block height per chain. Fails if the node is on another network than configured | no |
| `chainweb_chain_time` | Latest block of a chain: creation time (Unix seconds), height, hash | no |
| `chainweb_local` | Run Pact code on the node: read state, call a function, simulate a transaction. Returns the result, gas, events and defpact state | no |
| `chainweb_read_table` | Read one table row by key. A missing key is `keyFound: false`, not an error | no |
| `chainweb_keys` | List the row keys of a table, up to `limit` | no |
| `chainweb_principal_namespace` | The principal namespace (`n_<40 hex>`) a keyset owns | no |
| `chainweb_deploy_module` | Build and simulate a module deploy; returns the unsigned transaction | no |
| `chainweb_continue_pact` | Build and simulate the next step of a defpact; returns the unsigned transaction | no |
| `chainweb_spv_proof` | Fetch the SPV proof for a cross-chain step (`ready: false` until it exists) | no |
| `chainweb_send` | Submit a signed transaction, after simulating it | **yes** |
| `chainweb_poll` | Wait for submitted transactions and return their results, events and defpact state | no |

### Changing the chain: build, sign, send

The server **never** holds a key and never signs.

1. **Build and simulate.** `chainweb_local` with `preflight: true` and
   `returnUnsignedTx: true` builds any transaction; `chainweb_deploy_module`
   and `chainweb_continue_pact` build the two common special cases. Each
   returns `unsignedTx: { cmd, hash }` — the exact transaction that was
   simulated — together with the gas it used and the events it emitted.
2. **Sign** `hash` outside the server (a hardware wallet, a wallet app,
   `@kadena/client`).
3. **Send** `{ cmd, hash, sigs: [{ sig }] }` with `chainweb_send`. It
   simulates once more with signature verification and refuses to submit a
   transaction that would fail, or one built for another network or chain.
4. **Poll** the returned `requestKey` with `chainweb_poll`.

A transaction embeds its creation time and a nonce, so two builds are two
different transactions: a signature is only valid for the `cmd` it was made
for. (Up to 0.3.x the build tools also accepted `sigs` and rebuilt the
transaction before submitting it, which no node could accept. That parameter
is gone; `chainweb_send` is the only way to submit.)

Things worth knowing when building:

- **Gas payer.** A `preflight: true` simulation buys gas, so `sender` must be
  an existing account whose key is among the signers. The default `sender00`
  exists on a devnet only.
- **Decimals.** In signer capabilities and transaction data write a decimal
  as `{"decimal": "1.0"}`. A bare JSON `1.0` arrives as the integer `1`, and
  a capability such as `coin.TRANSFER` will not match.
- **Clock.** A node refuses a transaction created too far in its future. The
  build tools warn when `creationTime` is more than a minute ahead of the
  chain's latest block; pass `creationTime` from `chainweb_chain_time` on a
  machine whose clock runs ahead, or on a devnet that produces blocks slowly.
- **Time to sign.** `ttl` (default 900 s) is how long the transaction stays
  valid; raise it when signing takes time.
- **Several signers, or a separate gas payer.** `chainweb_deploy_module`
  builds a deploy with one signer that signs without capabilities, which is
  what module governance checks require. For anything else, build the same
  transaction with `chainweb_local` and its `signers` list.
- **Defpacts.** A result carries `continuation: { pactId, step, stepCount,
  targetChainId?, yield? }`. The next `chainweb_continue_pact` takes that
  `pactId`, `step + 1`, and — for a cross-chain step — `targetChainId` and
  the proof from `chainweb_spv_proof`.

For the `testnet06` and `mainnet` profiles the server neither builds nor
submits: `chainweb_send`, `chainweb_deploy_module`, `chainweb_continue_pact`
and `chainweb_local` with `returnUnsignedTx` answer `PROFILE_WRITE_BLOCKED`.
Reading and plain simulation work on every profile.

### Results

- Pact values are plain JSON. Integers are numbers (strings beyond 2^53),
  decimals are numbers, or strings when a number would lose precision; an
  integer `1` and a decimal `1.0` therefore look the same.
- Events are `{ name: "coin.TRANSFER", params: [...] }`.
- Every result passes through the prompt-injection sanitizer — values and
  object keys, successes and refusals. Text read from a chain is written by
  whoever put it there. A result from which something was stripped carries
  `sanitized: true`, so it is known not to be byte-exact.
- `unsignedTx` is the one exception, and is always byte-exact: its `hash`
  commits to its `cmd`, so nothing may be removed from what you are asked to
  sign. It is your own arguments, serialized. A transaction whose simulation
  failed is not returned for signing.
- A refusal is `{ "error": { "code", "message", "retryable" } }` with
  `isError` set, e.g. `PROFILE_WRITE_BLOCKED`, `PREFLIGHT_FAILED`,
  `TX_CHAIN_MISMATCH`, `NETWORK_TIMEOUT`. Arguments that do not match a
  tool's schema never reach the tool: the MCP layer answers them, also with
  `isError` set, as plain text beginning
  `MCP error -32602: Input validation error`.
- `chainweb_keys` asks the node to walk the whole table and returns the
  first `limit` keys. On a table with a long history that can take a node
  many seconds (measured: 11–13 s for the first listing of
  `coin.coin-table` on a devnet 1.5 million blocks old, 0.4 s for the
  next), and the node is busy meanwhile. Prefer `chainweb_read_table` when
  you know the key.
- `chainweb_poll` waits 45 s by default, under the 60 s most MCP clients
  allow a tool call. `complete: false` means some transactions are still
  pending: call again.

## Configuration

| Variable | Default | Required | Description |
|---|---|---|---|
| `PACT_COMMUNITY_WORKSPACE_ROOT` | — | | Not used by this server (it touches no files); accepted so it can share a configuration block with `mcp-pact` |
| `PACT_COMMUNITY_CHAINWEB_MODE` | — | ✅ | Must be one of `devnet`, `testnet06`, `mainnet` and match `PACT_COMMUNITY_CHAINWEB_PROFILE` |
| `PACT_COMMUNITY_CHAINWEB_PROFILE` | `devnet` | | Explicit network profile: `devnet`, `testnet06`, `mainnet` |
| `PACT_COMMUNITY_CHAINWEB_BASE_URL` | profile default | | Node to talk to; its origin must be allowed for the profile (below) |
| `PACT_COMMUNITY_CHAINWEB_NETWORK_ID` | profile default | | Strictly validated against node `/info` |
| `PACT_COMMUNITY_TOOLS_LOCKFILE` | packaged `tools.lock.json` | | Override the tool-schema drift lockfile |

Which nodes each profile may reach (not configurable beyond this):
- `devnet`: any plain-HTTP origin on this machine — `http://localhost:<port>`,
  `http://127.0.0.1:<port>`, `http://[::1]:<port>`. Default
  `http://localhost:8081`. A devnet's network id is often not `development`:
  set `PACT_COMMUNITY_CHAINWEB_NETWORK_ID` to what its `/info` reports. The
  `devnet` profile refuses a public network id (`mainnet…`, `testnet…`), so
  it cannot be turned into a way of submitting to a public network through
  a local port.
- `testnet06`: `https://api.testnet.chainweb-community.org`
- `mainnet`: `https://api.chainweb-community.org`

## MCP Client Configuration

The server runs via `npx` — no install step required:

```json
{
  "mcpServers": {
    "chainweb": {
      "command": "npx",
      "args": ["-y", "@pact-community/mcp-chainweb"],
      "env": {
        "PACT_COMMUNITY_WORKSPACE_ROOT": "/path/to/your/project",
        "PACT_COMMUNITY_CHAINWEB_MODE": "devnet",
        "PACT_COMMUNITY_CHAINWEB_PROFILE": "devnet",
        "PACT_COMMUNITY_CHAINWEB_BASE_URL": "http://localhost:8081",
        "PACT_COMMUNITY_CHAINWEB_NETWORK_ID": "development"
      }
    }
  }
}
```

Profiles:

- `devnet` (default) reads, builds and submits.
- `testnet06` and `mainnet` are read-only: they read and simulate, and
  answer `PROFILE_WRITE_BLOCKED` to anything that builds or submits a
  transaction.

## Boundary behaviour

- Pact JSON types (`{int:N}`, `{decimal:"N.M"}`, `{time:"..."}`) are
  recursively unwrapped before returning. A wrapper is recognised by its key
  and a scalar payload, so an ordinary object with a single field named
  `time`, `int` or `decimal` keeps its structure.
- `creationTime` from the block header endpoint is converted from
  microseconds to seconds.
- The block header endpoint always includes
  `Accept: application/json;blockheader-encoding=object`.
- Every request has a 30 s time limit; a node that does not answer yields
  `NETWORK_TIMEOUT`, and a refused connection names its cause. Redirects are
  never followed.
- `chainweb_poll` reports `pending` only when the node answered and has no
  result yet. A node that cannot be reached for the whole wait is an error.

## Testing

```bash
pnpm --filter @pact-community/mcp-chainweb test -- --coverage
```

The unit suites talk to a mock node that answers in shapes recorded from
real nodes and verifies signatures as a node does. To check the tools
against a live devnet — a transfer, a module deploy and a cross-chain
transfer, built, signed, sent and polled through the built binary:

```bash
pnpm build
PACT_COMMUNITY_ENABLE_DEVNET_E2E=true \
PACT_COMMUNITY_CHAINWEB_BASE_URL=http://localhost:8080 \
PACT_COMMUNITY_CHAINWEB_NETWORK_ID=development \
PACT_COMMUNITY_DEVNET_E2E_SENDER=sender00 \
PACT_COMMUNITY_DEVNET_E2E_PUBLIC_KEY=<devnet public key> \
PACT_COMMUNITY_DEVNET_E2E_SECRET_KEY=<devnet secret key> \
pnpm test:e2e:devnet
```

Without the three key variables only the read path runs. The key signs
inside the test process, never inside the server; use a devnet account.

See `SECURITY.md` for the threat model.
