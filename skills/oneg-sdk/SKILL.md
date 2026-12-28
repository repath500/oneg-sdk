---
name: oneg-sdk
description: Set up, configure, and launch durable cloud coding agents with LeemerLabs ONeg SDK and the AgentRed Blood harness across 7 model providers (OpenRouter, OpenAI, Anthropic, Google, Vercel AI Gateway, OpenAI-compatible) and 4 sandboxes (Boat, Vercel Sandbox, E2B, Docker), including portable compute tiers, MCP/GitHub tools, and the turnkey MCP server.
---

# ONeg SDK & AgentRed Setup Skill

Use this skill whenever the user wants to install, configure, or launch cloud coding agents with **ONeg SDK** and its native **AgentRed** harness (by LeemerLabs).

## 1. Prerequisites & Build

Requirements: **Node.js >= 22.19** (built-in `node:sqlite`), **Git**, **Make**, and **Blood 0.0.25** (pinned release). Core SDK, Boat Sandbox, MCP client, GitHub tools, and Agent SDK require **zero runtime npm dependencies**.

```bash
# Install directly from GitHub
npm install github:repath500/oneg-sdk

# Or clone locally and run all 355 tests (80 Blood + 275 Node)
git clone https://github.com/repath500/oneg-sdk.git
cd oneg-sdk
make test

# Run zero-credential offline crash-recovery & simulated cloud demos
make demo
make cloud-demo
```

Optional vendor SDKs (only needed if using Vercel Sandbox or E2B; Boat and Docker need no npm packages):

```bash
npm install --no-save @vercel/sandbox@5.4.1 e2b@2.68.0
```

## 2. Configure Credentials (Host-Side Only)

Provider API keys **always stay on the host** and are never injected into sandboxes.

- **Model provider (pick one or more):**
  - `OPENROUTER_API_KEY` (OpenRouter — 300+ models, pinned upstream)
  - `ANTHROPIC_API_KEY` (Anthropic Messages API)
  - `OPENAI_API_KEY` (OpenAI Chat Completions or Responses API)
  - `GOOGLE_API_KEY` or `GEMINI_API_KEY` (Google Gemini)
  - `AI_GATEWAY_API_KEY` or `VERCEL_OIDC_TOKEN` (Vercel AI Gateway)
  - `OPENAI_COMPATIBLE_API_KEY` + `OPENAI_BASE_URL` (vLLM, Ollama, Together, Groq)
- **Sandbox provider (pick one or more):**
  - `BOAT_API_KEY` (Boat Sandbox — fastest VM sync/exec/teardown; zero npm deps)
  - `VERCEL_TOKEN` (or `VERCEL_OIDC_TOKEN`) + `VERCEL_PROJECT_ID` + `VERCEL_TEAM_ID` (Vercel Sandbox — strict verified outbound deny-egress)
  - `E2B_API_KEY` (E2B Firecracker microVMs)
  - Local Docker daemon (`id: 'docker'`, hardened `--network=none --cap-drop=ALL`)
- **Optional integrations:**
  - `GITHUB_TOKEN` or `GH_TOKEN` (host-side scoped GitHub tools with `allowedRepos`)

## 3. Launch a Verified Cloud Coding Agent in Code

```js
import { launch } from 'oneg-sdk'

const job = await launch({
  // Pass inline files OR a pinned local git commit:
  // git: { cwd: process.cwd(), commit: 'HEAD' },
  files: {
    'paginate.mjs': 'export const paginate = (items, page = 1, size = 10) => items.slice(page * size, (page + 1) * size)\n'
  },
  task: 'Fix the off-by-one bug in paginate.mjs so page 1 starts at index 0, test with node, and finish.',
  model: 'tencent/hy4.1-flash',
  provider: {
    id: 'openrouter',
    upstream: 'tencent',
    apiKey: process.env.OPENROUTER_API_KEY
  },
  sandbox: {
    id: 'boat', // or 'vercel', 'e2b', 'docker'
    credentials: { apiKey: process.env.BOAT_API_KEY }
  },
  sandboxTier: 'small', // portable: 'micro' | 'small' | 'medium' | 'large' | 'xlarge'
  exec: { allow: ['node'] },
  verify: ['node', '--input-type=module', '-e', "import assert from 'node:assert/strict'; import { paginate } from './paginate.mjs'; assert.deepEqual(paginate([1,2,3], 1, 2), [1,2]);"],
  multiTool: true,
  maxRepairRounds: 1,
  pricing: {
    inputMicrosPerMillion: 70_000,
    outputMicrosPerMillion: 281_000,
    maxInputTokens: 32_768,
    inferenceMicrosUSD: 25_000 // $0.025 hard spending cap
  }
})

try {
  const result = await job.wait()
  console.log(result.outcome, result.verification, result.cleanup)
  console.log(result.patch) // clean unified git diff
} finally {
  await job.close()
}
```

## 4. Add MCP Servers & Scoped GitHub Access to Cloud Agents

Pass `mcpServers`, `github`, or `tools` directly into `launch()` — AgentRed routes them deterministically through the Blood reducer and cleans up child processes on `job.close()`:

```js
const job = await launch({
  // ...files, task, model, provider, sandbox
  github: {
    token: process.env.GITHUB_TOKEN,
    allowedRepos: ['my-org/my-repo'],
    allowWrite: false // set true to enable comments, branches, PRs
  },
  mcpServers: [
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
      "args": ["oneg-mcp"],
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
- **Choose the right sandbox:** Use **Boat** for fastest VM file sync/exec/teardown (`1.96 s` lifecycle median) and **Vercel Sandbox** when strict verified outbound deny-egress is required.
- **Always call `await job.close()`** in a `finally` block and check `result.cleanup === 'confirmed'`.
- **Reproduce benchmarks locally:** `make -C cloud-agent bench` (native Blood speed) and `make -C cloud-agent compare` (local durable overhead vs. `libfx`).
