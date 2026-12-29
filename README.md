# ONeg SDK (`oneg-sdk`) · AgentRed Blood Harness

The [typed SDK](index.d.mts) runs the native **AgentRed** (`blood`) coding harness with a [native tool broker](broker/README.md), a SQLite WAL worker, an ergonomic 5-line API ([`oneg()`](oneg.mjs)), and an optional authenticated loopback HTTP/SSE service. See the [cloud worker guide](CLOUD.md) for registered routes, Git source selection, CLI, crash recovery and opt-in vendor setup.

## 5-line quickstart (`v0.3.0`)

```js
import { oneg } from 'oneg-sdk'

const res = await oneg('Fix the off-by-one bug in paginate.mjs', {
  dir: './src',                            // or git: '.' or files: { ... }; supports include/exclude globs
  model: 'openrouter/tencent/hy4.1-flash', // 16 providers + multi-provider failover/fastest router
  sandbox: 'boat:small',                   // 7 sandboxes + 0 ms warm VM pools (`oneg.pool`)
  test: 'node --test',                     // reuses prewarmed dev VM by default (1 VM total); omit for 0 VMs!
  budget: 0.05,                            // hard USD ceiling
  apply: true                              // writes changed files directly back to disk
})
console.log(res.ok, res.changedFiles, res.costUSD)
```

- **0-VM / 1-VM speed-first execution:** `oneg()` skips verification VMs completely when no `test`/`verify` is passed (`verifyMode: 'none'`), reuses the prewarmed dev VM when `test`+`exec` are active (`verifyMode: 'reuse'`), and supports strict isolated verification (`verifyMode: 'fresh'`) on demand.
- **Warm VM Pools (`oneg.pool` / `createSandboxPool`):** Keep clean microVMs pre-booted in the background for **0 ms** acquisition across concurrent runs (`const pool = oneg.pool('boat:small', { minWarm: 2 })`).
- **Persistent Cloud Sessions (`oneg.sandbox` / `createSandboxSession`):** Boot once, run `setup: 'npm ci'` once, execute commands directly, and run multiple agent tasks on the same warm VM with 0 ms boot and zero repeated installs.
- **Smart Provider Router (`oneg.router` / `createProviderRouter`):** Automatic failover, `'fastest'` rolling EMA latency routing, `'cheapest'` cost routing, `'round-robin'`, per-route model overrides, and circuit breakers across all 16 providers.
- **Streaming, profiles & parallel fan-out:** `oneg.stream(task, opts)`, `oneg.agent(defaults)`, `oneg.parallel(tasks, { concurrency })`, `onTool`, `onExecOutput`, and `res.apply()`. Full low-level control stays on [`launch()`](host/launch.mjs) and `createCloudHost()`.

## Open ecosystem coverage

Two demos work without credentials. The original fixture reopens a database after an edit and verifies the recovered patch. The cloud demo exercises all five tools over HTTP with a simulated provider and simulated guests.

- **16 model providers ([`providers/`](providers/README.md)):** `openrouter`, `openai-direct`, `openai-responses`, `anthropic`, `google`, `vercel-gateway`, `openai-compatible`, plus 9 built-in presets (`groq`, `together`, `deepseek`, `xai`, `fireworks`, `mistral`, `cerebras`, `ollama`, `lmstudio`) and `parseModelSpec()`.
- **7 sandbox drivers ([`sandboxes/`](sandboxes/README.md)):** `boat`, `vercel`, `e2b`, `daytona`, `fly`, `modal`, and local `docker`, with **portable compute tiers** (`micro`, `small`, `medium`, `large`, `xlarge`) and `parseSandboxShorthand()`.
- **7+ coding harnesses ([`external/`](external/README.md)):** native **AgentRed** (`blood`), plus external CLI adapters for `opencode`, `codex`, `claude-code`, `aider`, `goose`, `amp`, and `createCustomHarness()` via `createSandboxConnector()`.
- **External tools & agent-facing MCP ([`tools/`](tools/README.md), [`agent/`](agent/README.md)):** stdio & HTTP/SSE MCP client, host-side scoped GitHub read/write tools, and the turnkey stdio MCP server (`oneg-mcp` / `turnkeep-mcp`) so coding agents can spin up verified cloud agents directly.

