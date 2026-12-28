import type { OpenAIToolDefinition } from '../tools/index.mjs'

export { createProvider } from '../index.mjs'
export type { AssistantContext, Provider, ProviderId } from '../index.mjs'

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
