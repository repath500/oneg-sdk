# Experimental cloud worker

The [server-side SDK](index.mjs) combines a native Blood resolver, harness and tool broker with a Node worker. The worker stores a small workspace in SQLite. Inference runs through a host-side [provider adapter](providers/README.md). Each test command gets a fresh [sandbox](sandboxes/README.md). Only file text, paths and the operator's verification command go to the sandbox. Model credentials stay on the host.

## Exercise it without credentials

Build from the repository root with Node 22.19 or newer, Git, Make and Blood 0.0.25.

```sh
make -C cloud-agent test
make -C cloud-agent cloud-demo
```

The [example](examples/cloud-demo.mjs) launches a temporary authenticated IPv4 loopback service and shuts it down on exit. The actual OpenRouter request builder receives [scripted HTTP responses](examples/simulation.mjs). An in-memory test double checks JSON data. No vendor calls or commands run. Look for list, search, read, apply_patch and run_recipe, followed by a separate final check and one exported edit. The [driver test](tests/drivers.test.mjs) additionally runs the E2B adapter against a fake SDK.

## Register a task

The host operator chooses the exact routes that callers can launch. This example runs from the SDK directory after building. It uses simulated services. Replace the two injected adapters to connect a real account.

```js
import { createClient, createCloudHost } from './index.mjs'
import { simulation } from './examples/simulation.mjs'

const host = createCloudHost({
  database: 'work.sqlite',
  routes: [simulation('openai-direct', 'vercel'), simulation('openrouter', 'e2b')]
})
try {
  const client = createClient({ baseUrl: 'https://embedded.invalid/v1', fetch: host.fetch })
  const plan = await client.plans.resolve(host.specs[1])
  if (!plan.ready) throw new Error(JSON.stringify(plan.issues))
  const run = await client.runs.start(
    { planId: plan.id, digest: plan.digest },
    { idempotencyKey: 'example-attempt-1' }
  )
  await host.drain(run.id)
  console.log(await run.result())
} finally {
  host.close()
}
```

Persist the plan ID, digest and opaque launch key before starting. On a subsequent invocation use `client.runs.getByKey(key)` or retry the original start payload. Resolving a fresh plan and reusing a bound key returns a conflict. The embedded host requires a trusted caller. It has no network listener unless you explicitly call `listen`.

A [route](index.d.mts) binds the repository, selected contents, exact writable paths, task, provider, upstream if applicable, model, sandbox, budget and verification command. Change the operator-defined `revision` whenever account bindings, adapter versions, templates, regions or other private settings change. The digest includes that revision and the command. Do not put credentials in the revision, spec or command. The registered task and file contents may be sent to a model.

- N1 uses Blood, E2B, M1 and OpenAI direct.
- N2 uses Blood, Vercel Sandbox, M1 and OpenAI direct.
- N3 uses Blood, E2B, M2 and OpenAI direct.
- N4 uses Blood, E2B, M1 and OpenRouter with a single pinned upstream.
- N5 uses Blood, Vercel Sandbox, M1 and Vercel AI Gateway. Gateway chooses the upstream.
- N6 uses Blood, Vercel Sandbox, M1 and OpenRouter with a single pinned upstream.
- N7–N28 cover the later providers and the Docker and Boat sandboxes. See the [resolver](core/resolver.blood) for each row.

M1 and M2 are catalog slots. Supply the actual provider model name as `model` and optionally `slot: 'M2'`. The worker records the returned model ID. It cannot certify identical weights across providers. Only exact registered specs are accepted. The offline resolver continues to reject all cloud launches.

### Optional route settings

| Setting | Effect |
| --- | --- |
| `stream` | Reads the model response as a stream. Text goes to the host's `onDelta` callback and is never stored or sent over HTTP. Tool arguments are used only after the whole response validates. |
| `parallelReads` | Offers `read_many`, which reads two to four files at once from one snapshot. |
| `preserveReasoning` | Echoes `reasoning_details` / `reasoning` back on multi-turn tool calls for non-OpenAI providers. Off by default (assistant text is still preserved). |
| `exec` | Opt-in allowlist (`{ allow, timeoutMs?, maxOutputBytes? }`) letting the model run allowlisted executables inside a warm, isolated `deny-all` dev sandbox with journaled files synced before each run. Guest file mutations are discarded, and the dev VM is deleted on finish or cancellation. |
| `compactHistory` | Once tool history passes about 96 KiB (or half of `pricing.maxInputTokens`, if less), leaves out file reads, searches and command output that a later edit or repeated call replaced. The last four turns, external tool results and the journal are never touched. Trims happen in a few large steps, so the prompt-cache prefix survives between them. On by default in `launch()` and templates unless `preserveReasoning` is set, off in registered routes. |
| `finalOnly` | Removes `run_recipe` and allocates one guest, for the final check. |
| `pricing` | Reserves the worst-case price before each call and refuses a call that could pass the cap. Amounts are integer millionths of a dollar. This is a local estimate, not an invoice, and excludes sandbox cost. |
| `rateLimitRetries` | Resends a model request after HTTP 429 only, with backoff that honors `Retry-After` and stops at the run deadline. Off by default. Other failures are never resent. |
| `harness` | Runs [OpenCode or Codex](external/README.md) instead of the Blood loop. The host still journals the files and verifies them in a fresh guest. You must supply `connect`. |

