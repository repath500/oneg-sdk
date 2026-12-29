import type { FetchLike } from '../client/index.mjs'

import type { PresetId } from '../providers/index.mjs'
import type { createSandboxDriver } from '../index.mjs'

type RpcId = 'opencode' | 'codex'
export type ExternalHarnessId = RpcId | 'claude-code' | 'critique-code' | 'aider' | 'goose' | 'amp' | 'hermes' | 'openclaw' | 'pi' | 'custom'
export interface CliInvocation {
  command: string
  args: string[]
  env?: Record<string, string>
  stdin?: string
  /** Files to write first, as paths relative to the guest HOME. For CLIs that take settings only from a file. */
  files?: Record<string, string>
  /** Commit the workspace to a Git repository kept in HOME. Its `.git` pointer is gone before the snapshot. */
  repository?: boolean
}
export interface CliContext {
  /** `task`, `rules` and a closing line, ready to send. */
  prompt: string
  /** The caller's task on its own. */
  task: string
  /** The workspace rules on their own. */
  rules: string
  cwd: string
  model: string
  writable: string[]
  readOnly: string[]
  shell: ShellAccess
  allowCreateDelete: boolean
  baseUrl: string
  /** A short-lived guest credential, never the upstream API key. */
  token: string
  maxCalls: number
  /** Guest HOME, when the session supplies it. */
  home?: string
  contextTokens?: number
  maxOutputTokens?: number
}
export interface CliAdapter<Id extends string = string> {
  readonly id: Id
  buildInvocation(context: CliContext): CliInvocation
  /** Throw or return false to reject the run. */
  parseOutput(stdout: string): Awaitable<boolean | void>
  /** Text for the error of a failed run. stdout is untrusted, so return your own words and never quote it. */
  explainFailure?(stdout: string): string | undefined
  /** Exit codes that let `parseOutput` decide. Default `[0]`. */
  exitCodes?: readonly number[]
}
export declare function createCustomHarness<Id extends string>(definition: CliAdapter<Id>): Readonly<CliAdapter<Id>>
export declare const claudeCode: CliAdapter<'claude-code'>
export declare const critiqueCode: CliAdapter<'critique-code'>
export declare const aider: CliAdapter<'aider'>
export declare const goose: CliAdapter<'goose'>
export declare const amp: CliAdapter<'amp'>
export declare const hermes: CliAdapter<'hermes'>
export declare const openclaw: CliAdapter<'openclaw'>
export declare const pi: CliAdapter<'pi'>
type Selection = Exclude<ExternalHarnessId, 'custom'> | CliAdapter
export type ShellAccess = 'enabled' | 'disabled'
type Files = Record<string, string>
type Awaitable<T> = T | Promise<T>

export interface ExternalUsage { modelCalls: number, inputTokens: number, outputTokens: number }

export interface ExternalRunInput {
  runId: string
  task: string
  model: string
  provider: string | { id: string, upstream?: string }
  /** The pinned OpenRouter upstream, when `provider` is only an ID. */
  upstream?: string
  files: Files
  /** Existing paths in `files`. Every other input file is read-only. */
  writable: string[]
  signal?: AbortSignal
  maxCalls: number
}

export interface ConnectRequest {
  id: string
  runId: string
  model: string
  provider: { id: string, upstream?: string }
  writable: string[]
  maxCalls: number
  maxTotalBytes?: number
  shell: ShellAccess
  allowCreateDelete: boolean
  signal: AbortSignal
}

/** What the trusted host already enforces when connect() resolves. Compared field by field. */
export interface SessionPolicy {
  runId: string
  /** Equal to ExternalSession.id. */
  sessionId: string
  harness: string
  model: string
  provider: string
  upstream?: string
  maxCalls: number
  enforcement: 'broker'
  isolation: 'sandbox'
  network: 'broker-only'
  credentials: 'run-scoped'
  /** Must equal the harness option. */
  shell: ShellAccess
  /** Must match the harness option. Omitted means false. */
  allowCreateDelete?: boolean
}

