# Cloud Agent Sandbox Drivers

Node 22 ESM sandbox drivers for **E2B**, **Vercel Sandbox**, and local/self-hosted **Docker**.

## Verified SDK Versions

Both SDKs are **lazily imported** only at `driver.create()` time when no mock `Sandbox` class is injected. Importing `sandboxes/index.mjs` and running mocked unit tests require **zero external npm dependencies**.

| Driver `id` | Official npm package | Verified version | Minimum Node |
| --- | --- | --- | --- |
| `'e2b'` | `e2b` | `2.68.0` | `>=22.19.0` |
| `'vercel'` | `@vercel/sandbox` | `5.4.1` | `>=22.19.0` |

## Public API Contract

Exported from `cloud-agent/sandboxes/index.mjs`:

- `createSandboxDriver(options)` → `{ id, create }`
- `SandboxDriverError`, `isSandboxDriverError(value)`
- `SUPPORTED_SANDBOX_DRIVERS` (`['e2b', 'vercel', 'docker']`)
- `SDK_VERSIONS`, `DEFAULT_LIMITS`, `truncateUtf8`, `truncateUtf8Tail`

### `createSandboxDriver(options)`

```js
import { createSandboxDriver } from './index.mjs'

const driver = createSandboxDriver({
  id: 'e2b', // or 'vercel'
  credentials: { apiKey: '...' },
  // Optional provider-specific tuning:
  //   e2b:    template?, cpuCount?, memoryMB?
  //   vercel: image?, region?, resources?: { vcpus } (1 or even 2..32, default { vcpus: 1 })
  // Optional shared settings:
  //   Sandbox?: MockSandboxClass     // injected SDK class with static create() for tests
  //   loadSdk?: () => Promise<any>   // optional custom lazy importer (defaults to dynamic import)
  //   workspaceBaseDir?: string      // absolute POSIX dir (defaults below)
  //   limits?: Partial<DEFAULT_LIMITS>
})
```

### Credentials Shape

Explicit credentials are **always required**; drivers never silently fall back to ambient environment variables (`E2B_API_KEY`, `VERCEL_OIDC_TOKEN`, `VERCEL_TOKEN`) or interactive CLI login prompts. Provider credentials are used only for control-plane API calls and are **never passed into guest environment variables** (`envs: {}` / `env: {}`).

- **E2B (`id: 'e2b'`)**:
  ```ts
  {
    apiKey: string   // required, non-empty, no control chars
    domain?: string  // optional valid DNS hostname (e.g. 'e2b.app' or 'e2b.dev')
  }
  ```
- **Vercel Sandbox (`id: 'vercel'`)**:
  ```ts
  {
    token: string     // required, non-empty, no control chars (OIDC or PAT)
    teamId: string    // required, non-empty, no control chars
    projectId: string // required, non-empty, no control chars
    baseUrl?: string  // optional http(s) base URL without credentials, query, or hash
  }
  ```

### Driver & Instance Lifecycle

```ts
type SandboxDriver = {
  readonly id: 'e2b' | 'vercel'
  create(params: {
    runId: string       // /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, no '..'
    timeoutMs?: number  // finite TTL in ms (default 300_000, max 3_600_000)
    signal?: AbortSignal
  }): Promise<SandboxInstance>
}

type SandboxInstance = {
  readonly id: string // E2B: sandbox.sandboxId, Vercel: sandbox.name
  writeFiles(files: Record<string, string>): Promise<void>
  readFile(path: string): Promise<string>
  run(input: {
    cmd: string
    args?: string[]
    timeoutMs?: number  // default 60_000, max 600_000
    signal?: AbortSignal
  }): Promise<{ exitCode: number; stdout: string; stderr: string }>
  close(): Promise<void>
}
```

## Security Controls

1. **Private access, deny outbound networking, disposable finite TTL at creation**:
   - **E2B (`e2b@2.68.0`)**: creates with `allowInternetAccess: false`, `network: { denyOut: ['0.0.0.0/0'], allowPublicTraffic: false }`, `lifecycle: { onTimeout: 'kill', autoResume: false }`, `timeoutMs`, and `envs: {}`.
   - **Vercel (`@vercel/sandbox@5.4.1`)**: creates with `networkPolicy: 'deny-all'`, `ports: []`, `persistent: false`, `timeout`, and `env: {}` (no managed `credentials` injection). Post-create verifies `networkPolicy`, `persistent`, and `routes` when exposed.
   - **No silent insecure fallback**: insecure driver config overrides are rejected eagerly (`POLICY_VIOLATION`); missing provider isolation APIs or violated policy checks immediately clean up the sandbox and fail closed (`CAPABILITY_UNSUPPORTED` / `POLICY_NOT_ENFORCED`).