### Hand a run to another route

`host.handoff(runId, spec, { idempotencyKey })` continues a finished, unsuccessful run on another registered route. Both routes must have the same source, task and writable paths. Journaled file edits move across, and the final patch covers the whole change from the original source. The model conversation, tool history and guest state do not move. The new run gets its own limits, so each handoff can spend up to a full new budget. Its result includes `continuedFrom`.

## Use selected repository files

For a trusted local repository use the [Git reader](host/git.mjs) as part of your route. Choose files explicitly, including any needed read-only context. The reader uses Git objects at the pinned commit. It never writes to the checkout or follows a worktree symlink.

```js
import { readGitSource } from './index.mjs'
const source = readGitSource({
  cwd: '/absolute/path/to/repo',
  commit: process.env.COMMIT_SHA,
  paths: ['src/units.json', 'README.md']
})
// Spread ...source into the route with writable: ['src/units.json'].
// Supply the corresponding task and a trusted recipe for those paths.
```

This worker accepts up to 500 regular UTF-8 files, 1 MiB per file and 4 MiB for the encoded snapshot including metadata. Names use ASCII letters, digits, underscores, periods and hyphens, with no leading dots. Leave out `paths` to load the whole tree at that commit, skipping links, submodules, binary files and unsupported names. There is no dependency installation, Git credential or submodule expansion. The broker supports exact unique multiline replacement and whole-file writes. Creating files needs `allowCreate` and deleting them needs `deleteFile`. Review the exported unified diff before applying it. Test executable permissions and repository metadata separately.

## Run the opt-in cloud example

**This can incur real charges.** The [live example](examples/live.mjs) sends only the [tiny units task](examples/units.mjs) to the configured accounts. Set provider-side spend limits first. This example records observed tokens and uses a call limit. Set `AGENT_PRICE_INPUT`, `AGENT_PRICE_OUTPUT` (US dollars per million tokens) and `AGENT_MAX_USD` to cap estimated inference spend. Without them, dollar cost remains unknown. No cloud account is necessary for the test suite.

1. From this directory use `npm ci --ignore-scripts --include=optional` and `make build`. Check `npm ls --depth=0`. The two official SDKs are optional and loaded lazily.
2. Set `AGENT_PROVIDER` to `openai-direct`, `vercel-gateway` or `openrouter`, plus `AGENT_MODEL_KEY`, `AGENT_MODEL` and a nonsecret `AGENT_REVISION`. Select a Chat Completions model with tool calling. For OpenRouter also set `AGENT_UPSTREAM`. Gateway works only with Vercel Sandbox, and refuses even zero-cost models when the account has no credit.
3. Set `AGENT_SANDBOX=e2b` with `E2B_API_KEY`, or `AGENT_SANDBOX=vercel` with `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` and `VERCEL_TOKEN`. Use a sandbox image containing Node. No tokens go on the command line.
4. Run `node examples/live.mjs --live units-attempt-1` once. The sample allows eight model calls, 8,192 output tokens per call and a 300-second wall budget. It allocates one VM, for the final check. Use `--live-sandbox` instead of `--live` to test only the sandbox with scripted model replies and no model key. The same key looks up the original run in the same local database. A different key starts a separate billable attempt.
5. Inspect the result, usage, cleanup status and provider inventory. Confirm no active resources remain. An unresolved operation requires inspection before launching any replacement.

## Live evidence

Checked on 28 December 2026 with `@vercel/sandbox` 5.4.1, one vCPU and the default image.

- **A full task passed.** `tencent/hy4.1-flash` on OpenRouter, pinned to Tencent, fixed the units file through the Blood harness. It made four streamed calls (list, read, apply_patch, finish) with 3,352 input and 173 output tokens. A fresh Vercel Sandbox verified the patch and was deleted, and a separate lookup returned 404. The run took 10.4 seconds, of which inference was 6.8 and the sandbox step 3.5. The price cap was on, and estimated inference cost was $0.000285 at list price. This is one run of one tiny task.
- **Vercel Sandbox passed.** With scripted model replies, the full SDK path created a guest, uploaded and read back the files, ran the check, exported the patch and deleted the guest. A separate lookup returned 404. Creation and setup took 0.96 seconds, and the whole sandbox step took 3.4 seconds. This is one sample. A separate probe confirmed that an outbound request from the guest failed.
- **Vercel AI Gateway was refused.** The one live model request returned HTTP 402 because the account balance was zero.
- **The free INTELLECT-4 pool was full.** `prime-intellect/intellect-4:free` streamed one valid tool call in 0.4 seconds, and the harness ran the tool. Every other request across seven runs returned HTTP 429 from the upstream's shared free pool. Each run ended as `inference_rejected` with nothing unresolved, and no sandbox was created.
- **Fixed as a result.** The driver used a directory that the current image does not have, and the test double hid it. A definite provider refusal is now a finished failure, `inference_rejected`, with nothing left to reconcile.
- **Not checked live.** Larger tasks, OpenAI direct, E2B, OpenCode and Codex.