/** Final broker ledger for this session. Never derive it from guest output. */
export interface BrokerReceipt extends ExternalUsage {
  /** The run credential is revoked and no inference is still in flight. */
  final: true
  runId: string
  sessionId: string
  provider: string
  upstream?: string
  requestedModel: string
  /** Distinct model names returned by the provider. A success needs exactly one. */
  reportedModels: string[]
  maxCalls: number
  /** Calls refused because the limit was reached. */
  deniedCalls: number
}

export interface ExternalSession {
  id: string
  policy: SessionPolicy
  transport: {
    /** Agent stdout only. Drain stderr separately. */
    output: AsyncIterable<Uint8Array | string>
    /** Write to agent stdin, resolving once accepted. */
    write?(data: string): Promise<void>
    /** Required for one-shot CLIs. */
    relay?: { baseUrl: string, token: string, home?: string, contextTokens?: number, maxOutputTokens?: number }
    /** End stdout and resolve with the guest process exit code. */
    launch?(invocation: CliInvocation): Promise<number | null>
    /** Kill the whole guest process tree. Resolve only once it is dead. Idempotent. */
    stop(): Promise<void>
  }
  workspace: {
    /** Canonical absolute guest path. */
    cwd: string
    write(files: Files): Promise<void>
    /** Every workspace entry, without following links. Use null for anything but a regular UTF-8 file. */
    snapshot(): Promise<Record<string, string | null>>
  }
  receipt(): Awaitable<BrokerReceipt>
  /** Revoke the credential and destroy the guest. Called once, including after failures. */
  close(): Promise<{ cleanup: 'confirmed' | 'unconfirmed' }>
}

export type Connect = (request: ConnectRequest) => Awaitable<ExternalSession>

export interface ExternalHarnessOptions {
  id: Selection
  connect: Connect
  /** Keep late sandbox cleanup alive after the request returns. */
  waitUntil?: (cleanup: Promise<unknown>) => void
  /** Provider name in the guest configuration. Default `relay`. */
  modelProvider?: string
  /** Covers connect through the end of the turn. Cleanup has its own limits. */
  wallMs?: number
  rpcTimeoutMs?: number
  cancelGraceMs?: number
  /** Limit for each of stop, receipt, snapshot and close. */
  cleanupTimeoutMs?: number
  maxLineBytes?: number
  maxTotalBytes?: number
  /** Default `disabled`. */
  shell?: ShellAccess
  /** Accept new and deleted text files in the result. Default false. */
  allowCreateDelete?: boolean
  /** Fail with `model_mismatch` unless the provider reports the requested model. Default false. */
  verifyModelMatch?: boolean
}

export interface ExternalHarness {
  readonly id: string
  /** `files` is the whole final workspace. With `allowCreateDelete`, a missing path was deleted. */
  run(input: ExternalRunInput): Promise<{ files: Files, usage: ExternalUsage, model: string }>
}

export declare function createExternalHarness(options: ExternalHarnessOptions): ExternalHarness

export type ExternalHarnessErrorCode =
  | 'invalid_input' | 'connect_failed' | 'policy_unavailable' | 'policy_mismatch' | 'unsupported'
  | 'model_mismatch' | 'protocol_error' | 'agent_error' | 'agent_stopped' | 'disconnected' | 'timeout' | 'cancelled'
  | 'budget_exhausted' | 'attestation_unavailable' | 'attestation_invalid'
  | 'workspace_violation' | 'workspace_unavailable' | 'stop_unconfirmed' | 'cleanup_unconfirmed' | 'session_error'

export declare class ExternalHarnessError extends Error {
  code: ExternalHarnessErrorCode
  /** Present on a failed run when the broker supplied a valid receipt. */
  usage?: ExternalUsage
  /** Absent only when the run was rejected before connect(). */
  cleanup?: 'confirmed' | 'unconfirmed' | 'unknown'
}

export declare const TESTED_VERSIONS: Readonly<Record<RpcId, string>>

