# Changelog

All notable changes to Pact Community MCP servers will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- The MCP registry listing is published by a workflow (`mcp-registry`) after
  each release, with the repository's own GitHub Actions identity. The
  registry no longer accepts an organisation's servers from an interactive
  login, so the listing had stayed at 0.2.x while npm moved on.

## [0.4.0] - 2026-11-30

`mcp-pact` 0.4.0 · `mcp-chainweb` 0.4.0 · `mcp-shared` 1.2.0

This round started from one question: do the tools work on real input? Each
was run against the real pact binary (5.3, 5.4, 5.4.1), mainnet01, and a
chainweb-node 3.2.1 devnet. What follows is what that found.

### Found on real projects, before release — `mcp-pact`
The packed 0.4.0 was installed in a clean directory and run over 113 real
`.repl` suites and 72 real modules. This is what came out of that.
- `pact_gas_estimate` found **no readings in any real gas suite**. The two
  printed shapes it knew were its own; suites print
  `(print (format "GAS claim: {}" [(env-gas)]))`, bind the reading in a
  `let` first, add the budget (`"…: {} of 150000"`), or print a list. A
  printed reading is now read from the source: pact reports where a
  printed line came from, and when the source there is a plain-ASCII
  `(print (format "…" [...]))` printing one line, a `{}` whose expression
  is `(env-gas)` is the reading, wherever it stands on the line. One value that is not a
  literal, on a line the file labels `gas`, is reported as `derived` — a
  name bound by a `let` included: names are not followed back. Any other
  line that mentions gas is returned as text in `otherGasLines` and never
  turned into a number. (Three other rules were tried first and dropped:
  two read the wording and could take a limit or a step counter for the
  reading; one followed a name to its `let` and vouched for a lambda
  parameter of the same name.)
- Positions pact reports are columns in characters; they were used as
  UTF-16 offsets, so a character outside the Basic Multilingual Plane
  earlier on a line moved every later reading on it to the wrong form.
- `pact_gas_estimate` lists at most 500 readings (`measurementsTruncated`,
  `measurementCount`); the maximum, the sum and `overLimit` cover every
  reading looked up. A result that could not look a reading up — more
  than 5,000 places one could come from, or output from a file that cannot
  be read — says its numbers are incomplete (`positionLimitHit`,
  `unreadSources`). A file printing several hundred thousand readings made the tool
  fail with a stack overflow.
- A reading that is only compared and never printed cannot be reported;
  when a file yields no reading at all, the warning says so.
- The interpreter error of a file that failed to load was returned as
  `error`, the same key as the refusal object `{ error: { code, … } }`. A
  caller checking for `error` could not tell a refused call from a suite
  that is meant to fail. It is now `interpreterError` in `pact_repl_run`,
  `pact_repl_run_many` and `pact_gas_estimate`; in a batch, a file whose
  run itself failed (pact not started, or stopped at the time limit)
  carries `runError`.
- `UNREADABLE_CHARACTER` says how many such characters the file holds. It
  is still one finding per file.

### Fixed — `mcp-pact`
- `pact_repl_run` reported **no expectations and no failures**, ever. Pact 5
  prints nothing for a passing `expect` unless run with `--trace`, and prints
  failures as `FAILURE:`, which the parser's `\bFAIL\b` never matched. The
  result was right only because of the exit code. The file is now run with
  `--trace` and the result carries `expectations: { total, passed, failed }`
  and `failures: [{ file, line, message }]` (1-based lines).
- `pact_gas_estimate` found **no measurements** in real output: pact prints a
  printed string with its quotes, which none of the patterns allowed, and a
  bare `(env-gas)` prints nothing without `--trace`. A reading is now any
  top-level `(env-gas)`, labelled with the call it measured, including
  readings in loaded files; an integer that is not the value of `(env-gas)`
  is not counted.
- `pact_module_scan` reported traps written in **comments and docstrings**,
  and counted `(+ [1 2] [3 4])` as four arguments. Rules now run on source
  with comments and string contents blanked.
- `pact_module_scan` flagged `(update-balance ...)` inside `try` as the DML
  `update`.
- `pact_interface_diff` compared whole forms, so **any body or docstring
  edit was a "breaking change"**, and a change past the first 240 characters
  of a form was not seen at all. It now compares declarations only and
  reports body-only changes separately (`implementationChanged`).
