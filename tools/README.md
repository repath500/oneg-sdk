# `@leemerlabs/cloud-agent` External Tools

Zero-dependency Node 22 ESM subsystem for host-side external tools:

- **`mcp-client.mjs`** — MCP (`2025-03-26`) client supporting both `stdio` and Streamable HTTP / SSE transports.
- **`github.mjs`** — Host-side GitHub REST API tools with strict repository allowlisting and read/write gating.
- **`registry.mjs`** — Unified registry combining custom tools, GitHub tools, and MCP servers with collision checking, bounded UTF-8 outputs, secret redaction, and idempotent cleanup. `createCustomToolRegistry()` builds a synchronous registry for host-registered tools, and `combineToolRegistries()` merges registries with unique names.
- **`helpers.mjs`** — Internal shared utilities (`ToolError`, URL/header/secret validation, redaction, UTF-8 bounding, `AbortSignal` timeouts, tool name sanitization).

## Security Guarantees

- **Tokens never enter sandboxes or errors**: Secrets (GitHub `token`, MCP `token`, sensitive HTTP headers, sensitive env vars) stay in host closures and are redacted via `redactSecrets()` before errors or outputs are returned.
- **Allowlisted stdio env**: Subprocesses inherit only minimal baseline variables (`PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TMPDIR`, `TMP`, `TEMP`, `SYSTEMROOT`, `COMSPEC`) plus explicit `config.env` entries. `shell: false` prevents shell injection.
- **Redirect-free HTTPS**: Both MCP HTTP and GitHub transports accept only `https://` URLs or loopback `http://127.0.0.1` / `http://localhost` without embedded credentials, query strings, or fragments, and pass `redirect: 'error'` on every request.
- **Repo allowlisting**: Every GitHub tool checks `allowedRepos` (`owner/repo` or `owner/*`, case-insensitive) before issuing any network call.
- **Read-only by default**: GitHub write tools (`github_create_comment`, `github_create_branch`, `github_create_pr`) are neither exposed nor executable unless `allowWrite: true`.
- **Bounded outputs**: Streaming reads enforce `maxOutputBytes` during ingestion, and registry/GitHub tool results are strictly bounded to `maxResultBytes` UTF-8 bytes without splitting multi-byte characters.
- **Reserved tool protection**: `createExternalToolRegistry()` rejects duplicates and collisions with Blood built-in tools (`read`, `read_many`, `list`, `search`, `glob`, `apply_patch`, `write_file`, `delete_file`, `run_recipe`, `exec`). `move_file` and `submit_result` are reserved only in runs that use them.

## Quick Start

```js
import { createExternalToolRegistry } from './index.mjs'

const registry = await createExternalToolRegistry({
  custom: [
    {
      name: 'lookup_ticket',
      description: 'Fetch an internal ticket by ID.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      async execute({ id }) {
        return { id, status: 'open' }
      },
    },
  ],
  github: {
    token: process.env.GITHUB_TOKEN,
    allowedRepos: ['my-org/my-repo'],
    allowWrite: false,
  },
  mcpServers: [
    {
      name: 'local-fs',
      transport: 'stdio',
      command: 'node',
      args: ['./my-mcp-server.mjs'],
      denyTools: ['dangerous_tool'],
    },
  ],
  maxResultBytes: 32_768,
})

try {
  // OpenAI Chat Completions tool schemas:
  console.log(registry.definitions)

  const result = await registry.execute('github_get_repo', { repo: 'my-org/my-repo' })
  console.log(result)
} finally {
  await registry.close()
}
```

## API Overview

### `connectMcpServer(config)`

- **Stdio config**: `{ name, transport: 'stdio', command, args?, env?, cwd?, timeoutMs?, maxOutputBytes?, allowTools?, denyTools? }`
- **HTTP config**: `{ name, transport: 'http', url, headers?, token?, fetch?, timeoutMs?, maxOutputBytes?, allowTools?, denyTools? }`
- Runs `initialize` (`protocolVersion: '2025-03-26'`), `notifications/initialized`, and paginated `tools/list` (with cycle detection).
- Prefixes tool names as `mcp__<server>__<tool>` sanitized to `/^[A-Za-z0-9_-]{1,64}$/` (with deterministic hash suffix if truncated or colliding).
- Echoes `Mcp-Session-Id` and `MCP-Protocol-Version` on HTTP requests; sends `DELETE` on `close()` when a session ID is active.
- Kills the stdio child process tree (`SIGTERM` then `SIGKILL` fallback) on `close()`.
- Returns `{ name, protocolVersion, tools, callTool(toolName, args, { signal, timeoutMs }), close() }`.

### `createGitHubTools(config)`

- **Config**: `{ token, allowedRepos, allowWrite = false, apiBaseUrl = 'https://api.github.com', fetch?, timeoutMs = 30000, maxResultBytes = 32768 }`
- **Read tools (always enabled)**: `github_get_repo`, `github_read_file`, `github_list_issues`, `github_get_issue`, `github_list_prs`, `github_get_pr`
- **Write tools (`allowWrite: true` only)**: `github_create_comment`, `github_create_branch`, `github_create_pr`
- Strict JSON Schema parameters (`additionalProperties: false`) on every tool.

### `createGitHubApi({ token, apiBaseUrl?, fetch?, timeoutMs? })`

The client under the GitHub tools and `oneg.pr()`. `request(method, path, { query?, body?, signal?, timeoutMs? })` returns parsed JSON. It refuses redirects, limits response sizes and removes the token from errors. It has no repository allowlist, so check the path yourself.

### `createCustomToolRegistry(custom?, { maxResultBytes? })`

Builds a synchronous registry from custom tools only. Same validation, bounds and `{ error, message }` results as `createExternalToolRegistry()`. `combineToolRegistries(...registries)` merges registries, rejects duplicate names, and closes every part once.

Host modules use these to register a built-in external tool such as `skill` (see [`host/skills.mjs`](../host/skills.mjs)) without changing the compiled Blood harness.

### `createExternalToolRegistry(options)`

- **Options**: `{ custom?, github?, mcpServers?, maxResultBytes = 32768 }`
- Cleans up already-connected MCP servers if a later server fails to connect or collides on a tool name.
- Returns `{ definitions, names, has(name), execute(name, args, { signal, timeoutMs }), close() }`.
- `execute()` never throws; errors are returned as `{ error, message }` with secrets redacted.
- When a run calls a custom tool, the second argument of its `execute(args, context)` also holds `runId`, `callId`, `remainingMs`, `files` (the current files, read only) and `purse`. A tool that spends money on models can reserve it with `purse.take(micros)` and must return the rest with `purse.settle(granted, used)`.

## Testing

```bash
node --test cloud-agent/tools/*.test.mjs
```
