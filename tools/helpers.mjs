/**
 * Shared security, validation, bounding, and error utilities for external tools.
 * Zero-dependency Node 22 ESM.
 */

import { createHash } from 'node:crypto'

export const DEFAULT_TIMEOUT_MS = 30_000
export const MAX_TIMEOUT_MS = 600_000
export const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576
export const DEFAULT_MAX_RESULT_BYTES = 32_768
export const SAFE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/
export const CONTROL_CHARS = /[\x00-\x1f\x7f]/

const SENSITIVE_NAME = /(?:token|secret|password|passwd|auth|api[-_]?key|cookie|credential)/i
const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'cookie',
  'set-cookie',
  'x-auth-token',
  'x-access-token',
  'x-github-token',
])
const DISALLOWED_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
])
const TOKEN_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi,
  /(Basic\s+)[A-Za-z0-9+/=]{4,}/gi,
  /(token\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
]

export class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ status?: number | null, rpcCode?: number, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ToolError'
    this.code = code
    if (options.status !== undefined) {
      this.status = typeof options.status === 'number' ? options.status : null
    }
    if (options.rpcCode !== undefined) {
      this.rpcCode = options.rpcCode
    }
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const key of Object.keys(value)) {
    deepFreeze(value[key], seen)
  }
  return Object.freeze(value)
}

export function validatePositiveInt(value, name, { min = 1, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
  if (value === undefined && fallback !== undefined) return fallback
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

export function validateTimeoutMs(value, name = 'timeoutMs', fallback = DEFAULT_TIMEOUT_MS) {
  return validatePositiveInt(value, name, { min: 1, max: MAX_TIMEOUT_MS, fallback })
}

export function validateSecret(value, name = 'token') {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value !== value.trim() ||
    CONTROL_CHARS.test(value)
  ) {
    throw new TypeError(`${name} must be a non-empty single-line string without control characters or outer whitespace`)
  }
  return value
}

/**
 * Validates an HTTPS URL (or loopback HTTP on 127.0.0.1 / localhost) without
 * embedded credentials, query strings, or fragments.
 */
export function validateEndpointUrl(rawUrl, label = 'url', { stripTrailingSlash = false } = {}) {
  const url = typeof rawUrl === 'string' && URL.canParse(rawUrl) ? new URL(rawUrl) : undefined
  const loopback = url?.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
  if (!url || (url.protocol !== 'https:' && !loopback) || url.username || url.password || url.search || url.hash) {
    throw new TypeError(
      `${label} must be an https:// URL, or http:// on 127.0.0.1 or localhost, without credentials, query, or fragment`
    )
  }
  return stripTrailingSlash ? url.href.replace(/\/+$/, '') : url.href
}

export function validateHeaders(headers, label = 'headers') {
  if (headers === undefined) return { normalized: {}, secrets: [] }
  if (!isPlainObject(headers)) {
    throw new TypeError(`${label} must be a plain object mapping header names to strings`)
  }
  const normalized = {}
  const secrets = []
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (
      typeof rawKey !== 'string' ||
      rawKey.length === 0 ||
      !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(rawKey)
    ) {
      throw new TypeError(`${label} contains an invalid HTTP header name`)
    }
    const lower = rawKey.toLowerCase()
    if (DISALLOWED_HEADERS.has(lower)) {
      throw new TypeError(`${label} cannot override restricted header '${lower}'`)
    }
    if (typeof rawValue !== 'string' || CONTROL_CHARS.test(rawValue)) {
      throw new TypeError(`${label} value for '${lower}' must be a string without control characters`)
    }
    normalized[lower] = rawValue
    if (SENSITIVE_HEADERS.has(lower) || SENSITIVE_NAME.test(lower)) {
      collectHeaderSecret(rawValue, secrets)
    }
  }
  return { normalized, secrets }
}

function collectHeaderSecret(value, secrets) {
  const trimmed = value.trim()
  if (trimmed.length >= 4) secrets.push(trimmed)
  const parts = trimmed.split(/\s+/)
  if (parts.length >= 2) {
    const rest = parts.slice(1).join(' ').trim()
    if (rest.length >= 4) secrets.push(rest)
  }
}

export function collectEnvSecrets(env) {
  if (!isPlainObject(env)) return []
  const secrets = []
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && value.length >= 4 && SENSITIVE_NAME.test(key)) {
      secrets.push(value)
    }
  }
  return secrets
}

export function redactSecrets(input, secrets = []) {
  let text = typeof input === 'string' ? input : String(input ?? '')
  const sorted = [...new Set(secrets)]
    .filter((s) => typeof s === 'string' && s.length >= 4)
    .sort((a, b) => b.length - a.length)
  for (const secret of sorted) {
    text = text.replaceAll(secret, '[REDACTED]')
  }
  for (const pattern of TOKEN_PATTERNS) {
    text = text.replace(pattern, (match, prefix) => (prefix ? `${prefix}[REDACTED]` : '[REDACTED]'))
  }
  return text
}

export function sanitizeSegment(raw, fallback = 'tool') {
  const cleaned = String(raw ?? '')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '')
  return cleaned || fallback
}

