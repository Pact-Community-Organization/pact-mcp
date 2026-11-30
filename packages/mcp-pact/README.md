# @pact-community/mcp-pact

MCP server for the Pact 5 development loop: run `.repl` tests and read their
results, measure gas, scan a module for known language traps, and compare two
versions of a module's interface.

It works on the files of one workspace and needs the `pact` binary
(5.3 or newer) for everything except the interface diff and the format check.

## Tools

| Tool | What it does |
|------|--------------|
| `pact_repl_run` | Run one `.repl` file. Returns whether it passed, how many expectations ran, each failure with its file and line, and any interpreter error |
| `pact_repl_run_many` | Run several `.repl` files in order; one compact entry per file, plus totals |
| `pact_gas_estimate` | Run a `.repl` file and return every gas reading it takes, labelled, compared against a limit |
| `pact_module_scan` | Check a `.pact` file for known Pact 5 traps |
| `pact_interface_diff` | Compare the declarations of two versions of a `.pact` file |
| `pact_fmt_check` | Whitespace check: trailing spaces, tabs, blank-line runs, missing final newline, CRLF |

Every path is relative to the workspace root. A refusal comes back as
`{ "error": { "code", "message", "retryable" } }` with `isError` set.
Arguments that do not match a tool's schema never reach the tool: the MCP
layer answers them, also with `isError` set, as plain text beginning
`MCP error -32602: Input validation error`.

### `pact_repl_run`

```jsonc
// arguments
{ "file": "tests/token.repl", "timeoutMs": 120000, "verbose": false }

// result
{
  "file": "tests/token.repl",
  "success": false,                 // loaded, exited 0, no expectation failed
  "loadStatus": "failed",           // success | failed | error
  "exitCode": 1,
  "durationMs": 412,
  "expectations": { "total": 37, "passed": 36, "failed": 1 },
  "failures": [
    { "file": "tests/token.repl", "line": 88,
      "message": "transfer debits sender expected: 9.0, received: 10.0" }
  ],
  "interpreterError": "…",          // when a syntax, type or runtime error stopped the load
  "warnings": ["…"],                // e.g. the file ran no expectations at all
  "output": "…",
  "truncated": false
}
```

- The file is run with `pact --trace`. Without it Pact 5 prints nothing for a
  passing `expect`, so there would be nothing to count.
- `success` is decided by the exit code and the absence of failures, never by
  searching the output for a word.
- A file that loads but runs **no** `expect` / `expect-failure` /
  `expect-that` at its top level succeeds *with a warning*: it verified
  nothing.
- Line numbers are 1-based. (Pact's own trace positions are 0-based; its
  interpreter error messages are 1-based.)
- `failures` lists the first 100; `expectations.failed` is the full count.
- The counts are read from the interpreter's output, and the file under
  test writes to that output too: a file can print a line shaped like a
  result and inflate them. It cannot hide a real failure — pact exits
  non-zero when an expectation fails, and `success` follows the exit code.
  Read the counts of a file you did not write with that in mind.
- `output` is the full trace when it is small. A large trace is reduced to
  what the file printed with `print`; pass `verbose: true` for all of it, up
  to 200KB.
- `timeoutMs` defaults to 50 s — under the 60 s most MCP clients allow a
  tool call — and can be raised to 10 minutes.

### `pact_repl_run_many`

```jsonc
// arguments
{ "files": ["tests/a.repl", "tests/b.repl"], "failFast": false,
  "timeoutMs": 60000, "verbose": false }

// result
{
  "results": [
    { "file": "tests/a.repl", "ok": true, "exitCode": 0, "durationMs": 120,
      "expectations": { "total": 12, "passed": 12, "failed": 0 },
      "failures": [], "truncated": false }
  ],
  "summary": {
    "total": 2, "passed": 2, "failed": 0, "notRun": 0,
    "expectations": { "total": 30, "passed": 30, "failed": 0 },
    "totalDurationMs": 301
  }
}
```

Every path is validated before anything runs. Files run one at a time. The
batch stops after 5 minutes (`timedOut`), or at the first failure with
`failFast` (`aborted`); files that never started are counted in `notRun`, and
a batch with any failed or not-run file is an error result. Per-file output is
left out unless `verbose` is set. A file entry carries `interpreterError` when
an error stopped its load, or `runError` when the run itself failed — pact
could not be started, or the file was stopped at its time limit. Neither is
named `error`: that key is only ever the refusal object above.

### `pact_gas_estimate`

A reading is the value of an `(env-gas)` call, taken at the top level or
printed:

```pact
(env-gasmodel "table")
(env-gaslimit 150000)

(env-gas 0)
(coin.transfer "alice" "bob" 1.0)
(env-gas)

(env-gas 0)
(coin.transfer "alice" "bob" 1.0)
(print (format "GAS transfer: {} of {}" [(env-gas) 150000]))
```

`(env-gas 0)` resets the meter, the call is what gets measured, and
`(env-gas)` is the reading.