- A workspace under a directory whose name contains `(`, `[`, `~`, … could
  not run anything (`Argument contains shell metacharacters`). pact is now
  given the workspace-relative path, which also keeps the machine's absolute
  paths out of every result.

### Changed — `mcp-pact`
- **BREAKING** result shapes: `pact_repl_run` (`expectations` is now counts;
  `failures` are objects; `gasUsed` and `stderr` are gone, `error` and
  `warnings` are new), `pact_repl_run_many` (per-file counts and failures
  instead of raw stdout; `summary.notRun` and `summary.expectations`),
  `pact_gas_estimate` (`maxGas`, `overLimit`, per-reading `file`/`line`),
  `pact_interface_diff` (`unchanged` list → `unchangedCount`;
  `implementationChanged`).
- **BREAKING** `pact_module_scan`: `NON_BINARY_PLUS` is now
  `NON_BINARY_OPERATOR` and covers `+ - * / and or`. `ENFORCE_DB_READ` is
  `medium`, not `critical`: it is allowed on KDA-CE chainweb-node 3.1+ and
  the old message ("will fail on chainweb") was wrong there. A scan with only
  such findings is no longer an error result.
- `pact_module_scan` asks pact itself about native shadowing
  (`pact --check-shadowing`), which knows every native, and falls back to the
  old nine-name list without a binary (`shadowCheck`). A binding named like a
  REPL-only native (`expect`, `print`, …) is reported as `medium`: pact 5.4
  loads such a module, and on mainnet01 `(let ((expect 1)) expect)` evaluates
  while `(let ((take 1)) take)` does not (both measured).
- A file pact cannot parse fails the scan (`parseError`).
- A `.repl` file that runs no expectations succeeds with a warning.
- Large output is reduced to what the file printed; `verbose: true` returns
  the full trace.

- `pact_module_scan` could be stalled by a file: several rules re-walked
  the source for every match (2 MB of `(+ ` cost on the order of 10¹¹
  steps). The rules now read each form's top level through a bracket table
  and are linear. The gas parser no longer runs backtracking patterns over
  what a file prints.
- `pact_module_scan` missed `(defcap GOV:bool () true)` and
  `(enforce (= x (pact-id)) …)`.
- `pact_module_scan` and `pact_interface_diff` read a continued string
  (backslash, whitespace, backslash) differently from Pact, so code after a
  continued docstring was taken for text and not scanned. Forms are no
  longer split on whitespace alone — a bracket, a quote or a tick ends a
  token, and a number ends where the next begins — so `(defcap GOV() true)`,
  `(and(a)(b)(c))`, `(+ 'a 'b 'c)`, `(+ 1-1 2)` and a governance name such
  as `_GOV` or `GOV!` are read correctly, and unclosed brackets of one kind
  no longer hide the form around them.
- A scan returns at most 200 findings (`trapsTruncated`, with the full count
  in `trapCount`); a run lists at most 100 failures, with the full count in
  `expectations.failed`.
- `pact_interface_diff` did not see a change of keyset governance
  (`(module m "ks1"` → `"ks2"`).
- An error that was not raised on purpose reached the client as raw text.
  Every failure is now `{ error: { code, message, retryable } }`, sanitized.

### Added — `mcp-pact`
- `pact_module_scan`: `UNREADABLE_CHARACTER` — a file holding a character
  outside Latin-1 fails the scan. The scanner vouches only for source it is
  certain to read exactly as the interpreter does.
- `pact_module_scan`: `GOVERNANCE_ALWAYS_TRUE`, `DEPRECATED_GUARD`.
- `pact_interface_diff`: `defconst`, and `interface` files.
- `timeoutMs` on `pact_repl_run`, `pact_repl_run_many`, `pact_gas_estimate`.

### Fixed — `mcp-chainweb`
- **A single-field object named `time`, `int` or `decimal` was destroyed**:
  `{"time": (time "...")}` came back as the string `"[object Object]"`
  (measured on mainnet01). A type wrapper is now recognised by its key *and* a
  scalar payload.
- `chainweb_deploy_module` and `chainweb_continue_pact` could **never submit
  to a real node**. With `sigs` they rebuilt the transaction — new creation
  time, new nonce, new hash — so the caller's signature was for a different
  transaction. The mock accepted any signature, so the tests passed.
- `chainweb_spv_proof` treated a node's ordinary "not yet" answer
  (`SPV target not reachable … Chainweb instance is too young`) as an error.
  It is now `ready: false`.
