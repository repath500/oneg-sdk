import type { OpenAIToolDefinition } from '../tools/index.mjs'

import type { createProvider as original, Provider as OriginalProvider, ProviderId as OriginalId } from '../index.mjs'
export type { AssistantContext } from '../index.mjs'

export type PresetId = 'groq' | 'together' | 'deepseek' | 'xai' | 'fireworks' | 'mistral' | 'cerebras' | 'ollama' | 'lmstudio'
export type ProviderId = OriginalId | PresetId
export interface Provider extends Omit<OriginalProvider, 'id'> { readonly id: ProviderId }
export declare const PROVIDER_PRESETS: Readonly<Record<PresetId, Readonly<{
  baseUrl: string
  apiKeyEnv: string
  requiresApiKey: boolean
  capabilities: Readonly<{ chatCompletions: true, streaming: true, tools: true }>
}>>>
export declare const SUPPORTED_PROVIDERS: readonly ProviderId[]
export declare function parseModelSpec(spec: string): { provider: ProviderId, model: string }
type LocalId = 'ollama' | 'lmstudio'
type Options = Parameters<typeof original>[0] | ({
  fetch?: Parameters<typeof original>[0]['fetch']
  timeoutMs?: number
  baseUrl?: string
  upstream?: never
} & ({ id: LocalId, apiKey?: string } | { id: Exclude<PresetId, LocalId>, apiKey: string }))
export declare function createProvider<T extends Options>(options: T): Provider & { readonly id: T['id'] }

export declare const DEFAULT_TIMEOUT_MS: number
export declare const MAX_REQUEST_BYTES: number
export declare const MAX_RESPONSE_BYTES: number
export declare const MAX_STREAM_BYTES: number
export declare const HARNESS_TOOLS: readonly OpenAIToolDefinition[]

export declare class ProviderError extends Error {
  readonly code: string
  readonly status: number | null
  readonly provider?: string
  readonly requestId?: string
  readonly retryAfterMs?: number
  constructor(message: string, options: {
    code: string, status?: number | null, provider?: string, requestId?: string, retryAfterMs?: number
  })
}

export declare function isProviderError(value: unknown): value is ProviderError
/** Returns the URL without a trailing slash. Throws on anything but https, or http on loopback. */
export declare function validateBaseUrl(baseUrl: unknown): string

export type RouterStrategy = 'failover' | 'fastest' | 'cheapest' | 'round-robin'

export interface ProviderRouteSpec {
  provider: Provider | Options
  model?: string
  id?: string
  label?: string
  costPerMillion?: number
  weight?: number
}

export interface ProviderRouterOptions {
  routes: readonly (Provider | ProviderRouteSpec)[]
  strategy?: RouterStrategy
  retryStatuses?: readonly number[]
  retryCodes?: readonly string[]
  failureThreshold?: number
  cooldownMs?: number
  now?: () => number
  onFailover?: (info: { from: string, to: string, error: unknown, attempt: number }) => void
}

export interface ProviderRouterRouteStats {
  readonly index: number
  readonly label: string
  readonly providerId: string
  readonly model: string | null
  readonly calls: number
  readonly successes: number
  readonly failures: number
  readonly consecutiveFailures: number
  readonly emaLatencyMs: number | null
  readonly lastErrorCode: string | null
  readonly circuit: 'closed' | 'open' | 'half-open'
  readonly openUntil: number | null
}

export interface ProviderRouter extends Provider {
  stats(): Readonly<{
    strategy: RouterStrategy
    totalCalls: number
    totalFailovers: number
    routes: readonly ProviderRouterRouteStats[]
  }>
  reset(): void
}

export declare const ROUTER_STRATEGIES: readonly RouterStrategy[]
export declare const DEFAULT_RETRY_STATUSES: readonly number[]
export declare const DEFAULT_RETRY_CODES: readonly string[]
export declare function createProviderRouter(options: ProviderRouterOptions): ProviderRouter
