---
name: oneg-sdk
description: Set up and launch cloud coding agents with LeemerLabs ONeg SDK (v0.4.0), which runs AgentRed or another coding harness on your choice of AI provider and sandbox: large repositories in the sandbox, pull requests, structured results, read-only runs, forks, subagents, hooks, OpenTelemetry, the oneg CLI, warm VM pools, persistent sessions, multi-provider failover routing, 16 model providers, 7 sandboxes, 7+ harnesses, portable compute tiers, MCP/GitHub tools, and the turnkey MCP server.
---

# ONeg SDK & AgentRed Setup Skill

Use this skill whenever the user wants to install, configure, or launch cloud coding agents with **ONeg SDK** (by LeemerLabs). ONeg runs a coding harness on a chosen AI provider and sandbox: its own **AgentRed** harness through `oneg()`, or OpenCode, Codex, Claude Code, Hermes and others through `createSandboxConnector` (see the external harness guide, `external/README.md`).

## Cloudflare Workers

Use `oneg-sdk/workers` with Wrangler's `nodejs_compat` flag. No native build is needed for an external CLI. Call `oneg(task, { harness, sandbox, provider, apiKey, model, files, writable, maxCalls, ctx, signal })` inside the request, reading secrets from bindings. OpenRouter takes an optional `upstream` to pin one host. Vercel, Boat, Fly, Daytona and Modal require a preinstalled `sandbox.binary`. E2B can install pinned OpenCode or Codex. For AgentRed or Docker, use `createClient` from `oneg-sdk/client` with a Node Cloud Host. See `WORKERS.md` before using the Node instructions below.

## 1. Prerequisites & Build

Requirements: **Node.js >= 22.19** (built-in `node:sqlite`), **Git**, **Make**, and **Blood 0.0.25** (pinned release). Core SDK, Boat/Daytona/Fly/Modal/Docker drivers, all 16 model providers, MCP client, GitHub tools, and Agent SDK require **zero runtime npm dependencies**.

```bash
# Install directly from GitHub and compile AgentRed in Blood
npm install github:repath500/oneg-sdk
make -C node_modules/oneg-sdk build

# Or clone locally and run the Blood and Node test suites
git clone https://github.com/repath500/oneg-sdk.git
cd oneg-sdk
make test

# Run zero-credential offline crash-recovery & simulated cloud demos
make demo
make cloud-demo
```

Optional vendor SDKs (only needed if using Vercel Sandbox or E2B; Boat, Daytona, Fly, Modal, and Docker need no npm packages):

```bash
npm install --no-save @vercel/sandbox@5.4.1 e2b@2.68.0
```

## 2. Configure Credentials (Host-Side Only)

Provider API keys **always stay on the host** and are never injected into sandboxes.

- **Model provider (16 built-in — pick one or more):**
  - `OPENROUTER_API_KEY` (OpenRouter — 300+ models; it picks the host unless you set `provider.upstream`)
  - `ANTHROPIC_API_KEY` (Anthropic Messages API)
  - `OPENAI_API_KEY` (OpenAI Chat Completions or Responses API)
  - `GOOGLE_API_KEY` or `GEMINI_API_KEY` (Google Gemini)
  - `AI_GATEWAY_API_KEY` or `VERCEL_OIDC_TOKEN` (Vercel AI Gateway)
  - `GROQ_API_KEY` (Groq), `TOGETHER_API_KEY` (Together), `DEEPSEEK_API_KEY` (DeepSeek), `XAI_API_KEY` (xAI), `FIREWORKS_API_KEY` (Fireworks), `MISTRAL_API_KEY` (Mistral), `CEREBRAS_API_KEY` (Cerebras)
  - Local (no key required): `OLLAMA_BASE_URL` (default `http://127.0.0.1:11434/v1`), `LMSTUDIO_BASE_URL` (default `http://127.0.0.1:1234/v1`)
  - Custom: `OPENAI_COMPATIBLE_API_KEY` + `OPENAI_BASE_URL` (vLLM, LiteLLM, custom endpoints)
