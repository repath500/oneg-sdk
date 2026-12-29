export type FetchLike = typeof fetch

export type JsonSchema = Record<string, unknown>

export interface ToolExecutionOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** The rest is set when a run calls the tool. */
  runId?: string
  callId?: string
  /** Time left for the whole run. */
  remainingMs?: number
  /** The files as they are now. Do not change the object. */
  files?: Readonly<Record<string, string>>
  /** The original source, when the files live in the sandbox. */
  workspace?: unknown
  purse?: Purse
}

/** The run's budget, in millionths of a US dollar, for a tool that calls models itself. */
export interface Purse {
  /** Sets an amount aside and returns what was granted, which may be less, or Infinity without a limit. */
  take(wanted?: number): number
  /** Gives back what was not used of a grant. */
  settle(granted: number, used: number): void
  readonly spent: number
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

export interface GitHubApiConfig {
  token: string
  apiBaseUrl?: string
  fetch?: FetchLike
  timeoutMs?: number
}

/** A bounded GitHub REST client. It refuses redirects and removes the token from errors. */
export interface GitHubApi {
  request(method: string, path: string, options?: {
    query?: Record<string, string | number | boolean | undefined>, body?: unknown, signal?: AbortSignal, timeoutMs?: number
  }): Promise<any>
  readonly secrets: readonly string[]
}

export function createGitHubApi(config: GitHubApiConfig): GitHubApi

export interface GitHubToolsConfig extends GitHubApiConfig {
  allowedRepos: string[]
  allowWrite?: boolean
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

export function createCustomToolRegistry(
  custom?: ToolDefinitionEntry[],
  options?: { maxResultBytes?: number }
): ExternalToolRegistry

export function combineToolRegistries(
  ...registries: Array<ExternalToolRegistry | null | undefined>
): ExternalToolRegistry | null

export function formatMcpToolName(serverName: string, toolName: string, forceHash?: boolean): string
export function redactSecrets(input: unknown, secrets?: string[]): string
export function boundJsonResult(value: unknown, maxBytes?: number): string
