# Turnkeep Agent SDK & MCP Server (`cloud-agent/agent`)

Zero-dependency agent-facing interface and turnkey stdio MCP server (`oneg-mcp`, also installed as `turnkeep-mcp`) so coding agents (Claude Code, Codex, OpenCode, Gemini, or another Blood agent) can inspect capabilities, choose sandbox tiers, and spin up durable, independently verified cloud coding agents in a single tool call.

## Use from any coding agent via MCP

Add `oneg-mcp` to your agent's MCP config (credentials stay strictly in server environment variables and are never exposed to the calling agent):

```json
{
  "mcpServers": {
    "oneg": {
      "command": "node",
      "args": ["./cloud-agent/agent/mcp-server.mjs"],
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

The package is not on npm. After `make -C cloud-agent build` you can install it from the checkout with `npm install /path/to/LeemerLabs/cloud-agent` and use `"command": "npx", "args": ["oneg-mcp"]` instead.

Tool calls run side by side, so `cloud_agent_status` and `cloud_agent_cancel` answer while a launch with `wait: true` is still running.

### Exposed MCP tools

| Tool | Purpose |
| --- | --- |
| `cloud_agent_capabilities` | Inspect harnesses, providers, sandboxes, portable tiers, built-in tools, and configured env flags (boolean only, zero secrets) |
| `cloud_agent_select_sandbox` | Preview and rank which configured sandbox provider (`boat`, `vercel`, `e2b`, `daytona`, `fly`, `modal`, `docker`) best fits a portable tier or custom resource spec |
| `cloud_agent_launch` | Launch an isolated, journaled cloud agent from inline files or pinned Git commit, with optional verification, `exec`, GitHub access, and `wait: true/false` |
| `cloud_agent_list` | List active and completed runs |
| `cloud_agent_status` | Get current phase, pending operation, and metadata for a run |
| `cloud_agent_events` | Paginate durable journal events |
| `cloud_agent_result` | Fetch the final verified outcome, changed files, unified diff (`patch`), usage, estimated model cost (null without a price card) and sandbox cleanup status |
| `cloud_agent_cancel` | Cancel an in-flight run and tear down its sandbox |

## Programmatic usage

```js
import { createAgentToolset, getCapabilities } from 'oneg-sdk/agent'

const caps = getCapabilities()
const toolset = createAgentToolset({
  defaults: {
    model: 'tencent/hy4.1-flash',
    sandboxTier: 'medium'
  }
})

const launched = await toolset.execute('cloud_agent_launch', {
  task: 'Fix pagination off-by-one bug in paginate.mjs',
  files: { 'paginate.mjs': '...' },
  verify: ['node', '--test'],
  wait: true
})
await toolset.close()
```
