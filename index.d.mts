export * from './client/index.mjs'
import type { FetchLike, FinishedRunResult, RunEvent, RunHandle, RunRecord, RunSpec } from './client/index.mjs'
import type { ExternalHarness } from './external/index.mjs'
import type {
  ToolDefinitionEntry,
  ExternalToolRegistry,
  GitHubToolsConfig,
  McpServerConfig,
  OpenAIToolDefinition
} from './tools/index.mjs'
export {
  createExternalHarness,
  createSandboxConnector,
  ExternalHarnessError,
  guestConfig,
  claudeCode,
  aider,
  goose,
  amp,
  createCustomHarness
} from './external/index.mjs'
export type {
  CliAdapter,
  CliContext,
  CliInvocation,
  Connect,
  ConnectorSandbox,
  ExternalHarness,
  ExternalHarnessId,
  ExternalSession,
  GuestSandbox
} from './external/index.mjs'
export { oneg, parseModelString, parseSandboxString, readDirectoryFiles } from './oneg.mjs'
export type { OnegAgent, OnegFunction, OnegOptions, OnegParallelItem, OnegResult, OnegStreamEvent } from './oneg.mjs'
export { createSandboxSession, SandboxSessionError } from './session.mjs'
export type { SandboxExecResult, SandboxSession, SandboxSessionOptions } from './session.mjs'
export { createProviderRouter, ROUTER_STRATEGIES, DEFAULT_RETRY_STATUSES, DEFAULT_RETRY_CODES } from './providers/index.mjs'
export type { ProviderRouteSpec, ProviderRouter, ProviderRouterOptions, ProviderRouterRouteStats, RouterStrategy } from './providers/index.mjs'
export { createSandboxPool, SandboxPoolError } from './sandboxes/index.mjs'
export type { SandboxPool, SandboxPoolOptions, SandboxPoolStats } from './sandboxes/index.mjs'
export {
  connectMcpServer,
  createGitHubTools,
  createExternalToolRegistry,
  RESERVED_BUILTIN_TOOLS,
  MCP_PROTOCOL_VERSION,
  ToolError
} from './tools/index.mjs'
export type {
  ToolDefinitionEntry,
  ExternalToolRegistry,
  GitHubToolsConfig,
  McpServerConfig,
  OpenAIToolDefinition
} from './tools/index.mjs'

export {
  AGENT_TOOL_DEFINITIONS,
  detectEnvironment,
  getCapabilities,
  createAgentToolset,
  resolveProviderConfigFromEnv,
  resolveSandboxConfigFromEnv
} from './agent/index.mjs'
export { createMcpServerHandler, startMcpServer } from './agent/mcp-server.mjs'
export type { AgentToolDefinition, AgentToolset, AgentToolsetDefaults, DetectedEnvironment } from './agent/index.mjs'

type Files = Record<string, string>
type Tool = 'read' | 'read_many' | 'list' | 'search' | 'glob' | 'apply_patch' | 'write_file' | 'delete_file' | 'run_recipe' | 'exec' | (string & {})
type CallFact = { kind: 'call', callId: string, name: Tool, args: string }
type ResultFact = { kind: 'result', callId: string, name: Tool, args: string }
type ModelErrorFact = { kind: 'model_error', callId: '', name: '', args: string }
type DoneFact = { kind: 'done', callId: '', name: '', args: string }

export type ProviderPresetId =
  | 'groq'
  | 'together'
  | 'deepseek'
  | 'xai'
  | 'fireworks'
  | 'mistral'
  | 'cerebras'
  | 'ollama'
  | 'lmstudio'

export type ProviderId =
  | 'openai-direct'
  | 'openai-responses'
  | 'openrouter'
  | 'vercel-gateway'
  | 'anthropic'
  | 'google'
  | 'openai-compatible'
  | ProviderPresetId

export declare const PROVIDER_PRESETS: Readonly<Record<ProviderPresetId, Readonly<{
  baseUrl: string
  apiKeyEnv: string
  requiresApiKey: boolean
  capabilities: Readonly<{ chatCompletions: true, streaming: true, tools: true }>
}>>>

export declare const SUPPORTED_PROVIDERS: readonly ProviderId[]
export declare function parseModelSpec(spec: string): { provider: ProviderId, model: string, upstream?: string }