```jsonc
// arguments
{ "file": "tests/gas.repl", "gasLimit": 150000 }

// result
{
  "file": "tests/gas.repl",
  "exitCode": 0,
  "measurements": [
    { "label": "(coin.transfer \"alice\" \"bob\" 1.0)", "gas": 712,
      "file": "tests/gas.repl", "line": 6 },
    { "label": "transfer", "gas": 712,
      "file": "tests/gas.repl", "line": 10 }
  ],
  "maxGas": 712, "totalGas": 1424,
  "gasLimit": 150000, "overLimit": false,
  "truncated": false, "durationMs": 95
}
```

- A top-level reading is labelled with a comment written after it
  (`(env-gas) ; transfer`); failing that with the code before it on its
  line; failing that with the code line above.
- **Printed readings are read from the source, not from the wording.**
  pact reports where a printed line came from. When the source there is
  `(print (format "<template>" [<arguments>]))`, each `{}` on the line is
  traced to its expression:
  - a `{}` whose expression is `(env-gas)`, written in that argument list,
    is a reading. In `"gas: 412, limit: 150000"`, `"gas 412, step 2"` or
    `"GAS claim: 412 / 150000"` the reading is 412 because of where it came
    from, not where it stands. Its label is the text before the number,
    without the word `gas` (the text after the last value, when nothing
    comes before).
  - Failing that, a template that names `gas` and has exactly one `{}`,
    filled by anything but a literal — a name bound earlier, as in
    `(let ((g (env-gas))) (print (format "GAS claim: {}" [g])))`, a
    difference of two readings, a list of them, a value passed through
    `env-data` — is reported with `"derived": true`. A name is not
    followed back to what bound it, and the tool cannot check what such a
    number measures: `(print (format "gas remaining: {}" [(- 150000 (env-gas))]))`
    is reported too. A list is one reading per element.
  - Anything else that mentions gas is never turned into a number: a plain
    string, a literal such as `(format "gas limit: {}" [150000])`, a
    template with several values none of which is `(env-gas)`, or text the
    template fits in more than one way (a value that itself contains the
    words following its `{}`). The first 20 such lines are returned as
    text in `otherGasLines` (`otherGasLineCount` when there are more), for
    you to read.
- `maxGas`, `totalGas` and `overLimit` cover every reading looked up,
  derived ones included. `measurements` lists at most 500; when a file takes more,
  the result carries `measurementsTruncated` and `measurementCount`.
- A reading that is only compared —
  `(expect "under budget" true (< (env-gas) 5000))` — is checked by the file
  but never printed, so it is not reported. Print it as well to see it.
- At the top level, an integer is a reading only when the form that
  produced it is `(env-gas)`; other integer results are ignored.
- A print is read when its source is plain ASCII, at most 4,000
  characters long, and what it printed is one line of at most 500
  characters; a template using an escape other than `\"` or `\\` is not
  read. Anything else that mentions gas goes to `otherGasLines`.
- Limits of one run: a source file outside the workspace or over 8 MiB is
  not read (64 MiB in all), and at most 5,000 distinct places a reading
  could come from — whole numbers at the top level, single printed lines —
  are looked up. When either limit costs a reading its lookup, the result
  says so: `unreadSources` names the files, `positionLimitHit` marks the
  other case, and the warning begins `Incomplete:`. Readings taken there
  are missing from `maxGas`, `totalGas` and `overLimit`.
- The trace is text the file under test also writes to, so a file can
  print text that reads as pact's own output and attach any number to one
  of its `(env-gas)` forms. Readings are what a file reports about itself.
- The scan is linear in the size of its input. Reading gas costs time in
  proportion to pact's output and to the source files it names, within the
  limits above.
- Readings in a file loaded by the one you name are found, with their
  file, named relative to the workspace — when that file is inside the
  workspace and within the limits above.
- Without `(env-gasmodel "table")` every reading is 0, and the result says
  so. The tool does not add readings to the file.
- REPL gas measures the code alone. A transaction on a node costs more: on
  a devnet the same transfer measured 157 gas evaluated and 232 as a full
  transaction. Confirm a figure that matters on a devnet.

### `pact_module_scan`

| Kind | Severity | What it finds |
|------|----------|---------------|
| `NON_BINARY_OPERATOR` | critical | `+ - * / and or` called with more than two arguments: fails at run time |
| `TRY_DML` | critical | `insert` / `update` / `write` / `create-table` inside `try`: fails, and `try` does not catch it |
| `BUILTIN_SHADOW` | critical | A binding named like a native: the module is rejected at load |
| `BUILTIN_SHADOW` | medium | A binding named like a REPL-only native (`expect`, `print`, …): loads and deploys |
| `GOVERNANCE_ALWAYS_TRUE` | critical | The module's governance capability is just `true`: anyone can replace the module |
| `BARE_PACT_ID` | high | `(pact-id)` compared as an access check |
| `DEPRECATED_GUARD` | high | `create-pact-guard`, `create-module-guard`: Pact 5.4 warns they will be removed |
| `UNREADABLE_CHARACTER` | critical | A character outside Latin-1 (beyond U+00FF) anywhere in the file. The scanner vouches only for Latin-1 source, so such a file is not judged and fails. Keep Pact source to ASCII |
| `ENFORCE_DB_READ` | medium | A table read inside an `enforce` condition: allowed on KDA-CE chainweb-node 3.1+, rejected on older upstream-lineage nodes, always allowed in the REPL |