**Verification status:** Live end-to-end runs have passed on **Boat Sandbox** and **Vercel Sandbox** with `tencent/hy4.1-flash` on OpenRouter ([live evidence](CLOUD.md#live-evidence)). The 9 new provider presets, Daytona/Fly/Modal drivers, and Claude Code/Aider/Goose/Amp CLI adapters are verified with mocked HTTP, local shells (`sh` and `dash`), and scripted CLI processes — run a live smoke test with your own credentials before production use. The [product plan](../docs/cloud-agent-sdk/README.md) tracks remaining work.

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

Run `make -C cloud-agent bench` for the [offline benchmark](examples/bench.mjs). After five warmups it reports median and p95 wall times for 1,000 individual native decisions and 125 complete scripted repairs. Each decision goes over a persistent length-framed stdio bridge to the release Blood binary (`BLOOD_NATIVE_MODE=oneshot` forces a fresh process per call). A repair includes plan resolution, admission, SQLite WAL commits, simulated tools, verification and the result read. On Apple silicon with Node 22.23.2, persistent framing dropped decision latency from `0.679 ms` to `0.018 ms` p50 (38× faster) and full SQLite repairs from `8.85 ms` to `0.796 ms` p50 (11× faster).

### Against libfx

Run `npm ci --ignore-scripts` in `benchmarks/`, then `make -C cloud-agent compare`. The [comparison](benchmarks/libfx.mjs) gives libfx 0.0.21 and the Blood host the same scripted HTTP model, decisions and in-memory files. It measures engine overhead, not task quality, sandboxes or real models. One run of 100 samples on Apple silicon with Node 22.23.2 gave these medians (with `synchronous = FULL` WAL SQLite).

| Engine | 5 model calls (p50 / p95) | 21 model calls (p50 / p95) |
| --- | ---: | ---: |
| libfx engine, no storage | 8.72 / 9.19 ms | 34.37 / 35.87 ms |
| libfx agent, local files | 17.07 / 18.93 ms | 35.43 / 42.36 ms |
| Blood host, SQLite (baseline, one-shot binaries) | 21.43 / 23.19 ms | 91.55 / 95.65 ms |
| **Blood host, SQLite (persistent framing + coalesced drain)** | **9.58 / 10.67 ms** | **38.06 / 40.00 ms** |

Blood is now **1.8× faster than `libfx agent`** on 5-call runs and matches `libfx agent` on 21-call p95 while keeping full SQLite WAL durability. The engines store different records, so treat the durable rows as a guide and not a storage benchmark.

### Live, against Rivet and libfx (Vercel + Boat)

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
  - **Boat:** `1,127 ms` boot, **`308 ms`** 5-file sync (3.5× faster), **`113 ms`** exec (2.1× faster), **`119 ms`** teardown (6.3× faster) -> **`1,963 ms`** total lifecycle (1.77× faster). Note: Boat's API accepted `networkPolicy: { mode: 'deny' }` without error, yet an outbound `fetch("https://example.com")` still succeeded inside the guest.
  - **Vercel:** **`880 ms`** boot, `1,082 ms` sync, `234 ms` exec, `751 ms` teardown -> `3,471 ms` total lifecycle, with strict outbound deny-egress verified (`outboundBlocked: true` on 3/3 runs).
- **Setup choices.** Costs use undiscounted list prices ($0.07/M in, $0.281/M out) and exclude sandbox charges. Rivet's published Vercel adapter does not match the current Vercel SDK, so this uses an equivalent with a server token; one Rivet `csv` trial failed during `opencode export` JSON parsing. `libfx` runs use our tools and system prompt so they compare loop overhead rather than `fx` as a full product.

## New subsystems

- **Fast Cloud Agent API (`oneg.mjs`, `session.mjs`):** `oneg(task, opts)`, `oneg.stream()`, `oneg.agent(defaults)`, `oneg.parallel()`, `oneg.pool()` (`0 ms` warm microVM pools), `oneg.sandbox()` (persistent cloud sandbox sessions with one-time `setup` and multi-task reuse), `oneg.router()` (failover / fastest / cheapest multi-provider routing with circuit breakers), `verifyMode: 'none' | 'reuse' | 'fresh'`, `include`/`exclude` globs, live `onExecOutput` streaming, concurrent external tool batching, and `res.apply()` / `apply: true`.
- **7 Sandbox Drivers & Portable Tiers ([`sandboxes/README.md`](sandboxes/README.md), [`sandboxes/tiers.mjs`](sandboxes/tiers.mjs)):** Zero-dependency REST/CLI drivers for `boat`, `daytona`, `fly`, `modal`, and `docker` (plus optional-SDK `vercel` and `e2b`), portable tier resolution (`micro` | `small` | `medium` | `large` | `xlarge`), and multi-provider ranking (`resolveSandboxSpec`, `selectSandboxProvider`, `getSandboxCatalog`).
- **16 Model Providers & 7+ Harnesses ([`providers/presets.mjs`](providers/presets.mjs), [`external/README.md`](external/README.md)):** First-class presets for `groq`, `together`, `deepseek`, `xai`, `fireworks`, `mistral`, `cerebras`, `ollama`, and `lmstudio`, plus CLI adapters for `opencode`, `codex`, `claude-code`, `aider`, `goose`, `amp`, and `createCustomHarness()`.
- **MCP Client, GitHub Access & External Tools ([`tools/`](tools/README.md)):** Connect stdio or Streamable HTTP/SSE MCP servers (`connectMcpServer`), scoped host-side GitHub read/write tools (`createGitHubTools`), and custom tools (`createExternalToolRegistry`) directly into Blood runs via `oneg({ mcp, github, tools })` or `launch({ mcpServers, github, tools })`.
- **Agent-Facing SDK & MCP Server ([`agent/`](agent/README.md)):** `getCapabilities()`, `createAgentToolset()`, and executable `oneg-mcp` stdio MCP server (alias `turnkeep-mcp`) so Claude Code, Codex, OpenCode, Gemini, or another AgentRed agent can inspect all 16 providers / 7 sandboxes and spawn verified cloud agents in one call.

## Boundaries

- The SQLite store is for a trusted local user and synthetic data. Each run stores one small serialized snapshot. No multi-tenant identity, encryption, external side-effect guarantee or production durability is implied.
- The host communicates with release Blood binaries over a persistent length-framed stdio worker (`BLOOD_NATIVE_MODE=oneshot` restores one-process-per-decision mode). The JSON contract remains observable and fixtures reproducible.
- The fixture is fixed. Changing the task, source, model or policy cannot cause arbitrary code execution. The separate cloud worker requires an explicitly registered route.
- The [harness plan](../docs/cloud-agent-sdk/native-harness.md) covers inference, broader tools, crash recovery and the libfx comparison. This demo establishes local replay and patch correctness only.