export interface AssistantContext {
  content?: string
  reasoning?: string
  reasoningContent?: string
  reasoningDetails?: Record<string, unknown>[]
  [key: string]: unknown
}

export interface ExecPolicy {
  allow: string[]
  timeoutMs?: number
  maxOutputBytes?: number
}

export interface Provider {
  readonly id: ProviderId
  readonly upstream?: string
  complete(input: {
    model: string
    task: string
    facts: (CallFact | ResultFact | ModelErrorFact)[]
    signal?: AbortSignal
    maxOutputTokens?: number
    stream?: boolean
    /** Provisional text. Tool arguments are never delivered in part. */
    onDelta?: (text: string) => void
    parallelReads?: boolean
    finalOnly?: boolean
    preserveReasoning?: boolean
    writeFile?: boolean
    deleteFile?: boolean
    glob?: boolean
    lineReads?: boolean
    optionalPatchDigest?: boolean
    multiTool?: boolean
    recoverableErrors?: boolean
    remainingCalls?: number
    /** Bytes of tool history above which obsolete output is left out of the request. */
    compactAbove?: number
    execAllow?: readonly string[]
    externalTools?: readonly OpenAIToolDefinition[]
    turnContext?: Record<string, AssistantContext>
  }): Promise<{
    model: string
    usage: { inputTokens: number, outputTokens: number, cachedInputTokens?: number, reasoningTokens?: number }
    fact?: CallFact | DoneFact
    facts?: CallFact[]
    modelError?: { code: string, message: string, callId?: string, name?: string }
    assistantContext?: AssistantContext
  }>
}

export declare function createProvider(options: {
  fetch?: FetchLike
  timeoutMs?: number
} & (
  | { id: 'openai-direct' | 'openai-responses' | 'vercel-gateway' | 'anthropic' | 'google', apiKey: string, upstream?: never, baseUrl?: never }
  | { id: 'openrouter', apiKey: string, upstream: string, baseUrl?: never }
  | { id: 'openai-compatible', baseUrl: string, apiKey?: string, upstream?: never }
  | { id: 'groq' | 'together' | 'deepseek' | 'xai' | 'fireworks' | 'mistral' | 'cerebras', apiKey: string, baseUrl?: string, upstream?: never }
  | { id: 'ollama' | 'lmstudio', apiKey?: string, baseUrl?: string, upstream?: never }
)): Provider

export interface Command {
  cmd: string
  args: string[]
}

export interface Sandbox {
  readonly id: string
  writeFiles(files: Files): Promise<void>
  readFile(path: string): Promise<string>
  deleteFile?(path: string): Promise<void>
  listFiles?(): Promise<string[]>
  run(input: Command & {
    timeoutMs?: number
    signal?: AbortSignal
    onStdout?: (chunk: string) => void
    onStderr?: (chunk: string) => void
  }): Promise<{
    exitCode: number, stdout: string, stderr: string
  }>
  close(): Promise<void>
}

export type SandboxDriverId = 'e2b' | 'vercel' | 'docker' | 'boat' | 'daytona' | 'fly' | 'modal'
export type SandboxTierName = 'micro' | 'small' | 'medium' | 'large' | 'xlarge'

export interface SandboxTierSpec {
  tier?: SandboxTierName
  vcpus?: number
  memoryMB?: number
  diskGB?: number
  timeoutMs?: number
  region?: string
  image?: string
  template?: string
  environment?: string
  ci?: boolean
  pidsLimit?: number
  gpu?: boolean
}

export interface ResolvedSandboxSpec {
  provider: SandboxDriverId
  requested: SandboxTierSpec
  effective: { vcpus: number, memoryMB: number, diskGB: number | null, timeoutMs: number, [key: string]: unknown }
  driverOptions: Record<string, unknown>
  warnings: string[]
}

export declare const SUPPORTED_SANDBOX_DRIVERS: readonly SandboxDriverId[]
export declare const DEFAULT_SANDBOX_TIER: SandboxTierName
export declare const SANDBOX_TIER_PROVIDERS: readonly SandboxDriverId[]
export declare const SANDBOX_TIERS: Readonly<Record<SandboxTierName, Readonly<{ vcpus: number, memoryMB: number, diskGB: number }>>>

