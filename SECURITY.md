# Security Policy

## Threat Model

Pact Community MCP servers handle sensitive blockchain operations and must defend against:

### Primary Threats

1. **Prompt Injection** - Malicious LLM inputs attempting to escape sandboxes
2. **Privilege Escalation** - Tool execution with unintended system access
3. **Data Exfiltration** - Unauthorized access to private keys, secrets, or sensitive data
4. **Supply Chain** - Compromised dependencies or tool schema drift

### Attack Vectors

- **Prompt injection markers**: `<IMPORTANT>`, `<system>`, `[INST]...[/INST]`, system code fences
- **Path traversal**: `../../../etc/passwd`, symlinks outside workspace
- **Command injection**: Shell metacharacters in spawn arguments
- **Network access**: Unauthorized HTTP requests to internal/external services
- **Root execution**: MCP server running with elevated privileges

## Security Baseline

Every MCP server MUST implement:

### ✅ Mandatory Controls

- [ ] **Root refusal**: Exit 13 if `process.getuid() === 0`
- [ ] **Audit logging**: All tool invocations logged to `~/.pact-community/mcp-audit.log.YYYY-MM-DD`
- [ ] **Output sanitization**: Strip prompt injection markers from every tool result, successful or not, and mark a result that was altered (`sanitized: true`)
- [ ] **Environment allowlist**: Validate and restrict environment variables
- [ ] **Tool schema verification**: Detect drift via `tools.lock.json` SHA-256 hashes
- [ ] **Network allowlist**: Restrict HTTP requests to approved origins only
- [ ] **Filesystem boundaries**: Prevent path traversal and symlink escapes
- [ ] **Safe process spawning**: Never use `shell: true`, validate all arguments

### Chainweb Public Profile Safety

- `@pact-community/mcp-chainweb` defaults to `devnet`.
- Opt-in public profiles `testnet06` and `mainnet` are read-only.
- Everything that builds or submits a transaction — `chainweb_send`,
  `chainweb_deploy_module`, `chainweb_continue_pact`, and `chainweb_local`
  with `returnUnsignedTx` — must fail with `PROFILE_WRITE_BLOCKED` on public
  profiles, without contacting the node.
- The `devnet` profile reaches only this machine: a plain-HTTP origin on
  `localhost`, `127.0.0.1` or `[::1]`, on the port the operator configures.

### 📊 Audit Format

Each audit entry contains:
- ISO timestamp
- Server name
- Tool name
- SHA-256 hash of input JSON (NOT raw input, nor any slice or encoding of it)
- Exit status
- Duration (ms)

### 🔧 Tool Schema Locking

Each tool's input is locked in two parts: as JSON Schema (field names,
types, limits, patterns, defaults and field descriptions), and as the list of
checks on every field, which covers what JSON Schema cannot express — custom
checks and regular-expression flags. A server refuses to start when either
differs from what is locked. The lock does not cover the body of a custom
check, nor a tool's own description, title or annotations.

`tools.lock.json` format:
```json
{
  "version": 1,
  "servers": {
    "server-name": {
      "tool-name": {
        "schema": "...",
        "hash": "sha256:..."
      }
    }
  }
}
```

## Reporting Security Issues

**Do not report security vulnerabilities through public GitHub issues, Discussions,
or pull requests.** Report them privately through a **GitHub Security Advisory**:

- Repository **Security** tab → **Report a vulnerability**, or
  https://github.com/Pact-Community-Organization/pact-mcp/security/advisories/new
- Or email **info@pact-community.org**.

Include:
1. **Attack vector** description
2. **Impact assessment** (data exposure, privilege escalation, etc.)
3. **Proof of concept** (if safe to share)
4. **Suggested mitigation**

We aim to acknowledge reports within 3 business days (best effort) and will keep
you updated through resolution.

## Compliance

This security model complies with:
- **OWASP Top 10** for web applications
- **NIST Cybersecurity Framework** baseline controls
- **Pact Community Enterprise** multi-agent security requirements