- **Sandbox provider (7 built-in — pick one or more):**
  - `BOAT_API_KEY` (Boat Sandbox — live-verified, fastest VM sync/exec/teardown; zero npm deps)
  - `VERCEL_TOKEN` (or `VERCEL_OIDC_TOKEN`) + `VERCEL_PROJECT_ID` + `VERCEL_TEAM_ID` (Vercel Sandbox — live-verified, strict outbound deny-egress)
  - `E2B_API_KEY` (E2B Firecracker microVMs)
  - `DAYTONA_API_KEY` (Daytona REST API; mock/shell-tested — smoke-test live before production)
  - `FLY_API_TOKEN` + `FLY_APP_NAME` (Fly Machines; use a dedicated app with no secrets; mock/shell-tested)
  - `MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET` + `MODAL_BASE_URL` (Modal via your REST gateway; mock/shell-tested)
  - Local Docker daemon (`id: 'docker'`, hardened `--network=none --cap-drop=ALL`)
- **Optional integrations:**
  - `GITHUB_TOKEN` or `GH_TOKEN` (host-side scoped GitHub tools with `allowedRepos`)

## 3. Launch a Fast Cloud Coding Agent in 5 Lines (`oneg()`)

```js
import { oneg } from 'oneg-sdk'

const res = await oneg('Fix the off-by-one bug in paginate.mjs so page 1 starts at index 0.', {
  dir: './src',                              // supports include/exclude globs, or git: '.' or files: { ... }
  model: 'openrouter/tencent/hy4.1-flash',   // or 'anthropic/claude-sonnet-4-6', 'groq/llama-3.3-70b-versatile', 'ollama/qwen2.5-coder'
  sandbox: 'boat:small',                     // or 'vercel:small', 'e2b:medium', 'daytona:large', 'fly:small', 'docker', or oneg.pool(...)
  test: 'node --test',                       // checked in a clean VM; omit for 0 VMs. verifyMode: 'reuse' checks in the agent's own VM: faster, weaker
  budget: 0.05,                              // USD limit at assumed prices; see "budget" below
  apply: true                                // writes changed files straight back to disk (or call res.apply())
})

console.log(res.ok, res.changedFiles, res.costUSD)
```

### Warm VM Pools, Persistent Sessions & Smart Failover Routing

```js
import { oneg } from 'oneg-sdk'

// 1. 0 ms VM acquisition for high-throughput or parallel agents
const pool = oneg.pool('boat:small', { minWarm: 2, maxWarm: 6 })

// 2. Automatic failover / fastest-latency routing with circuit breakers
const router = oneg.router({
  strategy: 'fastest', // 'failover' | 'fastest' | 'cheapest' | 'round-robin'
  routes: [
    { provider: { id: 'groq', apiKey: process.env.GROQ_API_KEY }, model: 'llama-3.3-70b-versatile' },
    { provider: { id: 'openrouter', upstream: 'tencent', apiKey: process.env.OPENROUTER_API_KEY }, model: 'tencent/hy4.1-flash' }
  ]
})

// 3. Persistent sandbox session: run setup once, run multiple agent tasks with 0 ms boot
const box = await oneg.sandbox(pool, { dir: './app', setup: 'npm ci' })
try {
  const r1 = await box.run('Fix auth middleware', { provider: router, model: 'tencent/hy4.1-flash', test: 'npm test' })
  const r2 = await box.run('Add rate-limit test', { provider: router, model: 'tencent/hy4.1-flash', test: 'npm test' })
  await box.apply() // write all changes back to ./app
} finally {
  await box.close()
  await pool.close()
}
```

If a command run with `box.exec()` changes files (a formatter, a code generator), the next `box.run()` picks those changes up. Use `await box.sync()` or `box.exec(cmd, { sync: true })` to see them in `box.files` at once.

### Pick the Right Mode

