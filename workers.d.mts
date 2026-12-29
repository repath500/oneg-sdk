import type { createSandboxDriver as createDriver, SandboxDriver } from './sandboxes/index.mjs'
import type { ConnectorSandbox, ExternalHarness, ExternalHarnessOptions, ExternalRunInput, createSandboxConnector } from './external/index.mjs'

export * from './client/index.mjs'
export * from './external/index.mjs'
export * from './providers/index.mjs'
export { buildRepoMap } from './index.mjs'
export {
  createBoatSandboxDriver, createDaytonaSandboxDriver, createE2BSandboxDriver,
  createFlySandboxDriver, createModalSandboxDriver, createVercelSandboxDriver, SandboxDriverError, isSandboxDriverError
} from './sandboxes/index.mjs'
export type { Sandbox, SandboxDriver } from './sandboxes/index.mjs'

export type WorkerSandboxId = 'e2b' | 'vercel' | 'boat' | 'daytona' | 'fly' | 'modal'
export declare const SUPPORTED_SANDBOX_DRIVERS: readonly WorkerSandboxId[]
type WorkerDriverOptions = Extract<Parameters<typeof createDriver>[0], { id: WorkerSandboxId }>
export declare function createSandboxDriver<T extends WorkerDriverOptions>(options: T): SandboxDriver<T['id']>

export type WorkerOptions =
  Omit<Parameters<typeof createSandboxConnector>[0], 'sandbox'> &
  Omit<ExternalHarnessOptions, 'id' | 'connect' | 'modelProvider' | 'waitUntil'> &
  Pick<ExternalRunInput, 'files' | 'writable' | 'signal'> & {
    sandbox: Exclude<ConnectorSandbox, { id: 'docker' | 'vercel' }> | (Extract<ConnectorSandbox, { id: 'vercel' }> & { binary: string })
    runId?: string
    /** Worker execution context. Allows sandbox cleanup after a client disconnect. */
    ctx?: { waitUntil(promise: Promise<unknown>): void }
    /** Defaults to 8. */
    maxCalls?: number
  }

export declare function oneg(task: string, options: WorkerOptions): ReturnType<ExternalHarness['run']>
export default oneg
