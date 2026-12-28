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
export declare function parseModelSpec(spec: string): { provider: ProviderId, model: string, upstream?: string }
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
