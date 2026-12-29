# ONeg SDK (`oneg-sdk`)

Run the coding harness you want, on the AI provider you want, in the sandbox you want.

| You choose | Options |
| --- | --- |
| Harness | AgentRed, which ships with the SDK, or OpenCode, Codex, Claude Code, CritiqueCode, Aider, Goose, Hermes, OpenClaw, Pi or [your own](external/README.md#bring-your-own-cli) |
| AI provider | 16 with AgentRed, including failover between them. Other harnesses take the ones that speak their protocol |
| Sandbox | Vercel, E2B, Boat, Daytona, Docker, Fly, Modal or [your own driver](sandboxes/README.md) |

## Cloudflare Workers

Import `oneg` from `oneg-sdk/workers` and enable `nodejs_compat`. Pass a harness, a remote sandbox, a provider and a text workspace. The Worker handles model calls and returns the edited files without installing Blood or SQLite. For AgentRed, connect to a Node Cloud Host through `oneg-sdk/client`.

[Workers quickstart and sandbox requirements](WORKERS.md) · [Worker types](workers.d.mts)

## Bring your own harness

```js
import { createExternalHarness, createSandboxConnector } from 'oneg-sdk/external'

const connect = createSandboxConnector({
  sandbox: { id: 'boat', credentials: { apiKey: process.env.BOAT_API_KEY }, from: 'my-snapshot', binary: '/usr/local/bin/opencode' },
  harness: 'opencode', provider: 'openai-direct', apiKey: process.env.OPENAI_API_KEY, model: 'model-name'
})
const result = await createExternalHarness({ id: 'opencode', connect }).run({
  runId: 'run-1', task: 'Fix the failing test', model: 'model-name', provider: { id: 'openai-direct' },
  files: { 'sum.mjs': source }, writable: ['sum.mjs'], maxCalls: 20
})
```

The provider key stays in your process and the sandbox has no network while the agent works. See [external harnesses](external/README.md).

## AgentRed in five lines

The [typed SDK](index.d.mts) runs the native **AgentRed** (`blood`) coding harness with a [native tool broker](broker/README.md), a SQLite WAL worker, an ergonomic 5-line API ([`oneg()`](oneg.mjs)), and an optional authenticated loopback HTTP/SSE service. See the [cloud worker guide](CLOUD.md) for registered routes, Git source selection, CLI, crash recovery and opt-in vendor setup.


```js
import { oneg } from 'oneg-sdk'

const res = await oneg('Fix the off-by-one bug in paginate.mjs', {
  dir: './src',                            // or git: '.' or files: { ... }; supports include/exclude globs
  model: 'openrouter/tencent/hy4.1-flash', // 16 providers + multi-provider failover/fastest router
  sandbox: 'boat:small',                   // 7 sandboxes + 0 ms warm VM pools (`oneg.pool`)
  test: 'node --test',                     // checked in a clean VM; omit for 0 VMs, verifyMode: 'reuse' for 1
  budget: 0.05,                            // USD limit at assumed prices; set `pricing` for exact ones
  apply: true                              // writes changed files directly back to disk
})
console.log(res.ok, res.changedFiles, res.costUSD)
```

- **Verification you can rely on:** `oneg()` starts no verification VM when no `test`/`verify` is passed (`verifyMode: 'none'`). Otherwise it checks the returned files in a VM that no agent has used (`verifyMode: 'fresh'`). `verifyMode: 'reuse'` checks in the agent's own warm VM. That saves a boot, but the agent's commands could have changed the test runner there. `result.verification.mode` says which one ran.
- **Local secrets stay local:** with `dir`, files that Git ignores and untracked secrets such as `.env`, private keys and `credentials.json` are not loaded. `skippedFiles` names them. Pass a file in `files` to send it anyway.
- **Warm VM Pools (`oneg.pool` / `createSandboxPool`):** Keep clean microVMs pre-booted in the background for **0 ms** acquisition across concurrent runs (`const pool = oneg.pool('boat:small', { minWarm: 2 })`).
- **Persistent Cloud Sessions (`oneg.sandbox` / `createSandboxSession`):** Boot once, run `setup: 'npm ci'` once, execute commands directly, and run multiple agent tasks on the same warm VM with 0 ms boot and zero repeated installs.
- **Smart Provider Router (`oneg.router` / `createProviderRouter`):** Automatic failover, `'fastest'` rolling EMA latency routing, `'cheapest'` cost routing, `'round-robin'`, per-route model overrides, and circuit breakers across all 16 providers.
- **Streaming, profiles & parallel fan-out:** `oneg.stream(task, opts)`, `oneg.agent(defaults)`, `oneg.parallel(tasks, { concurrency })`, `onTool`, `onExecOutput`, and `res.apply()`. Full low-level control stays on [`launch()`](host/launch.mjs) and `createCloudHost()`.

## New in v0.4.0

### Large and private repositories

```js
const res = await oneg('Fix the flaky date test', {
  repo: 'my-org/my-repo',                  // uses GITHUB_TOKEN or GH_TOKEN if set
  ref: 'main',
  model: 'openrouter/tencent/hy4.1-flash',
  sandbox: 'vercel:small',
  test: 'node --test'
})
console.log(res.patch)
```

With `repo`, or with `workspaceMode: 'sandbox'` and a `dir`, the files live in the sandbox and the file tools run there. The defaults allow 50,000 files and 128 MiB, and any file name Git allows, such as `.github/workflows/ci.yml` or `app/[id]/page.tsx`. This machine fetches the repository, so the Git token never enters the sandbox and is never written to a Git config. The sandbox image needs Node, and should have Git. See [sandbox workspaces](CLOUD.md#sandbox-workspaces) for what this mode cannot do.

Without it, the files are kept in the journal, with a limit of 500 files and 4 MiB. Names that the journal does not accept are left out and listed in `res.skippedFiles`.

### Pull requests

```js
const res = await oneg.pr('Fix the flaky date test', {
  repo: 'my-org/my-repo', model: 'openrouter/tencent/hy4.1-flash', sandbox: 'vercel:small', test: 'node --test'
})
console.log(res.pr?.url ?? res.prError?.message)
```

It opens a draft unless you pass `draft: false`. The description holds the summary, changed files, check result, tokens and cost. If GitHub refuses the pull request, the run keeps its result and `prError` says why. It does not commit binary files or changes to links and file modes. It also refuses changes to `.github` and other CI configuration, which would run with the project's secrets, unless you pass `allowCiChanges: true`. The description lists changed files that can run code, such as `package.json` and shell scripts, for review first.

### Structured results and read-only runs

```js
const { data } = await oneg('Which exported functions have no tests?', {
  dir: '.', model: 'openrouter/tencent/hy4.1-flash', readOnly: true,
  schema: {
    type: 'object', required: ['functions'], additionalProperties: false,
    properties: { functions: { type: 'array', items: { type: 'string' } } }
  }
})
console.log(data) // { functions: ['...'] }
```

The model must return a value that fits the schema, or it is asked again. `oneg()` refuses a schema with keywords it cannot check. A check that takes too long fails: all the `pattern` matches of one result share 250 ms. A read-only run has no editing tools and starts no sandbox. Your own tools and MCP servers still run, so leave out any that change things.

### Forks

```js
const first = await oneg(task, { dir: '.', model: 'openrouter/tencent/hy4.1-flash', database: 'runs.sqlite' })
const second = await oneg.fork(first.runId, {
  database: 'runs.sqlite', atStep: 3, model: 'anthropic/claude-sonnet-4-6', hint: 'Keep the public API unchanged.'
})
```

A fork keeps the first `atStep` model turns, restores the files as they were then, and goes on from there on the same or another model. The original run does not change.

### Subagents

```js
const res = await oneg('Rename the config option everywhere', {
  dir: '.', model: 'anthropic/claude-sonnet-4-6', budget: 0.5,
  subagents: {
    scout: { description: 'Finds code', model: 'openrouter/tencent/hy4.1-flash', readOnly: true, budget: 0.05 }
  }
})
```

The model gets a `delegate` tool. A subagent sees the current files but not the conversation, and its edits come back as a patch for the parent to apply. Its cost counts against the parent's budget. `maxDepth` limits how far delegation can nest (default 2).

### Hooks

```js
await oneg(task, {
  dir: '.', model: 'openrouter/tencent/hy4.1-flash',
  hooks: {
    beforeTool: ({ name, args }) => name === 'delete_file' ? { deny: true, reason: 'Do not delete files.' } : undefined,
    approveTool: async ({ name, args }) => await askSomeone(name, args), // true allows
    afterModel: event => console.log(event)
  }
})
```

`beforeTool` may also return `{ modifyArgs }`. `approveTool` is asked only about calls that can change something, and anything other than a clear yes denies the call. So does a hook that throws or passes its timeout (`timeoutMs`, 30 seconds by default).

### Traces

Pass `telemetry: { otlpEndpoint: 'https://collector.example.com' }` to send one OpenTelemetry trace for each finished run, as OTLP over HTTP. It contains no task text, tool arguments or results unless you set `captureContent: true`. With `headers`, the endpoint must use https, except on this machine.

### Terminal

```sh
oneg "Fix the failing parser test" --dir . --sandbox boat:small --test "node --test" --apply
oneg "Where is the retry logic?" --read-only
oneg "Fix the flaky date test" --repo my-org/my-repo --test "node --test" --pr
```

Run `oneg --help` for every option. The outcome goes to stdout and progress to stderr. Set `ONEG_MODEL` and `ONEG_SANDBOX` for defaults.

### Fewer tokens

These are on by default in `oneg()`. Set one to `false` to turn it off. In `launch()` and registered routes they are off unless you ask for them.

| Option | Effect |
| --- | --- |
| `promptCache` | Marks the stable part of each request for the provider's cache. `res.cacheHitRate` reports the share read from it. |
| `concisePrompt` | A shorter system prompt that leaves out what the tool definitions already say. |
| `repoMap` | Puts a map of at most 6 KiB in the first message: files, the main names they define, and your `AGENTS.md` or `CLAUDE.md`. |
| `skills` | Finds `SKILL.md` folders in `.agents/skills`, `.claude/skills`, `.opencode/skills` and `skills`, lists them in the repo map, and gives the agent a read-only `skill` tool. A long skill is read in pages, and a skill with `disable-model-invocation: true` is left out. Ignored files and links are not read. In a run without a sandbox workspace the dot folders can be read but their scripts cannot be run. On by default in `oneg()`, where a tool of your own named `skill` takes its place. Off elsewhere and with an external harness. To fork such a run, pass the same `dir` or `skillFiles` again. |
| `compactLarge` | Shortens old, large tool results once the history is long. The journal keeps the full text. |
| `enhancedTools` | Several edits in one patch, line anchors, search options, `move_file`, and up to 16 calls in one turn. |
| `syncMode: 'delta'` | Uploads only edited files to a sandbox that is already running. Set `'full'` to upload everything before each command. |

Their effect on real token use has not been measured yet. The live numbers below are from v0.3.0.

## Open ecosystem coverage

Two demos work without credentials. The original fixture reopens a database after an edit and verifies the recovered patch. The cloud demo exercises all five tools over HTTP with a simulated provider and simulated guests.

- **16 model providers ([`providers/`](providers/README.md)):** `openrouter`, `openai-direct`, `openai-responses`, `anthropic`, `google`, `vercel-gateway`, `openai-compatible`, plus 9 built-in presets (`groq`, `together`, `deepseek`, `xai`, `fireworks`, `mistral`, `cerebras`, `ollama`, `lmstudio`) and `parseModelSpec()`.
- **7 sandbox drivers ([`sandboxes/`](sandboxes/README.md)):** `boat`, `vercel`, `e2b`, `daytona`, `fly`, `modal`, and local `docker`, with **portable compute tiers** (`micro`, `small`, `medium`, `large`, `xlarge`) and `parseSandboxShorthand()`.
- **11+ coding harnesses ([`external/`](external/README.md)):** native **AgentRed** (`blood`), plus external CLI adapters for `opencode`, `codex`, `claude-code`, `critique-code` ([`@critiquedotsh/harness`](https://github.com/repath500/critique-code)), `aider`, `goose`, `amp`, `hermes`, `openclaw`, `pi`, and `createCustomHarness()` via `createSandboxConnector()`.
- **External tools & agent-facing MCP ([`tools/`](tools/README.md), [`agent/`](agent/README.md)):** stdio & HTTP/SSE MCP client, host-side scoped GitHub read/write tools, and the turnkey stdio MCP server (`oneg-mcp` / `turnkeep-mcp`) so coding agents can start, fork and review cloud agents, or have one open a pull request.
- **Workspace skills ([`host/skills.mjs`](host/skills.mjs)):** discovers `SKILL.md` folders with YAML frontmatter, lists them compactly in the repo map, and serves each skill and its supporting files on demand through the read-only `skill` tool without changing the Blood tool set.

**Verification status:** Live end-to-end runs of v0.3.0 have passed on **Boat Sandbox** and **Vercel Sandbox** with `tencent/hy4.1-flash` on OpenRouter ([live evidence](CLOUD.md#live-evidence)). The features new in v0.4.0 have been tested only offline: sandbox workspaces against a local folder with real Git and Node, and pull requests, prompt caching and traces against simulated HTTP services. The 9 new provider presets, Daytona/Fly/Modal drivers, and Claude Code/Aider/Goose/Amp CLI adapters are verified with mocked HTTP, local shells (`sh` and `dash`), and scripted CLI processes — run a live smoke test with your own credentials before production use. The [product plan](../docs/cloud-agent-sdk/README.md) tracks remaining work.

## Run locally

Prerequisites are Blood 0.0.25, a supported native compiler toolchain, Node.js 22.19 or newer with the built-in SQLite module, Git and Make. Node may show an experimental SQLite warning. Use the [pinned Blood release](https://github.com/anomalyco/blood/releases/tag/v0.0.25) for your system. No npm dependencies, accounts or API keys are needed.

From the project root, with Blood on PATH or in the ignored local toolchain directory, run

```sh
make -C cloud-agent test
make -C cloud-agent demo
make -C cloud-agent cloud-demo
```

For a custom toolchain, pass an absolute path such as `make -C cloud-agent demo BLOOD=/absolute/path/to/blood`. The Makefile builds three native programs into the ignored bin directory. The demo creates and removes its own temporary database.

## How the offline restart demo works

1. The [client](client/) resolves the fixture spec through an injected fetch function. No HTTP listener is opened. The [Blood resolver](core/) checks harness, sandbox, model, provider and call budget. Only the local combination can start. Cloud candidates are planning records.
2. The [host](host/local.mjs) binds admission to the resolved plan and key. A repeat with the same key and payload returns the existing run. A changed payload conflicts.
3. The [Blood engine](harness/) replays completed model and tool facts and emits one decision. The [fixture](host/fixture.mjs) supplies scripted model responses and a deliberately narrow tool surface. One permitted file, a digest-checked inline replacement and a fixed check recipe are the only workspace operations.
4. The host commits each local step, workspace and ordered events together. Reopening the database recovers the last committed state. A client can page through events after its own last applied sequence.
5. The host checks the final tree with code outside the editable file. A successful result contains a patch and a verification receipt. The integration test applies the patch with Git in a fresh temporary directory and compares the resulting verification digest.

The caller drives the local worker explicitly with `host.step(runId)` or `host.drain(runId)`. If the launch response is lost, use `client.runs.getByKey(key)`. To retry a launch directly, reuse the original plan ID, digest and key. Calling `client.run` again resolves a new plan and conflicts with a key already used. See [the complete example](examples/recover.mjs), [restart tests](tests/offline.test.mjs) and [process exit test](tests/crash.test.mjs).

## Measure local overhead

Run `make -C cloud-agent bench` for the [offline benchmark](examples/bench.mjs). After five warmups it reports median and p95 wall times for 1,000 individual native decisions and 125 complete scripted repairs. Each decision goes over a persistent length-framed stdio bridge to the release Blood binary (`BLOOD_NATIVE_MODE=oneshot` forces a fresh process per call). A repair includes plan resolution, admission, SQLite WAL commits, simulated tools, verification and the result read. On Apple silicon with Node 22.23.2, a decision takes about `0.018 ms` and a complete repair `0.84 ms` at the median, the same as in v0.3.0. Before the persistent bridge they took `0.679 ms` and `8.85 ms`.

### Larger workspaces

The same command also runs [bench-workspace.mjs](examples/bench-workspace.mjs): 300 files (2.4 MB), a database on disk, 46 scripted model calls, ten edits and ten commands. The model and the sandbox are simulated, so this is the time the SDK itself adds.

| | v0.3.0 | v0.4.0 |
| --- | ---: | ---: |
| Median time, 8 runs | 1,542 ms | **92 ms** |
| Files uploaded to the sandbox | 3,000 | **309** |
| Database size | 10.4 MB | **3.1 MB** |

Most of the time came from saving and sending the whole workspace on every step. Now each step writes only what changed, and the broker keeps the files between calls. The gain depends on the size of the workspace, and a small one sees almost none of it. v0.4.0 also commits with SQLite's `synchronous = NORMAL` by default instead of `FULL`. That made no difference here: with `FULL` the median was 91 ms.

### Against libfx

Run `npm ci --ignore-scripts` in `benchmarks/`, then `make -C cloud-agent compare`. The [comparison](benchmarks/libfx.mjs) gives libfx 0.0.21 and the Blood host the same scripted HTTP model, decisions and in-memory files. It measures engine overhead, not task quality, sandboxes or real models. One run of 100 samples on Apple silicon with Node 22.23.2 gave these times. The baseline row is from before the persistent bridge.

| Engine | 5 model calls (p50 / p95) | 21 model calls (p50 / p95) |
| --- | ---: | ---: |
| libfx engine, no storage | 8.85 / 9.54 ms | 34.72 / 36.18 ms |
| libfx agent, local files | 17.57 / 19.14 ms | 35.38 / 42.03 ms |
| Blood host, SQLite (baseline, one-shot binaries) | 21.43 / 23.19 ms | 91.55 / 95.65 ms |
| Blood host, SQLite (v0.3.0) | 9.73 ms p50 | 37.99 ms p50 |
| **Blood host, SQLite (v0.4.0)** | **9.84 / 11.29 ms** | **37.36 / 40.15 ms** |

On 5 calls the Blood host takes 1.8× less time than `libfx agent`. On 21 calls it takes about 6% more. v0.4.0 is within noise of v0.3.0 here, because the files are tiny. The engines store different records, so treat the durable rows as a guide and not a storage benchmark.

### Live, against Rivet and libfx (Vercel + Boat)

These runs used v0.3.0. v0.4.0 has not been measured live.

[benchmarks/live.mjs](benchmarks/live.mjs) gives four engines the same [three repairs](benchmarks/fixtures.mjs), model (`tencent/hy4.1-flash`, pinned to Tencent) and hidden checks across 3 repetitions each (36 live runs on 28 December 2026). Full raw trials are in [2026-12-28-oneg-sweep.json](benchmarks/results/2026-12-28-oneg-sweep.json) (prior baseline in [2026-12-28-hy4.json](benchmarks/results/2026-12-28-hy4.json) and intermediate run in [2026-12-28-hy4-improved.json](benchmarks/results/2026-12-28-hy4-improved.json)).

| | **ONeg + AgentRed (Boat)** | **ONeg + AgentRed (Vercel)** | Rivet + OpenCode (Vercel) | Vercel `libfx` (Vercel) |
| --- | ---: | ---: | ---: | ---: |
| Passed hidden check | **9 / 9 (100%)** | **9 / 9 (100%)** | 8 / 9 (89%) | **9 / 9 (100%)** |
| Overall median time | **24.3 s** | 35.7 s | 32.6 s | 28.7 s |
| Median time, `pages` | **20.9 s** (5 calls) | 22.5 s (5 calls) | 22.0 s (5 calls) | 26.7 s (6 calls) |
| Median time, `index` | **24.3 s** (4 calls) | 35.7 s (6 calls) | 41.3 s (8 calls) | 28.7 s (8 calls) |
| Median time, `csv` | 43.1 s (7 calls) | 44.0 s (6 calls) | 41.9 s (7 calls, 2/3) | **39.5 s** (7 calls) |
| Median verify VM time | **1.71 s** | 3.32 s | N/A | N/A |
| Median input tokens | **10,165** | 13,091 | 48,633 | 13,269 |
| Total model cost (9 runs) | $0.0381\* | $0.0217 | $0.0362 (8 runs) | **$0.0191** |

\*One Boat `csv` trial used 24 calls ($0.0249) and still passed via verify-on-budget-exhaustion; Boat's **median** per-task costs were $0.00124 (`pages`), $0.00161 (`index`), and $0.00297 (`csv`) — 2×–3.7× cheaper than Rivet's medians ($0.00305 / $0.00602 / $0.00538).

- **P0/P1 AgentRed upgrades cut `csv` time by 2.4× and eliminated failures.** `csv` median dropped from `99.0 s` / `106.6 s` (2/3 pass) to `43.1 s` on Boat and `44.0 s` on Vercel with **6/6 (100%) pass** and only 1 tool rejection across all 18 ONeg runs.
- **Boat vs. Vercel Sandbox lifecycle** ([benchmarks/sandbox-bench.mjs](benchmarks/sandbox-bench.mjs), [2026-12-28-sandbox-bench.json](benchmarks/results/2026-12-28-sandbox-bench.json), 3 reps each on `small`):
  - **Boat:** `1,127 ms` boot, **`308 ms`** 5-file sync (3.5× faster), **`113 ms`** exec (2.1× faster), **`119 ms`** teardown (6.3× faster) -> **`1,963 ms`** total lifecycle (1.77× faster). These Boat numbers come from the `default` size (4 vCPU, 8 GB) with open outbound traffic, not from `small` with a block: up to v0.4.0 our driver sent `size` and `networkPolicy`, which Boat ignores, instead of `type` and `network`. The driver now sends the right fields and returns a VM only after Boat reports the block as enforced. On 29 December 2026 no test address could be reached from such a VM.
  - **Vercel:** **`880 ms`** boot, `1,082 ms` sync, `234 ms` exec, `751 ms` teardown -> `3,471 ms` total lifecycle, with strict outbound deny-egress verified (`outboundBlocked: true` on 3/3 runs).
- **Setup choices.** Costs use undiscounted list prices ($0.07/M in, $0.281/M out) and exclude sandbox charges. Rivet's published Vercel adapter does not match the current Vercel SDK, so this uses an equivalent with a server token; one Rivet `csv` trial failed during `opencode export` JSON parsing. `libfx` runs use our tools and system prompt so they compare loop overhead rather than `fx` as a full product.

## New subsystems

- **Fast Cloud Agent API (`oneg.mjs`, `session.mjs`):** `oneg(task, opts)`, `oneg.stream()`, `oneg.agent(defaults)`, `oneg.parallel()`, `oneg.pool()` (`0 ms` warm microVM pools), `oneg.sandbox()` (persistent cloud sandbox sessions with one-time `setup` and multi-task reuse), `oneg.router()` (failover / fastest / cheapest multi-provider routing with circuit breakers), `verifyMode: 'none' | 'reuse' | 'fresh'`, `include`/`exclude` globs, live `onExecOutput` streaming, concurrent external tool batching, and `res.apply()` / `apply: true`.
- **7 Sandbox Drivers & Portable Tiers ([`sandboxes/README.md`](sandboxes/README.md), [`sandboxes/tiers.mjs`](sandboxes/tiers.mjs)):** Zero-dependency REST/CLI drivers for `boat`, `daytona`, `fly`, `modal`, and `docker` (plus optional-SDK `vercel` and `e2b`), portable tier resolution (`micro` | `small` | `medium` | `large` | `xlarge`), and multi-provider ranking (`resolveSandboxSpec`, `selectSandboxProvider`, `getSandboxCatalog`).
- **16 Model Providers & 11+ Harnesses ([`providers/presets.mjs`](providers/presets.mjs), [`external/README.md`](external/README.md)):** First-class presets for `groq`, `together`, `deepseek`, `xai`, `fireworks`, `mistral`, `cerebras`, `ollama`, and `lmstudio`, plus CLI adapters for `opencode`, `codex`, `claude-code`, `critique-code`, `aider`, `goose`, `amp`, `hermes`, `openclaw`, `pi`, and `createCustomHarness()`.
- **MCP Client, GitHub Access & External Tools ([`tools/`](tools/README.md)):** Connect stdio or Streamable HTTP/SSE MCP servers (`connectMcpServer`), scoped host-side GitHub read/write tools (`createGitHubTools`), and custom tools (`createExternalToolRegistry`) directly into Blood runs via `oneg({ mcp, github, tools })` or `launch({ mcpServers, github, tools })`.
- **Agent-Facing SDK & MCP Server ([`agent/`](agent/README.md)):** `getCapabilities()`, `createAgentToolset()`, and executable `oneg-mcp` stdio MCP server (alias `turnkeep-mcp`) so Claude Code, Codex, OpenCode, Gemini, or another AgentRed agent can inspect all 16 providers / 7 sandboxes and spawn verified cloud agents in one call.

## Boundaries

- The SQLite store is for a trusted local user and synthetic data. No multi-tenant identity, encryption, external side-effect guarantee or production durability is implied. By default a power loss can lose the last commits. Pass `synchronous: 'FULL'` to prevent that.
- Costs are estimates. Without `pricing`, `oneg()` prices a `budget` at an assumed $0.15 per million input tokens and $0.60 per million output tokens, so pass real rates when the limit matters.
- The host communicates with release Blood binaries over a persistent length-framed stdio worker (`BLOOD_NATIVE_MODE=oneshot` restores one-process-per-decision mode). The JSON contract remains observable and fixtures reproducible.
- The fixture is fixed. Changing the task, source, model or policy cannot cause arbitrary code execution. The separate cloud worker requires an explicitly registered route.
- The [harness plan](../docs/cloud-agent-sdk/native-harness.md) covers inference, broader tools, crash recovery and the libfx comparison. This demo establishes local replay and patch correctness only.
