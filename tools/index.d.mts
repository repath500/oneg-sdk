export type FetchLike = typeof fetch

export type JsonSchema = Record<string, unknown>

export interface ToolExecutionOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export class ToolError extends Error {
  readonly code: string
  readonly status?: number | null
  readonly rpcCode?: number
  constructor(
    code: string,
    message: string,
    options?: { status?: number | null; rpcCode?: number; cause?: unknown }
  )
}

export const MCP_PROTOCOL_VERSION: '2025-03-26'
export const DEFAULT_TIMEOUT_MS: number
export const DEFAULT_MAX_OUTPUT_BYTES: number
export const DEFAULT_MAX_RESULT_BYTES: number
export const SAFE_TOOL_NAME: RegExp
export const RESERVED_BUILTIN_TOOLS: ReadonlySet<string>

export interface McpBaseConfig {
  name: string
  timeoutMs?: number
  maxOutputBytes?: number
  allowTools?: string[] | ReadonlySet<string>
  denyTools?: string[] | ReadonlySet<string>
}

export interface McpStdioConfig extends McpBaseConfig {
  transport: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string | undefined>
  cwd?: string
}

export interface McpHttpConfig extends McpBaseConfig {
  transport: 'http'
  url: string
  headers?: Record<string, string>
  token?: string
  fetch?: FetchLike
}

export type McpServerConfig = McpStdioConfig | McpHttpConfig

export interface McpToolInfo {
  readonly name: string
  readonly rawName: string
  readonly server: string
  readonly description: string
  readonly parameters: JsonSchema
}

export interface McpContentItem {
  type: string
  text?: string
  [key: string]: unknown
}

export interface McpCallToolResult {
  isError: boolean
  content: McpContentItem[]
  structuredContent?: unknown
  text: string
}

export interface McpClient {
  readonly name: string
  readonly protocolVersion: string
  readonly tools: readonly McpToolInfo[]
  callTool(
    toolName: string,
    args?: Record<string, unknown>,
    options?: ToolExecutionOptions
  ): Promise<McpCallToolResult>
  close(): Promise<void>
}

export function connectMcpServer(config: McpServerConfig): Promise<McpClient>

export interface GitHubToolsConfig {
  token: string
  allowedRepos: string[]
  allowWrite?: boolean
  apiBaseUrl?: string
  fetch?: FetchLike
  timeoutMs?: number
  maxResultBytes?: number
}

export interface ToolDefinitionEntry {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchema
  execute(args: Record<string, unknown>, options?: ToolExecutionOptions): Promise<unknown>
}

export interface GitHubToolsHandle {
  readonly tools: readonly ToolDefinitionEntry[]
  readonly names: ReadonlySet<string>
  readonly allowWrite: boolean
  readonly allowedRepos: readonly string[]
  has(name: string): boolean
  execute(
    name: string,
    args?: Record<string, unknown>,
    options?: ToolExecutionOptions
  ): Promise<string>
}

export function createGitHubTools(config: GitHubToolsConfig): GitHubToolsHandle

export interface OpenAIToolDefinition {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: JsonSchema
  }
}

export interface ExternalToolRegistryOptions {
  custom?: ToolDefinitionEntry[]
  github?: GitHubToolsConfig
  mcpServers?: McpServerConfig[]
  maxResultBytes?: number
}

export interface ToolExecutionErrorResult {
  error: string
  message: string
}

export interface ExternalToolRegistry {
  readonly definitions: readonly OpenAIToolDefinition[]
  readonly names: ReadonlySet<string>
  has(name: string): boolean
  execute(
    name: string,
    args?: Record<string, unknown>,
    options?: ToolExecutionOptions
  ): Promise<string | ToolExecutionErrorResult>
  close(): Promise<void>
}

export function createExternalToolRegistry(
  options?: ExternalToolRegistryOptions
): Promise<ExternalToolRegistry>

export function formatMcpToolName(serverName: string, toolName: string, forceHash?: boolean): string
export function redactSecrets(input: unknown, secrets?: string[]): string
export function boundJsonResult(value: unknown, maxBytes?: number): string
