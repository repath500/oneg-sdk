export {
  createSandboxDriver, SUPPORTED_SANDBOX_DRIVERS, SANDBOX_TIERS, DEFAULT_SANDBOX_TIER, SANDBOX_TIER_PROVIDERS,
  resolveSandboxSpec, selectSandboxProvider, getSandboxCatalog,
  createBoatSandboxDriver, createDockerSandboxDriver, createE2BSandboxDriver, createVercelSandboxDriver
} from '../index.mjs'
export type {
  ResolvedSandboxSpec, Sandbox, SandboxDriver, SandboxDriverId, SandboxTierName, SandboxTierSpec
} from '../index.mjs'

export declare const DEFAULT_LIMITS: Readonly<Record<string, number>>
export declare const SDK_VERSIONS: Readonly<Record<'e2b' | 'vercel', Readonly<{ package: string, version: string }>>>

export declare class SandboxDriverError extends Error {
  readonly code: string
  readonly provider?: string
  readonly retryable: boolean
  readonly statusCode: number | null
  readonly details?: Record<string, unknown>
  constructor(message: string, options?: {
    code?: string, provider?: string, retryable?: boolean, statusCode?: number | null, details?: Record<string, unknown>
  })
}

export declare function isSandboxDriverError(value: unknown): value is SandboxDriverError
export declare function truncateUtf8(text: string, maxBytes: number): string
/** Keeps the end of the text, where errors usually are. */
export declare function truncateUtf8Tail(text: string, maxBytes: number): string