## HTTP and CLI

For a trusted single-project development environment call `await listen({ host, token })` with a random bearer token of at least 32 printable characters. Use the returned `baseUrl` with the client. A successful launch schedules local execution independent of the client socket. Close the listener with `await service.close()` before closing the host. The server binds to 127.0.0.1 only, with a 1 MiB request body cap. It has no tenant isolation, public TLS, distributed queue or global capacity limits.

The [CLI](client/cli.mjs) reads `CLOUD_AGENT_URL` and `CLOUD_AGENT_TOKEN`. Run `node client/cli.mjs --help` for the argument order. Use `plan` with a JSON file containing an exact host spec, then `start` with the returned ID, digest and launch key. Use `recover` with the key. Use `inspect`, `events`, `result`, `patch` and `cancel` with the run ID. Events are paged NDJSON with an optional exclusive sequence cursor. Patch output requires successful verification. Exit codes include 2 for input errors, 3 for denied access, 4 for unsuccessful results, 5 for transport or service failure, 6 for interruptions and 7 for pending results.

## Recovery and operational limits

- Keep the SQLite file private. It contains plaintext file contents and model/tool history. The default database is in memory. Use a persistent file and the same registrations to resume after restarting.
- Each edit and tool receipt commit together. The worker saves an intent before inference or VM allocation. A competing worker sees the pending intent and stops. A process that exits between completed operations can resume through `host.drain(runId)`. Restarting a listener does not automatically requeue old runs.
- For an outstanding operation, reconcile provider usage and VM inventory first. After confirming the original worker has stopped, use `host.interrupt(runId, pending.id)` to seal an interrupted receipt. This does not destroy a remote resource. The drivers report the provider ID at allocation, but a crash before the create response can leave the ID unknown.
- Cancellation signals the active worker in the same process. Other processes observe persisted cancellation on settlement. A provider may finish outstanding work. Cleanup is attempted even after cancellation. A successful SDK teardown is not independent proof of billing termination.
- Each check uploads and reads back the committed files in a fresh guest, runs the fixed command and requests teardown. No guest filesystem changes or raw command logs are imported. The credibility of a check depends on the operator's recipe. Prefer protected tests outside writable paths. Vercel may buffer logs internally. Keep recipes bounded.
- The worker serializes workspace snapshots (up to 500 files / 4 MiB) and communicates with the release Blood binaries over an 8 MiB framed persistent bridge. Portable sandbox specs (`micro|small|medium|large|xlarge`), orphan VM sweepers (`listActive`/`sweepOrphans`), SSE streaming (`/v1/runs/:id/stream`), completion webhooks, and external MCP/GitHub tools are wired end to end. Multi-tenant isolation and managed billing remain out of scope for the embedded local host.

### Live Boat Sandbox Verification (28 December 2026)

- **Driver & Isolation:** `createSandboxDriver({ id: 'boat', tier: 'small', credentials: { apiKey } })` resolved `small` -> `{ size: 'small' }` (1 vCPU, 2048 MB) and booted Boat VM `bx_rn9z43bg` in **1.29 s** with `networkPolicy: { mode: 'deny', inbound: 'boat-only' }` requested (a later test found that Boat accepts this policy but [does not block outbound traffic](README.md#live-against-rivet-and-libfx-vercel--boat)), Node `v24.22.1`, verified file write/readback, and confirmed delete (`X-Ascii-Confirm-Delete`).
- **Full End-to-End Agent Run (`run_91eddda5-f3d0-4da6-a783-9b5f9e398b1a`):** `launch()` with Blood harness + OpenRouter (`tencent/hy4.1-flash`, pinned `tencent`) + Boat Sandbox (`tier: 'small'`, `exec: { allow: ['node'] }`) fixed the pagination off-by-one + clamping bug in `paginate.mjs` in **23.8 s** (5 model calls, 10,083 input tokens / 6,976 cached, 2,366 output tokens, estimated model cost **$0.000686**), passed independent verification in a fresh Boat sandbox (`exitCode: 0`), and confirmed `0` leftover Boat sandboxes.
