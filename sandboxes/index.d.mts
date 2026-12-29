import type {
  Sandbox, SandboxDriver as CoreSandboxDriver, SandboxDriverId as CoreSandboxDriverId, SandboxTierName, SandboxTierSpec,
  ResolvedSandboxSpec as CoreResolvedSandboxSpec, createSandboxDriver as createCoreSandboxDriver
} from '../index.mjs'

export {
  SANDBOX_TIERS, DEFAULT_SANDBOX_TIER, getSandboxCatalog,
  createBoatSandboxDriver, createDockerSandboxDriver, createE2BSandboxDriver, createVercelSandboxDriver
} from '../index.mjs'
export type { Sandbox, SandboxTierName, SandboxTierSpec } from '../index.mjs'

export type SandboxDriverId = CoreSandboxDriverId | 'daytona' | 'fly' | 'modal'

export type SandboxDriver<Id extends SandboxDriverId = SandboxDriverId> = Omit<CoreSandboxDriver, 'id'> & { readonly id: Id }

export type ResolvedSandboxSpec = Omit<CoreResolvedSandboxSpec, 'provider'> & { provider: SandboxDriverId }

export declare const SUPPORTED_SANDBOX_DRIVERS: readonly SandboxDriverId[]
export declare const SANDBOX_TIER_PROVIDERS: readonly SandboxDriverId[]

export declare function resolveSandboxSpec(
  providerId: SandboxDriverId,
  specInput?: SandboxTierName | SandboxTierSpec,
  options?: { strict?: boolean }
): ResolvedSandboxSpec

export declare function selectSandboxProvider(
  specInput: SandboxTierName | SandboxTierSpec | undefined,
  availableProviders: readonly SandboxDriverId[],
  options?: { strict?: boolean }
): {
  selected: SandboxDriverId | null
  ranked: ResolvedSandboxSpec[]
  excluded: { provider: SandboxDriverId, code: string, reason: string }[]
}

/** Parses "provider" or "provider:tier": "boat:small" becomes { id: 'boat', tier: 'small' }. Throws on unknown names. */
export declare function parseSandboxShorthand(shorthand: string): { id: SandboxDriverId, tier?: SandboxTierName }

interface RestDriverOptions {
  /** Container image with sh and coreutils or busybox. Default: node:22-bookworm. */
  image?: string
  workspaceBaseDir?: string
  limits?: Record<string, number>
  fetch?: typeof globalThis.fetch
  sleep?: (ms: number) => Promise<void>
}

export interface DaytonaSandboxDriverOptions extends RestDriverOptions {
  credentials: { apiKey: string, baseUrl?: string }
  /** Fixes CPU, RAM and disk, so it excludes image, cpu, memoryGB and diskGB. */
  snapshot?: string
  cpu?: number
  memoryGB?: number
  diskGB?: number
  /** Daytona region, such as 'us' or 'eu'. */
  target?: string
  readyTimeoutMs?: number
  readyPollMs?: number
}

export interface FlySandboxDriverOptions extends RestDriverOptions {
  /** Use a dedicated app: its secrets are visible inside every machine. */
  credentials: { apiToken: string, appName: string, baseUrl?: string }
  cpuKind?: 'shared' | 'performance'
  cpus?: number
  memoryMB?: number
  region?: string
  /** Default true. False leaves outbound networking open. */
  enforceNetworkPolicy?: boolean
  readyTimeoutMs?: number
  readyPollMs?: number
}

export interface ModalTransportRequest {
  method: string
  path: string
  query: Record<string, string>
  body?: unknown
  signal: AbortSignal
}

export interface ModalSandboxDriverOptions extends RestDriverOptions {
  /** baseUrl is your gateway (Modal has no public sandbox REST API). Required unless transport is given. */
  credentials: { tokenId: string, tokenSecret: string, baseUrl?: string }
  cpu?: number
  memoryMB?: number
  /** Replaces fetch. */
  transport?: (request: ModalTransportRequest) => Promise<{ status: number, body?: unknown }>
}

export declare function createDaytonaSandboxDriver(options: DaytonaSandboxDriverOptions): SandboxDriver<'daytona'>
export declare function createFlySandboxDriver(options: FlySandboxDriverOptions): SandboxDriver<'fly'>
export declare function createModalSandboxDriver(options: ModalSandboxDriverOptions): SandboxDriver<'modal'>

interface TierOptions { tier?: SandboxTierName, spec?: SandboxTierName | SandboxTierSpec, strictSpec?: boolean }

export declare function createSandboxDriver(options: { id: 'daytona' } & DaytonaSandboxDriverOptions & TierOptions): SandboxDriver<'daytona'>
export declare function createSandboxDriver(options: { id: 'fly' } & FlySandboxDriverOptions & TierOptions): SandboxDriver<'fly'>
export declare function createSandboxDriver(options: { id: 'modal' } & ModalSandboxDriverOptions & TierOptions): SandboxDriver<'modal'>
export declare function createSandboxDriver(options: Parameters<typeof createCoreSandboxDriver>[0]): CoreSandboxDriver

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

export declare class SandboxPoolError extends Error {
  readonly code: string
  readonly provider?: string
  constructor(message: string, options?: { code?: string, provider?: string, cause?: unknown })
}

export interface SandboxPoolOptions {
  minWarm?: number
  maxWarm?: number
  idleTtlMs?: number
  bootTimeoutMs?: number
  sweepIntervalMs?: number
  onBootError?: (error: unknown) => void
  now?: () => number
}

export interface SandboxPoolStats {
  readonly provider: SandboxDriverId
  readonly warm: number
  readonly booting: number
  readonly hits: number
  readonly misses: number
  readonly expired: number
  readonly bootErrors: number
  readonly closed: boolean
}

export interface SandboxPool<Id extends SandboxDriverId = SandboxDriverId> extends SandboxDriver<Id> {
  warm(count?: number): Promise<void>
  stats(): Readonly<SandboxPoolStats>
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

export declare function createSandboxPool<Id extends SandboxDriverId = SandboxDriverId>(
  driver: SandboxDriver<Id>,
  options?: SandboxPoolOptions
): SandboxPool<Id>
