# Security — @pact-community/mcp-chainweb

## Threat model

The server is a privileged bridge between an LLM agent and a Kadena
Chainweb HTTP node. Neither the agent nor the data a chain returns can be
trusted. A devnet node is disposable; a public network is not, which is why
the public profiles are read-only.

### Controls

1. **Profile-gated runtime.** `PACT_COMMUNITY_CHAINWEB_MODE` and
   `PACT_COMMUNITY_CHAINWEB_PROFILE` must both be one of
   `devnet` / `testnet06` / `mainnet`, and must match each other.
   Invalid or mismatched values exit 13 at startup.
2. **Origin allowlist.** `PACT_COMMUNITY_CHAINWEB_BASE_URL` must name an
   origin allowed for the selected profile.
   - `devnet`: a plain-HTTP origin on this machine, on any port —
     `http://localhost`, `http://127.0.0.1` or `http://[::1]`. A devnet
     listens wherever its compose file puts it. The origin is named by the
     operator in the server's configuration; no tool takes a URL, so a model
     cannot steer it, and only the one configured origin is added.
   - `testnet06`: `https://api.testnet.chainweb-community.org`
   - `mainnet`: `https://api.chainweb-community.org`
   Checked at startup and re-checked on every `fetch()` call. Redirects are
   never followed. Because a local port can forward anywhere, the `devnet`
   profile also refuses a public network id (`mainnet…`, `testnet…`): a
   transaction carries its network id and a node accepts only its own, so a
   devnet-profile server cannot produce one a public network would take.
3. **Network ID strict match.** `chainweb_info` refuses to return data
   if the node's network id differs from the configured one.
4. **Preflight guard on send.** `chainweb_send` runs a full
   `/local?preflight=true` with signature verification first. If it does
   not return `status: 'success'`, `/send` is never invoked. A transaction
   built for another network or chain is refused before any request.
5. **Never holds a key.** The build tools return an unsigned
   `{cmd, hash}`; `chainweb_send` takes a transaction signed elsewhere.
   No tool accepts a private key, and the build tools accept no signature.
6. **Public-profile write blocking.** On `testnet06` and `mainnet` the
   server neither builds nor submits: `chainweb_send`,
   `chainweb_deploy_module`, `chainweb_continue_pact`, and `chainweb_local`
   with `returnUnsignedTx`, answer `PROFILE_WRITE_BLOCKED` without
   contacting the node.
7. **Output sanitizing.** Every string in every result — a successful read
   as much as an error — passes through the mcp-shared prompt-injection
   sanitizer before it is returned: chain data is written by whoever put it
   there. A result that was changed by it carries `sanitized: true`. The
   one field left untouched is `unsignedTx`: its hash commits to its `cmd`,
   so removing anything from it would show the caller a different
   transaction than the one they are asked to sign.
8. **Environment.** The server reads only its documented variables and
   starts no child process, so nothing in its environment is forwarded
   anywhere. Other variables are ignored, and are not written to the audit
   log.
9. **Audit log.** Every tool call records `{tool, inputHash, exitStatus,
   durationMs}`, where `inputHash` is a SHA-256 of the arguments — never
   the arguments or any part of them.
10. **Tool-schema drift.** The server verifies `tools.lock.json` at
    startup and refuses to start if a tool schema has changed.
11. **Request time limit.** Every request to the node is abandoned after
    30 s, so an unresponsive node cannot hold a tool call open.

This server reads and writes no files. `PACT_COMMUNITY_WORKSPACE_ROOT` is
accepted so that it can share a configuration block with
`@pact-community/mcp-pact`, and is not used.

### Test-only escape hatch

`PACT_COMMUNITY_TEST_ALLOW_ORIGINS` is honored **only** when
`NODE_ENV === 'test'`. It extends the fetch allowlist to additional
origins so the integration test can target an in-process mock chainweb
bound to `127.0.0.1:{ephemeral}`. In production (`NODE_ENV !== 'test'`)
the variable is silently discarded.

## Out of scope

- Public profile writes. `testnet06` and `mainnet` are intentionally read-only.
- Key management. Use the Ledger signer or `@kadena/client` to sign.
- Orchestrating a multi-step flow. The caller composes the steps; each
  result carries what the next step needs (`continuation`).

## Reporting

Private security reports: contact the Pact Community maintainers.
