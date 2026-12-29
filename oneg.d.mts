import type {
  Command,
  ExecPolicy,
  ExternalHarness,
  FinishedRunResult,
  GitHubToolsConfig,
  McpServerConfig,
  Pricing,
  Provider,
  RunEvent,
  SandboxDriver,
  SandboxTierName,
  SandboxTierSpec,
  ToolDefinitionEntry,
  VerifyMode,
} from './index.mjs'
import type { ProviderRouter, ProviderRouterOptions } from './providers/index.mjs'
import type { SandboxPool, SandboxPoolOptions } from './sandboxes/index.mjs'
import type { SandboxSession, SandboxSessionOptions } from './session.mjs'

export interface OnegOptions {
  /** Inline UTF-8 file map { "path": "content" }. */
  files?: Record<string, string>
  /** Load workspace files cleanly from a local directory (skips .git, node_modules, binaries). */
  dir?: string
  /** Optional glob include patterns when loading `dir` (e.g. `src` subtrees or `package.json`). */
  include?: string[]
  /** Optional glob exclude patterns when loading `dir` (e.g. snapshot or fixture globs). */
  exclude?: string[]
  /** Local git repo path (defaults to HEAD) or full readGitSource config. */
  git?: string | { cwd: string; commit: string; paths?: string[]; maxFiles?: number; maxTotalBytes?: number }
  writable?: string[]
  /** Model string, optionally prefixed with provider (e.g. "openrouter/tencent/hy4.1-flash", "anthropic/claude-sonnet-4-6", "groq/llama-3.3-70b-versatile"). */
  model?: string
  provider?: string | Provider | Record<string, unknown>
  /** Sandbox shorthand ("boat:small", "vercel:medium", "daytona:large", "fly:small", "docker") or SandboxDriver / SandboxPool. */
  sandbox?: string | SandboxDriver | Record<string, unknown>
  tier?: SandboxTierName
  spec?: SandboxTierSpec
  /** Shorthand test/verify command string or argv (e.g. "npm test" or ["node", "--test"]). Auto-enables exec for that runner. */
  test?: string | [string, ...string[]]
  verify?: false | string | Command | [string, ...string[]]
  /** 'none' skips verification VM (default when no test/verify); 'reuse' verifies in warm dev VM (default when test+exec); 'fresh' boots an isolated check VM. */
  verifyMode?: VerifyMode
  /** Read back every uploaded file before verification command (default false in oneg() for speed). */
  verifyReadback?: boolean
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
  /** Pre-warm the dev sandbox in parallel with Turn 1 inference (default true when exec or reuse verify is active). */
  prewarm?: boolean
  multiTool?: boolean
  allowCreate?: boolean
  deleteFile?: boolean
  /** Byte threshold above which obsolete tool outputs are compacted from prompts (default 32 KiB). */
  compactAboveBytes?: number
  /** Automatically write changed/deleted files back to `dir` when the run succeeds (default false). */
  apply?: boolean
  database?: string
  onDelta?: (event: { runId: string; operationId: string; text: string }) => void
  onTool?: (event: RunEvent) => void
  onEvent?: (event: RunEvent) => void
  onExecOutput?: (event: { runId: string; stream: 'stdout' | 'stderr'; chunk: string }) => void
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
  files: Record<string, string>
  changedFiles: string[]
  apply(targetDir?: string): { written: string[]; deleted: string[] }
  usage: FinishedRunResult['usage']
  costUSD: number | null
  cleanup: string
  durationMs: number
  provider: string
  sandbox: string
  model: string
  raw: FinishedRunResult
}

export type OnegStreamEvent =
  | RunEvent
  | { kind: 'text.delta'; runId: string; data: { operationId: string; text: string } }
  | { kind: 'oneg.result'; result: OnegResult }

export interface OnegParallelItem extends OnegOptions {
  task: string
}

export interface OnegAgent {
  readonly defaults: Readonly<OnegOptions>
  run(task: string, overrides?: OnegOptions): Promise<OnegResult>
  stream(task: string, overrides?: OnegOptions): AsyncGenerator<OnegStreamEvent, void, void>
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

export declare function readDirectoryFiles(
  dirPath: string,
  options?: { maxFiles?: number; maxTotalBytes?: number; include?: string[]; exclude?: string[] }
): Record<string, string>

export interface OnegFunction {
  (task: string, options?: OnegOptions): Promise<OnegResult>
  stream(task: string, options?: OnegOptions): AsyncGenerator<OnegStreamEvent, void, void>
  agent(defaults?: OnegOptions): OnegAgent
  parallel(
    tasks: (string | OnegParallelItem)[],
    options?: OnegOptions & { concurrency?: number }
  ): Promise<(OnegResult | { ok: false; outcome: 'error'; reason: string; error: unknown })[]>
  pool(
    sandbox: string | SandboxDriver | Record<string, unknown>,
    options?: SandboxPoolOptions & { tier?: SandboxTierName; spec?: SandboxTierSpec; env?: Record<string, string | undefined> }
  ): SandboxPool
  sandbox(
    sandbox: string | SandboxDriver | Record<string, unknown>,
    options?: Omit<SandboxSessionOptions, 'sandbox'>
  ): Promise<SandboxSession>
  router(options: ProviderRouterOptions): ProviderRouter
}

export declare const oneg: OnegFunction
export default oneg
