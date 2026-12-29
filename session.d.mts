import type { Command, SandboxDriver } from './index.mjs'
import type { OnegOptions, OnegResult } from './oneg.mjs'

export declare class SandboxSessionError extends Error {
  readonly code: string
  readonly provider?: string
  readonly exitCode?: number
  readonly stdout?: string
  readonly stderr?: string
  constructor(message: string, options?: {
    code?: string
    provider?: string
    exitCode?: number
    stdout?: string
    stderr?: string
    cause?: unknown
  })
}

export interface SandboxSessionOptions {
  sandbox: string | SandboxDriver | Record<string, unknown>
  files?: Record<string, string>
  dir?: string
  setup?: string | [string, ...string[]] | Command
  timeoutMs?: number
  signal?: AbortSignal
  runId?: string
  env?: Record<string, string | undefined>
  resolveSandbox?: (input: unknown, env: Record<string, string | undefined>) => SandboxDriver
  runAgentFn?: (task: string, options: OnegOptions) => Promise<OnegResult>
}

export interface SandboxExecResult {
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
  /** Set by exec() with sync: true. */
  synced?: SandboxSyncResult
}

export interface SandboxSyncResult {
  changed: string[]
  deleted: string[]
}

export interface SandboxSession {
  readonly id: string
  readonly provider: string
  readonly files: Record<string, string>
  /** Files of `dir` that were not loaded: ignored, secret, binary or too large. 'name/' is a whole folder. */
  readonly skippedFiles: string[]
  readonly setupResult: SandboxExecResult | null
  exec(
    command: string | [string, ...string[]] | Command,
    options?: {
      timeoutMs?: number
      signal?: AbortSignal
      onStdout?: (chunk: string) => void
      onStderr?: (chunk: string) => void
      /** Bring what the command changed into `files` at once. */
      sync?: boolean
    }
  ): Promise<SandboxExecResult>
  /**
   * Brings the text files that commands created, changed or deleted into `files`. run()
   * does this by itself after exec(). Needs Node in the sandbox.
   */
  sync(options?: { signal?: AbortSignal }): Promise<SandboxSyncResult>
  writeFiles(files: Record<string, string>): Promise<void>
  readFile(relPath: string): Promise<string>
  deleteFile(relPath: string): Promise<void>
  listFiles(): Promise<string[]>
  diff(): string
  apply(targetDir?: string): Promise<{ written: string[], deleted: string[] }>
  run(task: string, agentOptions?: Omit<OnegOptions, 'files' | 'dir' | 'sandbox'>): Promise<OnegResult>
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

export declare function createSandboxSession(options: SandboxSessionOptions): Promise<SandboxSession>