- Results **dropped events and defpact state**. `chainweb_local` and
  `chainweb_poll` now return `events` and `continuation` (`pactId`, `step`,
  `stepCount`, `targetChainId`, `yield`) — without the latter a cross-chain
  transfer could not be continued from the tool's own output.
- **Only failures were sanitized.** A successful read — the channel an
  attacker actually controls — reached the model untouched. Every result is
  now sanitized, object keys included, and one that was altered carries
  `sanitized: true`. `unsignedTx` is exempt and always byte-exact: its hash
  commits to its `cmd`.
- A devnet on any port other than 8081–8083 could not be used at all. The
  `devnet` profile now accepts any plain-HTTP origin on this machine.
- A node that accepted a connection and never answered held the tool call
  open for ever. Requests now time out after 30 s (`NETWORK_TIMEOUT`), and a
  refused connection names its cause instead of `fetch failed`.
- `chainweb_info` listed chain ids in the node's arbitrary order.

- The `devnet` profile, which may submit, accepted any network id. Pointed
  at a local port forwarding to a public node, with that network's id, it
  would have submitted there. It now refuses a public network id at startup.
- `chainweb_poll` reported a node that could not be reached as `pending`,
  and one request could outlive the whole wait. An unreachable node is now
  an error, and each request is bounded by the time left.
- A node answering JSON `null`, or an impossible block time, threw an
  unshaped exception.
- A response body is read up to 16 MiB (`CHAINWEB_RESPONSE_TOO_LARGE`); it
  was buffered whole, whatever its size.

### Changed — `mcp-chainweb`
- **BREAKING** `chainweb_deploy_module` and `chainweb_continue_pact` no
  longer take `sigs` and never submit. They build, simulate and return
  `unsignedTx: { cmd, hash }`; sign the hash and submit with `chainweb_send`.
  `deployed` / `submitted` / `requestKey` are gone from their results, as are
  the `module.ns` and `module.keysetRef` inputs, which were accepted and
  ignored.
- `chainweb_send` refuses a transaction built for another network or chain
  before contacting the node (`TX_NETWORK_MISMATCH`, `TX_CHAIN_MISMATCH`).
- `chainweb_poll` waits 45 s by default (was 120 s): most MCP clients drop a
  tool call at 60 s, result and all.
- A refusal is returned as `{ error: { code, message, retryable } }`.
- `logs` (a hash) is no longer part of results.
- `PACT_COMMUNITY_WORKSPACE_ROOT` is documented as what it is for this
  server: unused. The "refuses `/`" control the docs listed never existed.

### Added — `mcp-chainweb`
- `chainweb_local`: `returnUnsignedTx` returns the exact transaction that was
  simulated, so any transaction — several signers, a separate gas payer — can
  be built for external signing. Blocked on read-only profiles.
- `gasPrice`, `ttl` and `creationTime` on every tool that builds a
  transaction, and a warning when `creationTime` is more than a minute ahead
  of the chain's latest block (a node refuses such a transaction at `/send`
  although its simulation passed).
- Server `instructions`: how the tools fit together, sent to the client once.
- `tests/e2e/devnet-lane.test.ts` now proves the whole loop on a live devnet:
  transfer, module deploy, table write and read, cross-chain transfer with
  proof and continuation.

### Fixed — `mcp-shared`
- **The audit log's `inputHash` was not a hash.** It was base64 of the first
  24 bytes of the arguments — reversible, against the documented "SHA-256,
  never raw inputs". It is now SHA-256 (`hashInput`).
- In permissive mode every environment variable of the launching shell was
  written to the audit log, one line each, on every start: 96% of a real
  day's log, and a record of the name of everything in the operator's
  environment. Unknown variables are no longer logged.
- `sanitizeToolOutput` trimmed and collapsed blank lines in text that held no
  marker, altering source code and table data it had no reason to touch.
  Clean text is now returned byte for byte.
- `spawnWithOutput` left its timeout timer running after the child exited,
  buffered output without limit, and never escalated past the first signal.
  It now clears the timer, stops a child that prints more than 32 MiB
  (`outputLimitHit`), kills one that ignores `SIGTERM`, and reports a timeout
  as `SPAWN_TIMEOUT`.

