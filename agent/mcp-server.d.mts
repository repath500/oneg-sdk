import type { Readable, Writable } from 'node:stream'
import type { AgentToolset, AgentToolsetDefaults, Env } from './index.mjs'

export declare function createMcpServerHandler(
  toolset: Pick<AgentToolset, 'definitions' | 'execute'>
): (message: unknown) => Promise<Record<string, unknown> | null>

export declare function startMcpServer(options?: {
  input?: Readable
  output?: Writable
  env?: Env
  toolset?: AgentToolset
  defaults?: AgentToolsetDefaults
}): { toolset: AgentToolset, closed: Promise<void>, stop(): Promise<void> }