export declare function guestConfig(options: {
  id: RpcId
  model: string
  writable: string[]
  /** Model relay as reached from the guest, including /v1. */
  baseUrl: string
  /** Canonical absolute guest paths. Keep home outside cwd and the temporary directory. */
  home: string
  cwd: string
  /** Name of the variable that will hold the run-scoped token. */
  tokenEnv?: string
  modelProvider?: string
  contextTokens?: number
  maxOutputTokens?: number
  shell?: ShellAccess
  allowCreateDelete?: boolean
}): { command: string, args: string[], env: Record<string, string>, files: Files }

/** One sandbox, as the connector needs it. Implement this to use another provider or a test double. */
export interface GuestSandbox {
  id: string
  /** Run to completion. A nonzero exit is a result, not an error. Must be able to run `node` and `npm`. */
  exec(command: { cmd: string, args: string[] }): Promise<{ exitCode: number, stdout: string }>
  /** Start a process with open stdin. `output` is its stdout. */
  spawn(command: { cmd: string, args: string[], env: Record<string, string> }): Promise<{
    output: AsyncIterable<Uint8Array | string>
    write(data: Uint8Array): Promise<unknown>
  }>
  /** Absolute paths. Creates parent directories. */
  writeFiles(files: Files): Promise<unknown>
  /** Remove all network access. Resolve true only once that is in force. */
  lockNetwork(): Promise<boolean>
  /** Reject if destruction is not known to have worked. */
  destroy(): Promise<unknown>
}

interface GuestOptions {
  /** Absolute guest path of a preinstalled CLI. Skips npm, and the guest never has network access. */
  binary?: string
  /** Sandbox lifetime. Default 600000. */
  timeoutMs?: number
}

/** The official SDK's `Sandbox` class, or a test double with the same static `create`. */
interface SandboxClass {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  create: (...args: any[]) => Promise<any>
}

type BridgedOptions<Id> = Id extends unknown
  ? Omit<Extract<Parameters<typeof createSandboxDriver>[0], { id: Id }>, 'tier' | 'spec' | 'strictSpec'>
  : never

export type ConnectorSandbox = GuestOptions & (
  /** These have no network from the start, so the CLI comes preinstalled in the image or snapshot. */
  | (BridgedOptions<'boat' | 'daytona' | 'docker' | 'fly' | 'modal'> & { binary: string, enforceNetworkPolicy?: true, ci?: false })
  | { id: 'vercel', credentials: { token: string, teamId: string, projectId: string }, Sandbox?: SandboxClass, snapshotId?: string, image?: string, region?: string }
  | { id: 'e2b', credentials: { apiKey: string, domain?: string }, Sandbox?: SandboxClass, template?: string }
  | {
    create(input: {
      runId: string, timeoutMs: number, resources?: object, signal?: AbortSignal
      /** True when npm must be able to reach registry.npmjs.org until lockNetwork(). */
      install: boolean
    }): Promise<GuestSandbox>
  }
)

export declare function createSandboxConnector(options: {
  sandbox: ConnectorSandbox
  harness: Selection
  provider: PresetId | 'anthropic' | 'openai-direct' | 'openai-responses' | 'openrouter' | 'vercel-gateway' | { id: string, baseUrl?: string }
  /** Stays in this process. Optional for openai-compatible, ollama and lmstudio. */
  apiKey?: string
  model: string
  /** Required for OpenRouter, rejected otherwise. */
  upstream?: string
  shell?: ShellAccess
  allowCreateDelete?: boolean
  /** Vercel: `{ vcpus }`. E2B: `{ cpuCount, memoryMB }`. Others take their size in `sandbox`. */
  resources?: { vcpus?: number, cpuCount?: number, memoryMB?: number }
  /** Cap for each model call. Default 8192. */
  maxOutputTokens?: number
  contextTokens?: number
  fetch?: FetchLike
  /** Called with the sandbox ID as soon as it exists, so the host can clean up after a crash. */
  onAllocated?: (id: string) => void
}): Connect
