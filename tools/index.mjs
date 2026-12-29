/**
 * Zero-dependency Node 22 ESM external tools subsystem for cloud-agent:
 * MCP client (stdio & Streamable HTTP/SSE), host-side GitHub REST tools,
 * and unified external tool registry.
 */

export { MCP_PROTOCOL_VERSION, connectMcpServer } from './mcp-client.mjs'
export { createGitHubApi, createGitHubTools } from './github.mjs'
export {
  RESERVED_BUILTIN_TOOLS,
  combineToolRegistries,
  createCustomToolRegistry,
  createExternalToolRegistry,
} from './registry.mjs'
export {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_RESULT_BYTES,
  DEFAULT_TIMEOUT_MS,
  SAFE_TOOL_NAME,
  ToolError,
  boundJsonResult,
  formatMcpToolName,
  redactSecrets,
} from './helpers.mjs'