export function formatMcpToolName(serverName, toolName, forceHash = false) {
  const safeServer = sanitizeSegment(serverName, 'server')
  const safeTool = sanitizeSegment(toolName, 'tool')
  const candidate = `mcp__${safeServer}__${safeTool}`
  if (!forceHash && candidate.length <= 64 && SAFE_TOOL_NAME.test(candidate)) {
    return candidate
  }
  const hash = createHash('sha256')
    .update(`${serverName}\0${toolName}`)
    .digest('hex')
    .slice(0, 8)
  const suffix = `_${hash}`
  const maxPrefix = 64 - suffix.length
  const prefix = candidate.slice(0, maxPrefix).replace(/_+$/g, '') || 'mcp'
  return `${prefix}${suffix}`
}

export function createCombinedSignal(callerSignal, timeoutMs) {
  const controller = new AbortController()
  let timedOut = false
  let timer = null
  let onCallerAbort = null

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason)
    } else {
      onCallerAbort = () => controller.abort(callerSignal.reason)
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
  }

  if (typeof timeoutMs === 'number' && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('timeout'))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose() {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort)
        onCallerAbort = null
      }
    },
  }
}

export function raceWithAbort(promise, signal, makeAbortError) {
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(makeAbortError())
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {})
      reject(makeAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

export function isRedirectRejection(err) {
  let current = err
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const msg = current.message
    if (typeof msg === 'string' && /redirect/i.test(msg)) return true
    current = current.cause
  }
  return false
}

export function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === 'string' && value.length > 0) {
      return value
    }
  }
  return undefined
}

export function discardResponseBody(response) {
  try {
    const body = response?.body
    if (body && typeof body.cancel === 'function') {
      Promise.resolve(body.cancel()).catch(() => {})
    }
  } catch {
    // Ignore cleanup errors.
  }
}

export async function readBoundedResponseText(response, { maxBytes, signal, makeAbortError, makeTooLargeError, makeNetworkError }) {
  const contentLength = getHeader(response?.headers, 'content-length')
  if (contentLength !== undefined) {
    const trimmed = contentLength.trim()
    if (/^\d+$/.test(trimmed)) {
      const declared = Number(trimmed)
      if (!Number.isSafeInteger(declared) || declared > maxBytes) {
        discardResponseBody(response)
        throw makeTooLargeError()
      }
    }
  }

  const decoder = new TextDecoder('utf-8', { fatal: true })

  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await raceWithAbort(reader.read(), signal, makeAbortError)
        if (done) break
        if (value === undefined || value === null) continue
        const chunk =
          value instanceof Uint8Array
            ? value
            : typeof value === 'string'
              ? Buffer.from(value, 'utf8')
              : new Uint8Array(value)
        totalBytes += chunk.byteLength
        if (totalBytes > maxBytes) {
          throw makeTooLargeError()
        }
        chunks.push(chunk)
      }
    } catch (err) {
      try { Promise.resolve(reader.cancel()).catch(() => {}) } catch {}
      if (err instanceof ToolError) throw err
      if (signal.aborted) throw makeAbortError()
      throw makeNetworkError(err)
    } finally {
      try { reader.releaseLock() } catch {}
    }
    try {
      return decoder.decode(Buffer.concat(chunks, totalBytes))
    } catch {
      throw new ToolError('INVALID_RESPONSE', 'Response body is not valid UTF-8')
    }
  }

  if (typeof response?.text === 'function') {
    let text
    try {
      text = await raceWithAbort(response.text(), signal, makeAbortError)
    } catch (err) {
      if (err instanceof ToolError) throw err
      if (signal.aborted) throw makeAbortError()
      throw makeNetworkError(err)
    }
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw makeTooLargeError()
    }
    return text
  }

  return ''
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting
 * multi-byte characters or UTF-16 surrogate pairs.
 */
export function truncateUtf8(text, maxBytes) {
  if (maxBytes <= 0) return ''
  const str = String(text ?? '')
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let used = 0
  let end = 0
  for (const char of str) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > maxBytes) break
    used += size
    end += char.length
  }
  return str.slice(0, end)
}

/**
 * Returns a JSON string guaranteed to fit within `maxBytes` UTF-8 bytes.
 * If the input is already a string within budget, returns it verbatim.
 */
export function boundJsonResult(value, maxBytes = DEFAULT_MAX_RESULT_BYTES) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  const originalBytes = Buffer.byteLength(serialized, 'utf8')
  if (originalBytes <= maxBytes) return serialized

  const base = { truncated: true, originalBytes, preview: '' }
  const overhead = Buffer.byteLength(JSON.stringify(base), 'utf8')
  if (overhead >= maxBytes) {
    return truncateUtf8(serialized, maxBytes)
  }

  let budget = maxBytes - overhead
  let preview = truncateUtf8(serialized, budget)
  // JSON escaping can expand characters (quotes, backslashes, newlines, control chars).
  while (preview.length > 0) {
    const candidate = JSON.stringify({ truncated: true, originalBytes, preview })
    const size = Buffer.byteLength(candidate, 'utf8')
    if (size <= maxBytes) return candidate
    const excess = size - maxBytes
    const nextBudget = Math.max(0, Buffer.byteLength(preview, 'utf8') - Math.max(excess, Math.ceil(preview.length * 0.1)))
    preview = truncateUtf8(preview, nextBudget)
  }
  return JSON.stringify({ truncated: true, originalBytes, preview: '' })
}