| The user wants | Use |
| --- | --- |
| A change in a small folder (up to 500 files, 4 MiB) | `dir: './src'`. Files that Git ignores and untracked secrets are left out and named in `res.skippedFiles` |
| A change in a GitHub repository | `repo: 'owner/name'`, optional `ref` |
| A large local folder, or one with names like `.github/…` or `app/[id]/…` | `dir: '.', workspaceMode: 'sandbox'` |
| A pull request | `oneg.pr(task, { repo, … })`: a draft by default. Check `res.pr`, then `res.prError`. Changes to `.github` and other CI files need `allowCiChanges: true` |
| An answer and no changes | `readOnly: true`. No sandbox starts |
| Data in a fixed shape | `schema: { … }` (JSON Schema), then read `res.data` |
| To retry from the middle of a run | `database: 'runs.sqlite'` on the first run, then `oneg.fork(runId, { database, atStep, model, hint })` |
| Cheap helpers for a costly model | `subagents: { scout: { description, model, readOnly: true, budget } }` |
| To approve or block tool calls | `hooks: { beforeTool, approveTool }` |
| Traces | `telemetry: { otlpEndpoint }` |

```js
import { oneg } from 'oneg-sdk'

const res = await oneg.pr('Fix the flaky date test', {
  repo: 'my-org/my-repo',        // needs GITHUB_TOKEN or GH_TOKEN with write access
  model: 'openrouter/tencent/hy4.1-flash',
  sandbox: 'vercel:small',       // the image needs Node, and should have Git
  test: 'node --test',
  budget: 0.25
})
console.log(res.pr?.url ?? res.prError?.message)
```

With `repo` or `workspaceMode: 'sandbox'`, edits are lost if the sandbox dies or the run hits its time limit, so set `wallSeconds` generously. Such runs cannot be forked.

Always check `res.ok` and `res.skippedFiles`, which names the files the agent did not get.

### From the Terminal

```sh
oneg "Fix the failing parser test" --dir . --sandbox boat:small --test "node --test" --apply
oneg "Where is the retry logic?" --read-only
oneg "Fix the flaky date test" --repo my-org/my-repo --test "node --test" --pr
```

Set `ONEG_MODEL` or pass `--model`. `--json` prints the whole result, and `--diff` only the patch. Exit codes: 0 success, 2 bad arguments, 4 the run or pull request did not succeed, 5 could not run, 6 cancelled or interrupted.

### Reusable Agent Profiles & Bounded Parallel Runs

```js
import { oneg } from 'oneg-sdk'

const fixer = oneg.agent({
  model: 'openrouter/tencent/hy4.1-flash',
  sandbox: 'boat:small',
  github: 'my-org/my-repo', // read-only; use 'my-org/my-repo:write' to allow PRs
  budget: 0.05
})

const results = await fixer.parallel([
  { task: 'Fix pagination bounds', dir: './packages/paging', test: 'node --test' },
  { task: 'Fix CSV quote escaping', dir: './packages/csv', test: 'node --test' }
], { concurrency: 2 })
```

### Full Control with `launch()` & `await using`

Need streaming, custom pricing cards, external harnesses (`claudeCode`, `critiqueCode`, `aider`, `goose`, `amp`, `hermes`, `openclaw`, `pi`, `createCustomHarness`), or explicit SQLite journal paths? Use `launch()`:

```js
import { launch } from 'oneg-sdk'

await using job = await launch({
  git: { cwd: process.cwd(), commit: 'HEAD' },
  task: 'Fix pagination bounds and run tests.',
  model: 'tencent/hy4.1-flash',
  provider: { id: 'openrouter', upstream: 'tencent', apiKey: process.env.OPENROUTER_API_KEY },
  sandbox: { id: 'boat', credentials: { apiKey: process.env.BOAT_API_KEY } },
  sandboxTier: 'small',
  exec: { allow: ['node'] },
  prewarmSandbox: true,
  verify: 'node --test',
  multiTool: true,
  maxRepairRounds: 1
})

const result = await job.wait()
console.log(result.outcome, result.verification, result.cleanup, result.patch)
```

