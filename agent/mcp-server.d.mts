import type { AgentToolset, AgentToolsetDefaults, Env } from './index.mjs'

export declare function createMcpServerHandler(
  toolset: Pick<AgentToolset, 'definitions' | 'execute'>
): (message: unknown) => Promise<Record<string, unknown> | null>

export declare function startMcpServer(options?: {
  /** A Node readable stream for readline. Structural types keep @types/node optional. */
  input?: {
    on(event: string, listener: (...args: unknown[]) => void): unknown
    removeListener(event: string, listener: (...args: unknown[]) => void): unknown
    pause(): unknown
    resume(): unknown
  }
  output?: { write(chunk: string): unknown }
  env?: Env
  toolset?: AgentToolset
  defaults?: AgentToolsetDefaults
}): { toolset: AgentToolset, closed: Promise<void>, stop(): Promise<void> }