- `sanitizeToolOutput` left a marker without its partner in place: an
  opening `<IMPORTANT>` that was never closed passed through. It now removes
  unpaired markers, repeats until nothing changes — removing one marker can
  join the text around it into another (`<IMPOR<system>TANT>`) — and is
  linear in the length of its input. A fence or a comment that is opened and
  never closed is removed too. A tag is a marker when its name is not
  followed by a letter or a digit, so `<system32>` is left alone, as is a
  lower-case `[system]`. It remains a list of known marker shapes, not a
  proof that text is harmless.
- `createAllowlistedFetch` followed redirects, so an allowed origin could
  send a request, body included, to one that was not. Redirects are now an
  error.
- A path that could not be resolved was reported with the system's own
  message, which names the absolute path, and a refusal named the workspace
  root. A path that leaves the workspace by its own text is now refused
  before the file system is consulted, so the answer does not depend on what
  exists outside.

### Added — `mcp-shared`
- `hashInput`, `sanitizeDeep`, and a default 30 s time limit in
  `createAllowlistedFetch` (`timeoutMs`).

### Tests
- The pact stand-in replays output **recorded from the real binary**
  (`tests/fixtures/capture.sh`); a live lane compares the recordings byte for
  byte when pact is installed.
- The mock node **verifies ED25519 signatures** as a node does, so a
  build-sign-send test fails if the tool submits anything but what it handed
  out.
- Test runs no longer write to the audit log of whoever runs them.
### Security
- Dependencies: `@modelcontextprotocol/sdk` 1.31.0 → 1.32.2 (GHSA-22jm-h49p-29qw,
  GHSA-46jr-4wx8-v453), `zod` 4.4.3 → 4.6.7 (GHSA-mrhx-c7xc-m3w5), `vite` 6.4.3 →
  6.4.6 (GHSA-587h-7wmj-h5pm), and `body-parser` ≥ 2.4.0 and `source-map-js` ≥ 1.2.2
  through overrides. `pnpm audit --audit-level=high` goes from 7 high to 0.
- `decode-uri-component` (GHSA-qr28-fpjm-wq7f) is ignored in the audit, on a
  measured ground: its only patched release is ESM-only and its consumer loads it
  with `require`, so no override can fix it, and the server never loads it —
  `@kadena/client` references WalletConnect in its types only.
  `tests/security/unreachable-advisory.test.ts` loads the built server in a fresh
  process, runs each of the six tools that build a transaction up to the network
  call, and fails if anything on that path is loaded; if it ever does, the
  exception must go.

### Changed
- `mcp-shared`: the tool lock (`tools.lock.json`) no longer hashes the
  enumerable properties of the zod objects. That hash was an accident of zod's
  internal layout: it never covered descriptions, and on zod 4.6 it was nearly
  empty (no limits or patterns; two different tools hashed alike) and changed
  once a schema had been used. The lock now records, per tool:
  - the input as JSON Schema, generated with the options the MCP SDK uses for
    `tools/list` (draft-07, input side): field names, types, limits, patterns,
    defaults and field descriptions;
  - what JSON Schema cannot say: each field's zod type and the kind of every
    check on it, including custom checks (`.refine`) and regular-expression
    flags — so removing a guard such as the quote check on
    `chainweb_read_table`'s key is a drift.
  It is the same before and after a schema is used, readable in a diff, and it
  refuses an input it cannot interpret instead of hashing it blindly. It does
  not record the body of a custom check, nor a tool's own description, title
  or annotations. All lockfiles are regenerated; one supplied through
  `PACT_COMMUNITY_TOOLS_LOCKFILE` has to be regenerated too.

### Fixed — found after 0.3.0, on real nodes
- `mcp-chainweb` (0.3.1): six of the eleven tools failed against every real node —
  devnet included — while the test suite was green, because the test mock answered in a
  shape no node uses. All measured against chainweb-node 3.2 (mainnet01 and a local
  devnet):
  - `/local?preflight=true` answers `{ preflightResult, preflightWarnings }`, not the bare
    command result. The parser read `result` off the top level, so `chainweb_send`
    refused every transaction (`PREFLIGHT_FAILED`, status `undefined`) and
    `chainweb_deploy_module` / `chainweb_continue_pact` reported every preflight as
    failed with an empty error. One shared parser now handles both shapes.
  - An unsigned transaction that names a signer was posted with `sigs: [null]`, which a
    node rejects with HTTP 400. Missing signatures are now sent as absent.
  - `chainweb_read_table` and `chainweb_principal_namespace` asked for a full preflight,
    which makes the node buy gas from the default sender and fail with
    `Failed to buy gas: Keyset failure`. Reads are now evaluate-only, as `chainweb_keys`
    already was.
  - `chainweb_local` defaulted to `preflight=true` and failed the same way; the default is
    now `false` (evaluate only). `preflight: true` is still available for simulating a
    full transaction and needs an existing `sender` whose key is in `signers`; its node
    warnings are returned as `warnings`.
  - `chainweb_info` compared the node against the hard-coded network id `development`
    and so refused on `testnet06`, on `mainnet`, and on any devnet configured through
    `PACT_COMMUNITY_CHAINWEB_NETWORK_ID`. It now checks the configured network id. Its
    `nodeVersion` returned the network id a second time and now returns the node
    software version; `chainHeights` (latest block height per chain) is new, since a
    3.2 node's `/cut` carries no block times and `chainTimestamps` is empty there.
  - `chainweb_send` now includes the node's own error in `PREFLIGHT_FAILED`.
  - The test mock now applies the preflight envelope and rejects null signatures as a
    node does, and the parser is pinned by response bodies captured from mainnet01.

