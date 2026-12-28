import type { CloudAgentClient } from '../client/index.mjs'
import type {
  ExecPolicy, LaunchOptions, Pricing, Provider, ProviderId, SandboxDriver, SandboxDriverId, SandboxTierName, launch
} from '../index.mjs'
import type { ExternalToolRegistry, GitHubToolsConfig, JsonSchema, McpServerConfig, ToolDefinitionEntry } from '../tools/index.mjs'

export type Env = Readonly<Record<string, string | undefined>>

export interface AgentToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: JsonSchema
}

export declare const AGENT_TOOL_DEFINITIONS: readonly AgentToolDefinition[]

/** Which credentials are set. Values are never returned. */
export interface DetectedEnvironment {
  providers: Record<ProviderId, boolean>
  sandboxes: Record<SandboxDriverId, boolean>
  integrations: { github: boolean, remoteServer: boolean }
}

export declare function detectEnvironment(env?: Env): DetectedEnvironment

export declare function getCapabilities(options?: {
  detectEnv?: boolean
  env?: Env
  sandboxCatalog?: Record<string, unknown>
}): {
  sdk: { name: string, version: string, tagline: string }
  environment?: DetectedEnvironment
  [key: string]: unknown
}

export interface AgentToolsetDefaults {
  model?: string
  provider?: LaunchOptions['provider']
  providerId?: ProviderId | 'auto'
  providerOrder?: ProviderId[]
  sandbox?: LaunchOptions['sandbox']
  sandboxId?: SandboxDriverId | 'auto'
  sandboxOrder?: SandboxDriverId[]
  sandboxTier?: SandboxTierName
  verify?: LaunchOptions['verify']
  exec?: ExecPolicy
  github?: GitHubToolsConfig
  mcpServers?: McpServerConfig[]
  tools?: ToolDefinitionEntry[]
  toolRegistry?: ExternalToolRegistry
  modelCalls?: number
  maxRepairRounds?: number
  wallSeconds?: number
  multiTool?: boolean
  allowCreate?: boolean
  database?: string
  pricing?: Pricing
}

export interface AgentToolset {
  readonly definitions: readonly AgentToolDefinition[]
  /** Rejects with an `Error` whose message has known secrets removed. */
  execute(name: string, args?: Record<string, unknown>, context?: { signal?: AbortSignal }): Promise<Record<string, unknown>>
  close(): Promise<void>
}

export declare function createAgentToolset(options?: {
  env?: Env
  defaults?: AgentToolsetDefaults
  client?: CloudAgentClient
  baseUrl?: string
  token?: string
  launchFn?: typeof launch
  sandboxCatalog?: Record<string, unknown>
  resolveSandboxExtra?: (config: Record<string, unknown>, input: { tier?: SandboxTierName, spec?: unknown }) => Record<string, unknown>
}): AgentToolset

export declare function resolveProviderConfigFromEnv(
  provider?: string | Provider | Record<string, unknown>, env?: Env, defaults?: AgentToolsetDefaults
): Provider | (Record<string, unknown> & { id: string, apiKey: string })

export declare function resolveSandboxConfigFromEnv(
  sandbox?: string | SandboxDriver | Record<string, unknown>, env?: Env, defaults?: AgentToolsetDefaults, spec?: unknown
): SandboxDriver | (Record<string, unknown> & { id: string, credentials: Record<string, unknown> })
