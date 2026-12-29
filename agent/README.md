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
        "ONEG_MODEL": "openrouter/tencent/hy4.1-flash",
        "ONEG_SANDBOX": "boat:small"
      }
    }
  }
}
```

### Settings

| Variable | Meaning |
| --- | --- |
| `ONEG_MODEL`, `ONEG_PROVIDER` | Defaults for launches that name none |
| `ONEG_SANDBOX`, `ONEG_SANDBOX_TIER` | Default sandbox and size. Without it the server picks a configured one |
| `ONEG_DATABASE` | Journal file. Without it, runs are lost when the server stops, and a fork cannot change the model |
| `ONEG_REPOS` | Repositories that the server's GitHub token may read, separated by commas: `owner/repo` or `owner/*`. A `repo` that is not listed is fetched without the token, so it has to be public |
| `ONEG_PR_REPOS` | Repositories that `cloud_agent_pr` and GitHub write tools may change, and that may be read. Without it, none |
| `ONEG_GIT_ROOTS` | Folders whose Git repositories a caller may load with `git.cwd`, separated like `PATH`. Without it, the folder the server was started in, unless that is `/` or your home folder |
| `ONEG_URL`, `ONEG_TOKEN` | Use a running cloud worker instead of launching here |

The `TURNKEEP_` names from before v0.4.0 still work. If both are set, `ONEG_` wins.

The package is not on npm. After `make -C cloud-agent build` you can install it from the checkout with `npm install /path/to/LeemerLabs/cloud-agent` and use `"command": "npx", "args": ["oneg-mcp"]` instead.

Arguments are checked against the published schema, and anything else is refused. A caller names a provider or sandbox by its ID and cannot set base URLs, programs or network policy.

Tool calls run side by side, so `cloud_agent_status` and `cloud_agent_cancel` answer while a launch with `wait: true` is still running.

### Exposed MCP tools

| Tool | Purpose |
| --- | --- |
| `cloud_agent_capabilities` | Inspect harnesses, providers, sandboxes, portable tiers, built-in tools, and configured env flags (boolean only, zero secrets) |
| `cloud_agent_select_sandbox` | Preview and rank which configured sandbox provider (`boat`, `vercel`, `e2b`, `daytona`, `fly`, `modal`, `docker`) best fits a portable tier or custom resource spec |
| `cloud_agent_launch` | Launch an isolated, journaled cloud agent from inline files, a pinned Git commit or a GitHub `repo` and `ref`, with optional verification, `exec`, GitHub access, `readOnly`, a result `schema`, and `wait: true/false` |
| `cloud_agent_list` | List active and completed runs |
| `cloud_agent_status` | Get current phase, pending operation, and metadata for a run |
| `cloud_agent_events` | Paginate durable journal events |
| `cloud_agent_result` | Fetch the final verified outcome, changed files, unified diff (`patch`), usage, estimated model cost (null without a price card) and sandbox cleanup status |
| `cloud_agent_cancel` | Cancel an in-flight run and tear down its sandbox |
| `cloud_agent_fork` | Start a new run from a point of an earlier one, with an optional hint. Another model or provider needs `ONEG_DATABASE` |
| `cloud_agent_pr` | Run an agent on a GitHub repository and open a pull request, as a draft by default. Refuses changes to `.github` and other CI configuration. Needs `GITHUB_TOKEN` or `GH_TOKEN` with write access |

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
