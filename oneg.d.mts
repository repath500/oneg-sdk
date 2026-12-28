import type {
  Command,
  ExecPolicy,
  ExternalHarness,
  FinishedRunResult,
  GitHubToolsConfig,
  McpServerConfig,
  Pricing,
  Provider,
  SandboxDriver,
  SandboxTierName,
  SandboxTierSpec,
  ToolDefinitionEntry,
} from './index.mjs'

export interface OnegOptions {
  /** Inline UTF-8 file map { "path": "content" }. */
  files?: Record<string, string>
  /** Load workspace files cleanly from a local directory (skips .git, node_modules, binaries). */
  dir?: string
  /** Local git repo path (defaults to HEAD) or full readGitSource config. */
  git?: string | { cwd: string; commit: string; paths?: string[]; maxFiles?: number; maxTotalBytes?: number }
  writable?: string[]
  /** Model string, optionally prefixed with provider (e.g. "openrouter/tencent/hy4.1-flash", "anthropic/claude-sonnet-4-6", "groq/llama-3.3-70b-versatile"). */
  model?: string
  provider?: string | Provider | Record<string, unknown>
  /** Sandbox shorthand ("boat:small", "vercel:medium", "daytona:large", "fly:small", "docker") or SandboxDriver. */
  sandbox?: string | SandboxDriver | Record<string, unknown>
  tier?: SandboxTierName
  spec?: SandboxTierSpec
  /** Shorthand test/verify command string or argv (e.g. "npm test" or ["node", "--test"]). Auto-enables exec for that runner. */
  test?: string | [string, ...string[]]
  verify?: string | Command | [string, ...string[]]
  exec?: ExecPolicy
  /** Shorthand "owner/repo" (read-only), "owner/repo:write", array of repos, or full GitHubToolsConfig. */
  github?: string | string[] | GitHubToolsConfig
  mcp?: McpServerConfig[]
  tools?: ToolDefinitionEntry[]
  /** Hard spending ceiling in plain USD (e.g. 0.05 for 5 cents). */
  budget?: number
  pricing?: Pricing
  maxCalls?: number
  maxRepairRounds?: number
  wallSeconds?: number
  /** Pre-warm the dev sandbox in parallel with Turn 1 inference (default true when exec is active). */
  prewarm?: boolean
  multiTool?: boolean
  allowCreate?: boolean
  database?: string
  onDelta?: (event: { runId: string; operationId: string; text: string }) => void
  signal?: AbortSignal
  env?: Record<string, string | undefined>
  harness?: ExternalHarness
}

export interface OnegResult {
  ok: boolean
  runId: string
  outcome: string
  reason: string
  verified: boolean
  verification: FinishedRunResult['verification']
  patch: string
  usage: FinishedRunResult['usage']
  costUSD: number | null
  cleanup: string
  durationMs: number
  provider: string
  sandbox: string
  model: string
  raw: FinishedRunResult
}

export interface OnegParallelItem extends OnegOptions {
  task: string
}

export interface OnegAgent {
  readonly defaults: Readonly<OnegOptions>
  run(task: string, overrides?: OnegOptions): Promise<OnegResult>
  parallel(
    tasks: (string | OnegParallelItem)[],
    options?: OnegOptions & { concurrency?: number }
  ): Promise<(OnegResult | { ok: false; outcome: 'error'; reason: string; error: unknown })[]>
}

export declare function parseModelString(spec: string): {
  providerId?: string
  model: string
  upstream?: string
}

export declare function parseSandboxString(spec: string): {
  id: string
  tier?: string
}

export interface OnegFunction {
  (task: string, options?: OnegOptions): Promise<OnegResult>
  agent(defaults?: OnegOptions): OnegAgent
  parallel(
    tasks: (string | OnegParallelItem)[],
    options?: OnegOptions & { concurrency?: number }
  ): Promise<(OnegResult | { ok: false; outcome: 'error'; reason: string; error: unknown })[]>
}

export declare const oneg: OnegFunction
export default oneg
