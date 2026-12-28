---
name: oneg-sdk
description: Set up, configure, and launch durable cloud coding agents with LeemerLabs ONeg SDK (v0.2.0) and the AgentRed Blood harness across 16 model providers, 7 sandboxes (Boat, Vercel Sandbox, E2B, Daytona, Fly, Modal, Docker), 7+ harnesses (AgentRed, OpenCode, Codex, Claude Code, Aider, Goose, Amp, custom), portable compute tiers, MCP/GitHub tools, and the turnkey MCP server.
---

# ONeg SDK & AgentRed Setup Skill

Use this skill whenever the user wants to install, configure, or launch cloud coding agents with **ONeg SDK** and its native **AgentRed** harness (by LeemerLabs).

## 1. Prerequisites & Build

Requirements: **Node.js >= 22.19** (built-in `node:sqlite`), **Git**, **Make**, and **Blood 0.0.25** (pinned release). Core SDK, Boat/Daytona/Fly/Modal/Docker drivers, all 16 model providers, MCP client, GitHub tools, and Agent SDK require **zero runtime npm dependencies**.

```bash
# Install directly from GitHub and compile AgentRed in Blood
npm install github:repath500/oneg-sdk
make -C node_modules/oneg-sdk build

# Or clone locally and run all 444 tests (81 Blood + 363 Node)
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
  - `OPENROUTER_API_KEY` (OpenRouter — 300+ models, pinned upstream)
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

## 3. Launch a Verified Cloud Coding Agent in 5 Lines (`oneg()`)

```js
import { oneg } from 'oneg-sdk'

const res = await oneg('Fix the off-by-one bug in paginate.mjs so page 1 starts at index 0.', {
  dir: './src',                              // or git: '.' or files: { 'paginate.mjs': '...' }
  model: 'openrouter/tencent/hy4.1-flash',   // or 'anthropic/claude-sonnet-4-6', 'groq/llama-3.3-70b-versatile', 'ollama/qwen2.5-coder'
  sandbox: 'boat:small',                     // or 'vercel:small', 'e2b:medium', 'daytona:large', 'fly:small', 'docker'
  test: 'node --test',                       // auto-enables sandbox exec + fresh-VM final verification
  budget: 0.05,                              // hard USD ceiling
  prewarm: true                              // boots dev VM in parallel with Turn 1 inference
})

console.log(res.ok, res.verified, res.costUSD, res.patch)
```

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

Need streaming, custom pricing cards, external harnesses (`claudeCode`, `aider`, `goose`, `amp`, `createCustomHarness`), or explicit SQLite journal paths? Use `launch()`:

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
        "TURNKEEP_MODEL": "tencent/hy4.1-flash",
        "TURNKEEP_SANDBOX_TIER": "small"
      }
    }
  }
}
```

Exposed MCP tools: `cloud_agent_capabilities`, `cloud_agent_select_sandbox`, `cloud_agent_launch`, `cloud_agent_list`, `cloud_agent_status`, `cloud_agent_events`, `cloud_agent_result`, and `cloud_agent_cancel`.

## 6. Operational Best Practices

- **Never print or commit secrets.** Pass API keys only via environment variables or secret files read inside commands.
- **Choose the right sandbox:** Use **Boat** for fastest VM file sync/exec/teardown (`1.96 s` lifecycle median) and **Vercel Sandbox** when strict verified outbound deny-egress is required. Note that Daytona, Fly, and Modal drivers are unit/shell-tested and should be smoke-tested live before production use.
- **Always close handles:** `oneg()` closes automatically; with `launch()`, use `await using job = ...` or `await job.close()` in a `finally` block and check `result.cleanup === 'confirmed'`.
- **Reproduce benchmarks locally:** `make -C cloud-agent bench` (native Blood speed) and `make -C cloud-agent compare` (local durable overhead vs. `libfx`).