2. **Isolated per-run workspace root & traversal/symlink protection**:
   - Each `create({ runId })` creates and verifies a dedicated workspace directory (`<workspaceBaseDir>/<runId>`): default `/tmp/cloud-agent-runs/<runId>` on E2B, `/tmp/cloud-agent-runs/<runId>` on Vercel.
   - `writeFiles` and `readFile` accept only relative POSIX paths (rejecting leading `/`, `~`, drive prefixes, `\`, empty segments, `.`, `..`, trailing `/`, control chars, and conflicting file/dir batch entries) validated atomically before any RPC.
   - Every path component from `workspaceRoot` down to the target is inspected via non-following stat (`sandbox.files.getInfo` on E2B; `sandbox.fs.lstat` on Vercel) to refuse untrusted symlinks before reading or writing.
3. **Host-controlled executable + args without shell interpolation**:
   - `cmd` must be a single executable token/POSIX path without whitespace, `=`, leading `-`, `\`, `..`, or control chars; `args` must be strings without NUL bytes.
   - **Vercel**: invokes `sandbox.runCommand({ cmd, args, cwd: workspaceRoot, env: {}, sudo: false, detached: false, timeoutMs })` directly (shell-free).
   - **E2B**: `commands.run(cmdArg, { shell })` starts `shell[0]` with `[...shell.slice(1), cmdArg]`. The driver passes `shell = [cmd, ...args.slice(0, -1)]`, `cmdArg = args.at(-1)` when `args.length > 0`, and `shell = ['/usr/bin/env', '--']`, `cmdArg = cmd` when `args.length === 0` — avoiding `/bin/bash -c` interpolation completely. Non-zero `CommandExitError` is normalized to `{ exitCode, stdout, stderr }`.
4. **Bounded outputs & file sizes**:
   - `stdout` and `stderr` are each capped at `limits.maxOutputBytes` (default 256 KiB) with UTF-8 codepoint-safe truncation (`\n[output truncated]`). E2B uses `retainOutput: false` with byte-bounded streaming callbacks.
   - `writeFiles` and `readFile` enforce `maxFileBytes` (default 1 MiB), `maxWriteFiles` (512), and `maxWriteTotalBytes` (8 MiB).
5. **Cleanup on setup failure, safe close retries, and secret redaction**:
   - Any post-`Sandbox.create` setup or policy verification failure immediately tears down the sandbox before rethrowing.
   - `close()` coalesces concurrent calls, retries transient failures with exponential backoff, treats 404/410 as already closed, stays safely retryable if all attempts fail while blocking new operations, and is idempotent once closed. E2B calls `sandbox.kill()` (never `pause()`); Vercel calls `sandbox.delete({ deleteOrphanSnapshots: true })` (falling back to `stop()` only if `delete` is absent).
   - All thrown errors are `SandboxDriverError` instances with provider credentials (verbatim and URL-encoded), E2B access tokens, and bearer/API-key patterns scrubbed from messages; raw upstream error objects are never attached as `cause`.

## Limitations

- **Symlink TOCTOU**: Pre-flight `getInfo` / `lstat` checks prevent symlink escapes created by prior commands. Because `run()` is awaited synchronously (no host-started background processes), workspace reads/writes happen quiescently between commands; however, if an untrusted command spawns an orphaned background daemon that races to swap a path with a symlink mid-RPC, only guest-kernel `openat2(RESOLVE_BENEATH)` or post-command process freezing eliminates the race completely.
- **Vercel SDK internal log buffering**: In `@vercel/sandbox@5.4.1`, synchronous `Session.runCommand` buffers command output in memory inside the SDK before returning `CommandFinished`; the driver enforces `maxOutputBytes` on the returned `{ stdout, stderr }` strings, whereas E2B additionally disables SDK retention (`retainOutput: false`).
- **E2B zero-arg execution requires `/usr/bin/env`**: Because `e2b@2.68.0` `commands.run` always appends its first argument to `process.args`, invoking a command with zero arguments uses `/usr/bin/env -- <cmd>` (standard on Linux FHS images; distroless images without `/usr/bin/env` require at least one arg or a template with `env`).
- **Provider control-plane verification**: Account/plan-level firewall enforcement, actual billing termination, and orphan reconciliation still require live provider verification and an independent reaper outside these stateless drivers (see `docs/cloud-agent-sdk/runtime.md`).

## Tests

```sh
node --test cloud-agent/sandboxes/*.test.mjs
```