export declare function resolveSandboxSpec(
  providerId: SandboxDriverId,
  specInput?: SandboxTierName | SandboxTierSpec,
  options?: { strict?: boolean }
): ResolvedSandboxSpec

export declare function selectSandboxProvider(
  specInput?: SandboxTierName | SandboxTierSpec,
  availableProviders?: readonly SandboxDriverId[],
  options?: { strict?: boolean }
): {
  selected: SandboxDriverId | null
  ranked: ResolvedSandboxSpec[]
  excluded: { provider: SandboxDriverId, code: string, reason: string }[]
}

export declare function parseSandboxShorthand(shorthand: string): { id: SandboxDriverId, tier?: SandboxTierName }

export declare function getSandboxCatalog(): Record<string, unknown>

export interface SandboxDriver {
  readonly id: SandboxDriverId
  create(input: {
    runId: string, timeoutMs?: number, signal?: AbortSignal, onAllocated?: (id: string) => void
  }): Promise<Sandbox>
  listActive?(filter?: { runId?: string }): Promise<{ id: string, runId?: string, createdAt?: string }[]>
  sweepOrphans?(options?: { maxAgeMs?: number, runId?: string }): Promise<{ deleted: string[], failed: string[] }>
}

export declare function createSandboxDriver(options:
  | { id: 'e2b', credentials: { apiKey: string, domain?: string }, template?: string, cpuCount?: number, memoryMB?: number, tier?: SandboxTierName, spec?: SandboxTierSpec, strictSpec?: boolean }
  | { id: 'vercel', credentials: { token: string, projectId: string, teamId?: string, baseUrl?: string }, image?: string, region?: string, resources?: { vcpus: number }, tier?: SandboxTierName, spec?: SandboxTierSpec, strictSpec?: boolean }
  | { id: 'docker', image?: string, memory?: string, cpus?: string, pidsLimit?: number, workspaceBaseDir?: string, tier?: SandboxTierName, spec?: SandboxTierSpec, strictSpec?: boolean }
  | { id: 'boat', credentials: { apiKey: string, baseUrl?: string }, size?: 'small' | 'default' | 'large' | 'xlarge', ttlSeconds?: number, ci?: boolean, environment?: string, enforceNetworkPolicy?: boolean, workspaceBaseDir?: string, tier?: SandboxTierName, spec?: SandboxTierSpec, strictSpec?: boolean }
  | { id: 'daytona', credentials: { apiKey: string, baseUrl?: string }, image?: string, snapshot?: string, cpu?: number, memoryGB?: number, diskGB?: number, target?: string, workspaceBaseDir?: string, tier?: SandboxTierName, spec?: SandboxTierSpec, strictSpec?: boolean }
  | { id: 'fly', credentials: { apiToken: string, appName: string, baseUrl?: string }, image?: string, cpuKind?: 'shared' | 'performance', cpus?: number, memoryMB?: number, region?: string, enforceNetworkPolicy?: boolean, workspaceBaseDir?: string, tier?: SandboxTierName, spec?: SandboxTierSpec, strictSpec?: boolean }
  | { id: 'modal', credentials: { tokenId: string, tokenSecret: string, baseUrl?: string }, image?: string, cpu?: number, memoryMB?: number, transport?: (request: { method: string, path: string, query: Record<string, string>, body?: unknown, signal: AbortSignal }) => Promise<{ status: number, body?: unknown }>, workspaceBaseDir?: string, tier?: SandboxTierName, spec?: SandboxTierSpec, strictSpec?: boolean }
): SandboxDriver

type DriverOptions<Id extends SandboxDriverId> = Omit<Extract<Parameters<typeof createSandboxDriver>[0], { id: Id }>, 'id' | 'tier' | 'spec' | 'strictSpec'>

export declare function createBoatSandboxDriver(options: DriverOptions<'boat'>): SandboxDriver
export declare function createDaytonaSandboxDriver(options: DriverOptions<'daytona'>): SandboxDriver
export declare function createDockerSandboxDriver(options?: DriverOptions<'docker'>): SandboxDriver
export declare function createE2BSandboxDriver(options: DriverOptions<'e2b'>): SandboxDriver
export declare function createFlySandboxDriver(options: DriverOptions<'fly'>): SandboxDriver
export declare function createModalSandboxDriver(options: DriverOptions<'modal'>): SandboxDriver
export declare function createVercelSandboxDriver(options: DriverOptions<'vercel'>): SandboxDriver

