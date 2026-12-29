import type {
  Command,
  ExecPolicy,
  ExternalHarness,
  FinishedRunResult,
  ForkPoint,
  GitHubToolsConfig,
  Hooks,
  JsonSchema,
  McpServerConfig,
  Pricing,
  Provider,
  RunEvent,
  SandboxDriver,
  SandboxTierName,
  SandboxTierSpec,
  SyncMode,
  TelemetryOptions,
  ToolDefinitionEntry,
  VerifyMode,
  WorkspaceMode,
  WorkspaceSource,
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
  /** 'none' skips verification VM (default when no test/verify); 'fresh' (default with test/verify) checks in a VM that no agent used; 'reuse' checks in the agent's own dev VM, which saves a boot but trusts what its commands left there. */
  verifyMode?: VerifyMode
  /** Read back every uploaded file before verification command (default false in oneg() for speed). */
  verifyReadback?: boolean
  exec?: ExecPolicy
  /** Shorthand "owner/repo" (read-only), "owner/repo:write", array of repos, or full GitHubToolsConfig. */
  github?: string | string[] | GitHubToolsConfig
  mcp?: McpServerConfig[]
  tools?: ToolDefinitionEntry[]
  /**
   * Spending limit in USD, such as 0.05, checked before each call. Without `pricing` it assumes
   * $0.15 per million input tokens and $0.60 per million output tokens, so set `pricing` for
   * any model that costs more, or the real bill can pass the limit.
   */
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
  /** Only investigate and answer: no editing tools, no check and no sandbox. MCP servers and tools you pass still run. */
  readOnly?: boolean
  /** The run ends with a value that fits this JSON Schema, in `data`. Unsupported keywords are refused. */
  schema?: JsonSchema
  hooks?: Hooks
  telemetry?: TelemetryOptions
  /** Agents this one may delegate to, by name. Their cost counts against `budget`. */
  subagents?: Record<string, Subagent>
  /** Levels of delegation. Default 2. */
  maxDepth?: number
  /** Work on this GitHub repository (owner/repo) inside the sandbox. Uses GITHUB_TOKEN or GH_TOKEN if set. */
  repo?: string
  ref?: string
  repoToken?: string
  /** Where to fetch `repo` from. Default https://github.com. The token of the environment is not used elsewhere. */
  gitBaseUrl?: string
  /** 'sandbox' keeps the files in the sandbox, for folders too large or with names a snapshot refuses. Default with `repo`. */
  workspaceMode?: WorkspaceMode
  workspaceSource?: WorkspaceSource
  maxWorkspaceBytes?: number
  maxWorkspaceFiles?: number
  /** The next six are on by default. Set one to false to turn it off. */
  enhancedTools?: boolean
  compactLarge?: boolean
  concisePrompt?: boolean
  promptCache?: boolean
  repoMap?: boolean
  /**
   * Discovers SKILL.md folders and gives the agent a skill tool. On by default, and then a tool
   * of your own named `skill` wins; `true` makes that an error. Off with an external harness.
   */
  skills?: boolean
  /** More skill folders, path to text, for a run whose files are not in a sandbox. `dir` is read by itself. */
  skillFiles?: Record<string, string>
  syncMode?: SyncMode
  synchronous?: 'NORMAL' | 'FULL'
  maxOutputTokens?: number
  idempotencyKey?: string
}

export interface Subagent extends Pick<OnegOptions,
  'model' | 'provider' | 'readOnly' | 'maxCalls' | 'budget' | 'pricing' | 'schema' | 'sandbox' | 'test' | 'exec' |
  'tools' | 'mcp' | 'github' | 'wallSeconds' | 'maxOutputTokens' | 'skills'> {
  /** Tells the parent when to use this agent. */
  description?: string
  /** Put before every task. */
  instructions?: string
  /** Agents it may delegate to in turn. `true` means the same ones. */
  subagents?: true | Record<string, Subagent>
}

/** The original task, files and writable paths always carry over. */
export interface OnegForkOptions extends ForkPoint, Omit<OnegOptions,
  'files' | 'git' | 'repo' | 'ref' | 'workspaceMode' | 'workspaceSource' | 'harness' | 'database'> {
  /** The file that holds the original run. */
  database: string
}

export interface OnegPullRequestOptions extends Omit<OnegOptions, 'readOnly' | 'ref'> {
  /** The repository, as owner/repo. */
  repo: string
  /** Branch to start from and to target. Default: the default branch. */
  base?: string
  /** Default: oneg/<task>-<run>. */
  branch?: string
  title?: string
  /** Default true. */
  draft?: boolean
  /** Default GITHUB_TOKEN or GH_TOKEN. It needs write access to contents and pull requests. */
  token?: string
  /** Permit changes to .github and other CI configuration. Default false: prError is then CI_CHANGE. */
  allowCiChanges?: boolean
  apiBaseUrl?: string
  fetch?: typeof fetch
}

export type OnegPullRequestResult = OnegResult & (
  | { pr: { number: number, url: string, branch: string, base: string, commit: string, draft: boolean }, prError?: undefined }
  /** The run keeps its result. `branch` is set when the commit was pushed. */
  | { pr: null, prError: { code: string, message: string, branch?: string } }
)

export interface OnegResult {
  ok: boolean
  runId: string
  outcome: string
  reason: string
  /** The model's closing words. */
  summary?: string
  /** The value that a run with a `schema` returned. */
  data?: unknown
  verified: boolean
  verification: FinishedRunResult['verification']
  patch: string
  /** All files after the run. With a sandbox workspace, only the changed ones. */
  files: Record<string, string>
  changedFiles: string[]
  /** Files of `dir` or `repo` that the agent did not get, up to 1,000. */
  skippedFiles: string[]
  /** `skipped` names binary files, whose content is only in `patch`. */
  apply(targetDir?: string): { written: string[]; deleted: string[]; skipped?: string[] }
  usage: FinishedRunResult['usage']
  /** Includes delegated runs. Null without a budget or pricing. An estimate, not an invoice. */
  costUSD: number | null
  /** Share of input tokens read from the prompt cache. Null when the provider does not say. */
  cacheHitRate: number | null
  /** Null unless `pricing` has a cached rate. Negative when writes cost more than reads saved. */
  cacheSavingsUSD: number | null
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
  fork(runId: string, overrides?: Partial<OnegForkOptions>): Promise<OnegResult>
  pr(task: string, overrides?: Partial<OnegPullRequestOptions>): Promise<OnegPullRequestResult>
}

/** parseModelString() for a provider named separately, whose own model names may hold a slash. */
export declare function parseModelFor(spec: string, provider?: string | { id?: string }): {
  providerId?: string
  model: string
  upstream?: string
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
  options?: { maxFiles?: number; maxTotalBytes?: number; include?: string[]; exclude?: string[]; onSkip?: (path: string) => void }
): Record<string, string>

export interface OnegFunction {
  (task: string, options?: OnegOptions): Promise<OnegResult>
  stream(task: string, options?: OnegOptions): AsyncGenerator<OnegStreamEvent, void, void>
  /** Start again from any point of an earlier run, on the same or another model. */
  fork(runId: string, options: OnegForkOptions): Promise<OnegResult>
  /** Run an agent on a GitHub repository and open a pull request with what it changed. */
  pr(task: string, options: OnegPullRequestOptions): Promise<OnegPullRequestResult>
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