- Comments and string literals are ignored: a trap quoted in a docstring is
  not reported.
- Native shadowing is checked by the pact binary itself
  (`pact --check-shadowing`), which knows every native. Without the binary
  the scan falls back to a short list of common names; `shadowCheck` is
  `"pact"` or `"heuristic"` accordingly.
- `passed` is false when a critical trap is found, or when pact could not
  parse the file (`parseError`).
- At most 200 findings are returned; `trapCount` is the full number and
  `trapsTruncated` is set when there are more.
- This is a pattern check, not a security review. A clean scan does not mean
  a module is safe.

The catalog, with a description and fix for each kind, is the resource
`pact://traps`.

### `pact_interface_diff`

Compares declarations only — what a caller depends on:

| Form | Compared |
|------|----------|
| `defun`, `defcap`, `defpact` | name, return type, parameter list |
| `defconst` | name and type (not the value) |
| `defschema` | name and fields |
| `deftable` | name and schema |
| `module` | name and governance (a capability, or a keyset name) |
| `interface`, `implements` | name |

```jsonc
// arguments
{ "before": "contracts/token.pact", "after": "contracts/token-v2.pact" }

// result
{
  "moduleName": { "before": "token", "after": "token" },
  "added":   [{ "kind": "defun", "name": "burn", "signature": "(defun burn:string (account:string amount:decimal))" }],
  "removed": [],
  "changed": [{ "name": "transfer", "kind": "defun",
                "before": { "kind": "defun", "name": "transfer", "signature": "(defun transfer:string (from:string to:string amount:decimal))" },
                "after":  { "kind": "defun", "name": "transfer", "signature": "(defun transfer:string (from:string to:string amount:decimal memo:string))" } }],
  "implementationChanged": [{ "name": "quote", "kind": "defun" }],
  "unchangedCount": 14,
  "breakingChange": true,
  "parseWarnings": []
}
```

`breakingChange` is true when something was removed or its declaration
changed. `implementationChanged` lists what kept its declaration but changed
its body or documentation: callers are unaffected, behaviour may not be.

A changed `defschema` deserves attention on its own: rows already stored on
chain keep the old shape.

## Configuration

| Variable | Required | Description |
|---|---|---|
| `PACT_COMMUNITY_WORKSPACE_ROOT` | ✅ | Directory the tools may read. Every path is resolved inside it; traversal and symlink escapes are refused |
| `PACT_COMMUNITY_PACT_BIN` | | The pact binary (default `pact`, found on `PATH`) |
| `PACT_COMMUNITY_TOOLS_LOCKFILE` | | Override the tool-schema drift lockfile |

The pact process is started with a UTF-8 locale, so a non-ASCII character in
a source file does not abort the load.

```json
{
  "mcpServers": {
    "pact": {
      "command": "npx",
      "args": ["-y", "@pact-community/mcp-pact"],
      "env": {
        "PACT_COMMUNITY_WORKSPACE_ROOT": "/path/to/your/project",
        "PACT_COMMUNITY_PACT_BIN": "pact"
      }
    }
  }
}
```

To debug interactively:

```bash
npx @modelcontextprotocol/inspector npx -y @pact-community/mcp-pact
```

## Security

- File access is confined to the workspace root.
- No network access.
- The only process started is the pact binary, with an argument array (no
  shell) and an allowlisted environment.
- Every result passes through the prompt-injection sanitizer: what a
  workspace file contains or prints is untrusted. A result from which
  something was stripped carries `sanitized: true`.
- Output is bounded: at most 200KB reaches the caller, and a pact process
  that prints more than 32MB is stopped.
- The audit log records a SHA-256 of each call's arguments, never the
  arguments.

See [SECURITY.md](SECURITY.md).

## Testing

```bash
pnpm --filter @pact-community/mcp-pact test
```

The suites run without a pact binary: `tests/fixtures/mock-pact.sh` replays
what the real binary printed for each fixture, recorded by
`tests/fixtures/capture.sh`. Nothing in the recordings is written by hand.

When a pact binary is present, `tests/real-binary.test.ts` also runs the
tools against it and compares the recordings byte for byte. After changing a
fixture, or to check another pact version:

```bash
PACT=/path/to/pact packages/mcp-pact/tests/fixtures/capture.sh
```

Set `PACT_COMMUNITY_REQUIRE_PACT=true` to make a missing binary a test
failure instead of a skip.

## License

Apache-2.0