/** Integer millionths of a US dollar. A local estimate, not a vendor invoice. */
export interface Pricing {
  inputMicrosPerMillion: number
  outputMicrosPerMillion: number
  cachedInputMicrosPerMillion?: number
  /** Worst case reserved before each call. */
  maxInputTokens: number
  /** Cap for the whole run. */
  inferenceMicrosUSD: number
}

export type VerifyMode = 'fresh' | 'reuse' | 'none'

export interface Route {
  /** Rotate when trusted configuration changes outside the public spec. */
  revision: string
  repository: string
  commit?: string
  files: Files
  writable: string[]
  task: string
  provider: Provider
  sandbox: SandboxDriver
  model: string
  slot?: 'M1' | 'M2'
  recipe: Command
  /** Replaces the Blood loop. Cannot be combined with Blood-specific flags or pricing. */
  harness?: ExternalHarness
  /** Opt-in allowlisted commands the agent may run in an isolated dev sandbox. */
  exec?: ExecPolicy
  /** Boot the dev sandbox in parallel with Turn 1 model inference when exec or reuse verify is enabled. */
  prewarmSandbox?: boolean
  /** Verification VM policy: 'fresh' (default), 'reuse' (reuse warm dev VM), or 'none' (skip verification VM). */
  verifyMode?: VerifyMode
  /** Read back every uploaded file before verification command (default true on registerRoute). */
  verifyReadback?: boolean
  /** Byte threshold above which obsolete tool outputs are compacted from prompts. */
  compactAboveBytes?: number
  /** Stream live stdout/stderr chunks from sandbox exec() calls. */
  onExecOutput?: (event: { runId: string, stream: 'stdout' | 'stderr', chunk: string }) => void
  /** Optional external tool registry (MCP servers, GitHub tools, custom tools). */
  toolRegistry?: ExternalToolRegistry
  stream?: boolean
  parallelReads?: boolean
  /** Echo reasoning_details / reasoning back on multi-turn tool calls (non-OpenAI providers). Default false. */
  preserveReasoning?: boolean
  writeFile?: boolean
  deleteFile?: boolean
  glob?: boolean
  lineReads?: boolean
  optionalPatchDigest?: boolean
  multiTool?: boolean
  recoverableErrors?: boolean
  allowCreate?: boolean
  /** Hide tool output that a later edit or repeated call replaced once the history grows large. The journal keeps it. */
  compactHistory?: boolean
  /** Skip model-requested checks and allocate one guest for the final check. */
  finalOnly?: boolean
  /** Bounded repair rounds after a failed final verification (0–3). Default 0. */
  maxRepairRounds?: number
  pricing?: Pricing
  modelCalls?: number
  maxOutputTokens?: number
  wallSeconds?: number
  /** Resend a model request after HTTP 429 only, up to 10 times. Default 0. */
  rateLimitRetries?: number
}

export interface PolicyTemplate {
  id: string
  revision?: string
  provider: Provider
  sandbox: SandboxDriver
  model: string
  slot?: 'M1' | 'M2'
  harness?: ExternalHarness
  exec?: ExecPolicy
  toolRegistry?: ExternalToolRegistry
  recipe?: Command
  allowedRepositories?: string[]
  finalOnly?: boolean
  stream?: boolean
  parallelReads?: boolean
  preserveReasoning?: boolean
  writeFile?: boolean
  deleteFile?: boolean
  glob?: boolean
  lineReads?: boolean
  optionalPatchDigest?: boolean
  multiTool?: boolean
  recoverableErrors?: boolean
  allowCreate?: boolean
  /** Hide tool output that a later edit or repeated call replaced once the history grows large. The journal keeps it. */
  compactHistory?: boolean
  maxRepairRounds?: number
  pricing?: Pricing
  maxModelCalls?: number
  maxOutputTokens?: number
  maxWallSeconds?: number
  rateLimitRetries?: number
}

export declare function readGitSource(options: {
  cwd: string, commit: string, paths?: string[], maxFiles?: number, maxTotalBytes?: number
}): { files: Files, commit: string }

