# ONeg on Cloudflare Workers

A Worker can run an external coding CLI in a remote sandbox. The Worker chooses the harness, calls the provider, enforces the model call limit and returns the checked files. The CLI runs inside the sandbox. This path requires no local Blood build, SQLite database or Node server.

Use `oneg-sdk/workers` for the Worker API and its TypeScript types. Wrangler also selects this entry for `oneg-sdk` and `oneg-sdk/oneg` under the `workerd` export condition. For those shorter imports, add `"customConditions": ["workerd"]` to TypeScript's compiler options with bundler or NodeNext resolution. Node programs keep the existing Node entry.

## Configure Wrangler

Add these settings to your existing Wrangler configuration. Keep a newer compatibility date if you already use one.

```jsonc
{
  "compatibility_date": "2026-01-01",
  "compatibility_flags": ["nodejs_compat"]
}
```

Store provider keys and sandbox tokens as Worker secrets. Set the snapshot ID, model ID, project ID and team ID through bindings. Call this helper from an authenticated handler after checking the caller's access to the workspace. Keep the provider, binary, credentials and budgets under your control.

```js
import { oneg } from 'oneg-sdk/workers'

export async function fixSum(env, ctx, signal) {
  return oneg('Change the minus sign in sum.js to a plus sign. Save the file.', {
    harness: 'opencode',
    sandbox: {
      id: 'vercel',
      credentials: {
        token: env.VERCEL_TOKEN,
        teamId: env.VERCEL_TEAM_ID,
        projectId: env.VERCEL_PROJECT_ID
      },
      snapshotId: env.OPENCODE_SNAPSHOT_ID,
      binary: '/usr/local/bin/opencode'
    },
    provider: 'openrouter',
    upstream: env.OPENROUTER_UPSTREAM, // optional: pins one OpenRouter host
    apiKey: env.OPENROUTER_API_KEY,
    model: env.OPENROUTER_MODEL,
    files: { 'sum.js': 'export const sum = (a, b) => a - b\n' },
    writable: ['sum.js'],
    maxCalls: 6,
    ctx,
    signal
  })
}
```

The snapshot must contain Node and the trusted CLI at the specified absolute path. Use a clean image without credentials or repository data. The example returns `{ files, usage, model }`. Inspect the diff and run your own tests before applying it. The Worker never writes back to the original repository. The default call limit is eight and the default run deadline is two minutes.

Pass the handler's execution context as `ctx` and a cancellation signal as `signal`. The SDK uses `ctx.waitUntil()` to give delayed sandbox cleanup time to finish after a disconnect. Cloudflare limits that extra time. A failed run throws. Check the error's `cleanup` field and record sandbox IDs with `onAllocated` for recovery.

### Choose a sandbox

| Driver | What to provide for an external CLI |
| --- | --- |
| Vercel | `credentials: { token, teamId, projectId }`, `snapshotId` or `image`, and `binary`. Workerd uses the HTTPS API directly. |
| Boat | `credentials: { apiKey }`, a saved snapshot name in `from`, and `binary`. The account must support network controls. |
| E2B | `credentials: { apiKey }` and optionally `template` and `binary`. Keep the optional `e2b` dependency installed. E2B can install pinned OpenCode or Codex on startup. |
| Daytona | `credentials: { apiKey }`, `snapshot` or `image`, and `binary`. Use a tier that honors the outbound network block. |
| Fly | `credentials: { apiToken, appName }`, `image` and `binary`. Use a dedicated app without secrets. The image needs user namespaces, util-linux `unshare` and iproute2 `ip`. |
| Modal | `credentials: { tokenId, tokenSecret, baseUrl }` for your Modal gateway, `image` and `binary`. |

For instance, replace the example's `sandbox` with the following to use Boat.

```js
const sandbox = {
  id: 'boat', credentials: { apiKey: env.BOAT_API_KEY },
  from: 'my-opencode-image', binary: '/usr/local/bin/opencode'
}
```

Boat's `sweepOrphans()` only deletes sandboxes carrying both a run ID and the `onegManaged: "true"` label. Older runs without that label need manual cleanup if they outlive a request.

See [external harnesses](external/README.md) for CLI requirements and provider protocols. The shell is disabled by default. Keep each run inside one request or job, await completion, and pass a cancellation signal where available. Each bridge command, poll, upload chunk and model call uses a subrequest. Check your [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) before running large workspaces or long tasks. Use Cloud Host for jobs that outlive a request.

## Use only the sandbox or provider

For an existing agent loop, use `createSandboxDriver`, `createProvider`, `createProviderRouter` and `buildRepoMap` from the same entry. A standalone sandbox does not require an installed CLI.

```js
import { createSandboxDriver } from 'oneg-sdk/workers'

export async function verify(env, files) {
  const driver = createSandboxDriver({ id: 'boat', credentials: { apiKey: env.BOAT_API_KEY } })
  const box = await driver.create({ runId: crypto.randomUUID(), timeoutMs: 90_000 })
  try {
    await box.writeFiles(files)
    return await box.run({ cmd: 'node', args: ['--test'] })
  } finally {
    await box.close()
  }
}
```

## AgentRed, Docker and durable runs

AgentRed uses native binaries and a SQLite journal on a [Node Cloud Host](CLOUD.md). Run that service behind an authenticated HTTPS endpoint and let it drive the worker loop. Local Docker also requires a host. The Cloud Host client alone uses Web APIs and works without `nodejs_compat`.

```js
import { createClient } from 'oneg-sdk/client'

export async function start(env, registeredSpec, idempotencyKey, signal) {
  const client = createClient({ baseUrl: env.ONEG_HOST_URL, token: env.ONEG_HOST_TOKEN })
  const run = await client.run(registeredSpec, { idempotencyKey, signal })
  return run.id
}
```

Use a base URL ending in `/v1` and an operator-approved spec. Recover a lost start response with `client.runs.getByKey(idempotencyKey)`. Use `client.runs.get(id)` on a later request, then `run.stream()` for events or `run.result()` for the current result. The host owns the run until completion or explicit cancellation.