## 4. Add MCP Servers & Scoped GitHub Access to Cloud Agents

Pass `mcp` / `mcpServers`, `github`, or `tools` into `oneg()` or `launch()` — AgentRed routes them deterministically through the Blood reducer and cleans up child processes automatically:

```js
const res = await oneg('Inspect issue #42 and fix the failing parser test.', {
  git: '.',
  model: 'anthropic/claude-sonnet-4-6',
  sandbox: 'vercel:small',
  test: 'node --test',
  github: 'my-org/my-repo', // or { token, allowedRepos: ['my-org/my-repo'], allowWrite: true }
  mcp: [
    {
      name: 'docs',
      transport: 'http', // or 'stdio' with { command, args }
      url: 'https://mcp.example.com/v1',
      token: process.env.DOCS_MCP_TOKEN
    }
  ]
})
```

## 5. Let Your Coding Agent Spawn Cloud Agents via MCP

Add the built-in stdio MCP server (`oneg-mcp`) to Claude Code, Codex, Cursor, OpenCode, or Antigravity:

```json
{
  "mcpServers": {
    "oneg": {
      "command": "npx",
      "args": ["--no-install", "oneg-mcp"],
      "env": {
        "OPENROUTER_API_KEY": "${OPENROUTER_API_KEY}",
        "BOAT_API_KEY": "${BOAT_API_KEY}",
        "ONEG_MODEL": "openrouter/tencent/hy4.1-flash",
        "ONEG_SANDBOX": "boat:small"
      }
    }
  }
}
```

Exposed MCP tools: `cloud_agent_capabilities`, `cloud_agent_select_sandbox`, `cloud_agent_launch`, `cloud_agent_list`, `cloud_agent_status`, `cloud_agent_events`, `cloud_agent_result`, `cloud_agent_cancel`, `cloud_agent_fork`, and `cloud_agent_pr`.

- `cloud_agent_launch` also takes `repo`, `ref`, `readOnly` and `schema`.
- `cloud_agent_fork` can change the model only when `ONEG_DATABASE` names a journal file.
- `cloud_agent_pr` needs `GITHUB_TOKEN` or `GH_TOKEN`. List the repositories it may change in `ONEG_PR_REPOS=owner/a,owner/b`; without it, none. `ONEG_REPOS` lists the private ones that a launch may read, and `ONEG_GIT_ROOTS` the local folders for `git.cwd`.
- The older `TURNKEEP_*` names still work.

## 6. Operational Best Practices

- **Never print or commit secrets.** Pass API keys only via environment variables or secret files read inside commands.
- **Know what a budget means:** without `pricing`, `budget` uses assumed prices ($0.15 in, $0.60 out per million tokens). Pass the model's real rates for a limit that holds.
- **Do not claim live results for v0.4.0:** its new features are tested offline only. Run one small live task before relying on them.
- **Verify webhooks with `X-Turnkeep-Signature-V2`:** it signs `<X-Turnkeep-Timestamp>.<body>`, so a receiver can refuse a replay. The older `X-Turnkeep-Signature` cannot show one.
- **Use https:** the client refuses a `token` over `http:` except on loopback. `allowInsecureHttp: true` sends it in the clear.
- **Choose the right sandbox:** **Boat** and **Vercel Sandbox** both block outbound traffic, and the Boat driver returns a VM only after Boat confirms the block. Boat needs a plan or account with network controls. Note that Daytona, Fly, and Modal drivers are unit/shell-tested and should be smoke-tested live before production use.
- **Always close handles:** `oneg()` closes automatically; with `launch()`, use `await using job = ...` or `await job.close()` in a `finally` block and check `result.cleanup === 'confirmed'`.
- **Reproduce benchmarks locally:** `make -C cloud-agent bench` (SDK overhead on a tiny and a 300-file workspace) and `make -C cloud-agent compare` (local durable overhead vs. `libfx`).