export declare function exportUnifiedDiff(base: Files, files: Files): string

export declare function closeNativeBridge(): Promise<void>

export interface Progress extends RunRecord {
  generation: number
  pending?: { id: string, kind: 'model' | 'reads' | 'exec' | 'external' | 'external_tool' | 'recipe' | 'verification', sandboxId?: string }
}

export interface CloudHost {
  readonly specs: readonly RunSpec[]
  fetch: FetchLike
  step(runId: string): Promise<Progress | undefined>
  drain(runId: string): Promise<Progress | undefined>
  /** Continue a finished, unsuccessful run on another registered route. New limits apply. */
  handoff(runId: string, spec: RunSpec, options: { idempotencyKey: string }): Progress
  interrupt(runId: string, operationId: string): Progress | undefined
  subscribe(runId: string, listener: (event: RunEvent | { kind: 'text.delta', runId: string, data: { operationId: string, text: string } }) => void): () => void
  listActiveRuns(): RunRecord[]
  getFiles(runId: string): Files | undefined
  getBaseFiles(runId: string): Files | undefined
  close(): void
  shutdown(): Promise<void>
}

export declare function createCloudHost(options: {
  database?: string
  routes?: Route[]
  templates?: PolicyTemplate[]
  /** Live provisional text. Never stored or replayed. */
  onDelta?: (event: { runId: string, operationId: string, text: string }) => void
}): CloudHost

export declare function listen(options: {
  host: CloudHost
  token: string
  port?: number
  onWorkerError?: (runId: string) => void
  maxConcurrentRuns?: number
  requeuePending?: boolean
  webhook?: { url: string, secret?: string, fetch?: FetchLike }
  keepaliveMs?: number
  pollIntervalMs?: number
}): Promise<{ baseUrl: string, close(): Promise<void> }>

export interface LaunchOptions {
  files?: Files
  git?: { cwd: string, commit: string, paths?: string[], maxFiles?: number, maxTotalBytes?: number }
  repository?: string
  commit?: string
  writable?: string[]
  task: string
  model: string
  provider: Provider | Parameters<typeof createProvider>[0]
  sandbox: SandboxDriver | Parameters<typeof createSandboxDriver>[0]
  sandboxTier?: SandboxTierName
  sandboxSpec?: SandboxTierSpec
  strictSandboxSpec?: boolean
  verify?: string | Command | [string, ...string[]]
  verifyMode?: VerifyMode
  verifyReadback?: boolean
  exec?: ExecPolicy
  prewarmSandbox?: boolean
  compactAboveBytes?: number
  onExecOutput?: (event: { runId: string, stream: 'stdout' | 'stderr', chunk: string }) => void
  harness?: ExternalHarness
  mcpServers?: McpServerConfig[]
  github?: GitHubToolsConfig
  tools?: ToolDefinitionEntry[]
  toolRegistry?: ExternalToolRegistry
  revision?: string
  database?: string
  idempotencyKey?: string
  stream?: boolean
  parallelReads?: boolean
  preserveReasoning?: boolean
  writeFile?: boolean
  deleteFile?: boolean
  glob?: boolean
  lineReads?: boolean
  optionalPatchDigest?: boolean
  multiTool?: boolean
  recoverableErrors?: boolean
  allowCreate?: boolean
  /** Hide tool output that a later edit or repeated call replaced once the history grows large. The journal keeps it. */
  compactHistory?: boolean
  finalOnly?: boolean
  maxRepairRounds?: number
  modelCalls?: number
  maxOutputTokens?: number
  wallSeconds?: number
  rateLimitRetries?: number
  pricing?: Pricing
  onDelta?: (event: { runId: string, operationId: string, text: string }) => void
  signal?: AbortSignal
}

export declare function launch(options: LaunchOptions): Promise<{
  id: string
  run: RunHandle
  host: CloudHost
  stream(): AsyncGenerator<RunEvent | { kind: 'text.delta', runId: string, data: { operationId: string, text: string } }, void, void>
  wait(): Promise<FinishedRunResult>
  result(): Promise<FinishedRunResult | { status: 'pending', pending: true, runId: string }>
  files(): Files | undefined
  baseFiles(): Files | undefined
  cancel(): Promise<unknown>
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}>