## [0.3.0] - 2026-07-28

### Changed
- **BREAKING** — every tool is renamed from `<server>.<tool>` to `<server>_<tool>`
  (`pact.repl_run` -> `pact_repl_run`, `chainweb.local` -> `chainweb_local`, and so on
  across all 33 tools). The Anthropic API requires tool names to match
  `^[a-zA-Z0-9_-]{1,64}$`, which excludes `.`; a client forwarding the old definitions
  had its request rejected, so **no tool of the server loaded at all**. Clients discover
  tools dynamically and need no configuration change, but any saved prompt or script that
  names a tool explicitly must be updated. (#50)

### Fixed
- `mcp-pact`: the `pact` subprocess is now guaranteed a UTF-8 locale. MCP clients commonly
  launch servers with a minimal environment where `LANG`/`LC_ALL` are unset, leaving the
  GHC-compiled `pact` binary in the C locale — one non-ASCII byte in a `.pact`/`.repl` file
  then aborted the whole load with `hGetContents: invalid argument`. A locale the caller
  already set to UTF-8 is honoured; anything else is replaced with `C.UTF-8`. (#51)
- `mcp-chainweb` (0.2.3): `testnet06` default endpoint updated to `api.testnet.chainweb-community.org` (old `api.testnet.chainweb.com` deprecated).

### Added
- `mcp-shared`: `verifyToolsLock` now rejects any tool name outside
  `^[a-zA-Z0-9_-]{1,64}$` at server startup with `TOOL_NAME_INVALID`, so an invalid name
  fails loudly instead of silently producing a server with no usable tools.

## [0.2.2] - 2026-07-03

### Changed
- Curated the published surface for community launch: `mcp-pact` and
  `mcp-chainweb` (plus the `mcp-shared` library) are the supported public
  packages, bumped to 0.2.2 with MCP-registry listing metadata (title,
  website). `mcp-devnet` and `mcp-coordination` are now internal, unpublished
  workspace tools — withdrawn from npm and the MCP registry, still built and
  tested in CI.

### Fixed
- Lock steal race in `mcp-coordination` that could delete a live lock mid-write
  (empty/malformed lock payloads are no longer treated as epoch-stale)
- Servers now start from any working directory: each package ships its own
  `tools.lock.json` and resolves it relative to the installed module
- Dependency audit is clean again (hono, ws, qs patch bumps)
- Dependabot no longer watches non-existent packages

### Changed
- License unified to Apache-2.0 across all manifests (LICENSE was already Apache-2.0)
- Packages now target the public npm registry and include `mcpName` +
  `server.json` manifests for the MCP registry
- `.mcp.json` rewritten in the standard `mcpServers` client format
- CI: coverage lane serialized, lockfile drift now actually regenerates and
  diffs, no-op lint job removed, Node 24 added to the build matrix

### Added
- Initial monorepo scaffold
- `@pact-community/mcp-shared` package with security baseline
- Shared security baseline controls implementation

### Security
- Audit logging system for all tool invocations
- Input sanitization to prevent prompt injection
- Tool schema drift detection via `tools.lock.json`
- Network and filesystem access controls

## [1.0.0] - 2026-04-21

### Added
- MCP monorepo foundation
- Security baseline implementation
- Documentation and CI/CD pipeline

[Unreleased]: https://github.com/Pact-Community-Organization/pact-mcp/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/Pact-Community-Organization/pact-mcp/releases/tag/v1.0.0