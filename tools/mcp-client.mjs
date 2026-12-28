/**
 * Zero-dependency MCP (Model Context Protocol 2025-03-26) client supporting
 * both stdio and Streamable HTTP / SSE transports.
 */

import { spawn } from 'node:child_process'
import {
  CONTROL_CHARS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  ToolError,
  collectEnvSecrets,
  createCombinedSignal,
  deepFreeze,
  discardResponseBody,
  formatMcpToolName,
  getHeader,
  isPlainObject,
  isRedirectRejection,
  raceWithAbort,
  readBoundedResponseText,
  redactSecrets,
  truncateUtf8,
  validateEndpointUrl,
  validateHeaders,
  validatePositiveInt,
  validateSecret,
  validateTimeoutMs,
} from './helpers.mjs'

export const MCP_PROTOCOL_VERSION = '2025-03-26'

const CLIENT_INFO = Object.freeze({ name: 'cloud-agent', version: '0.1.0' })
const MAX_TOOL_PAGES = 100
const MAX_TOOLS = 1000
const MAX_STDERR_BYTES = 4096
const MAX_DESCRIPTION_BYTES = 4096
const MAX_SESSION_ID_LENGTH = 512
const STDIO_CLOSE_GRACE_MS = 1500
const HTTP_DELETE_TIMEOUT_MS = 5000

/** Minimal host environment variables safe to inherit for stdio MCP subprocesses. */
const SAFE_ENV_ALLOWLIST = Object.freeze([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SYSTEMROOT',
  'COMSPEC',
])

function normalizeNameFilter(value, label) {
  if (value === undefined) return null
  if (!(value instanceof Set) && !Array.isArray(value)) {
    throw new TypeError(`${label} must be an array or Set of tool name strings`)
  }
  const set = new Set()
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new TypeError(`${label} entries must be non-empty strings`)
    }
    set.add(item)
  }
  return set
}

function normalizeParametersSchema(schema) {
  if (!isPlainObject(schema)) {
    return deepFreeze({ type: 'object', properties: {}, additionalProperties: true })
  }
  const clone = structuredClone(schema)
  if (clone.type === undefined) clone.type = 'object'
  if (clone.type === 'object' && !isPlainObject(clone.properties)) {
    clone.properties = {}
  }
  return deepFreeze(clone)
}

function extractMcpText(result) {
  const parts = []
  if (Array.isArray(result?.content)) {
    for (const item of result.content) {
      if (isPlainObject(item) && item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text)
      }
    }
  }
  return parts.join('\n')
}

function validateSessionId(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SESSION_ID_LENGTH || CONTROL_CHARS.test(trimmed)) {
    return undefined
  }
  return trimmed
}

function parseContentType(header) {
  if (!header) return ''
  return header.split(';')[0].trim().toLowerCase()
}

function buildStdioEnv(customEnv) {
  const env = {}
  for (const key of SAFE_ENV_ALLOWLIST) {
    const value = process.env[key]
    if (typeof value === 'string') env[key] = value
  }
  if (customEnv !== undefined) {
    if (!isPlainObject(customEnv)) {
      throw new TypeError('env must be a plain object mapping variable names to strings')
    }
    for (const [key, value] of Object.entries(customEnv)) {
      if (typeof key !== 'string' || key.length === 0 || key.includes('=') || key.includes('\0')) {
        throw new TypeError('env contains an invalid environment variable name')
      }
      if (value === undefined) continue
      if (typeof value !== 'string' || value.includes('\0')) {
        throw new TypeError(`env value for '${key}' must be a string without NUL bytes`)
      }
      env[key] = value
    }
  }
  return env
}

function signalProcessTree(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch (err) {
      if (err?.code === 'ESRCH') return
    }
  }
  try {
    child.kill(signal)
  } catch (err) {
    if (err?.code !== 'ESRCH') {
      // Ignore already-dead race.
    }
  }
}

function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true)
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener('close', onClose)
      resolve(false)
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const onClose = () => {
      clearTimeout(timer)
      resolve(true)
    }
    child.once('close', onClose)
  })
}

function createStdioTransport(config, secrets) {
  const { command, args = [], cwd, env: customEnv } = config
  if (typeof command !== 'string' || command.length === 0 || command.includes('\0')) {
    throw new TypeError('stdio transport requires a non-empty command string')
  }
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || a.includes('\0'))) {
    throw new TypeError('args must be an array of strings without NUL bytes')
  }
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length === 0 || cwd.includes('\0'))) {
    throw new TypeError('cwd must be a non-empty string without NUL bytes')
  }

  const childEnv = buildStdioEnv(customEnv)
  const maxOutputBytes = config.maxOutputBytes
  const defaultTimeoutMs = config.timeoutMs

  let child
  try {
    child = spawn(command, args, {
      cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      shell: false,
    })
  } catch (err) {
    throw new ToolError(
      'MCP_SPAWN_ERROR',
      redactSecrets(`Failed to spawn MCP server '${config.name}': ${err?.message ?? 'unknown error'}`, secrets)
    )
  }

  const pending = new Map()
  let nextId = 0
  let closed = false
  let closePromise = null
  let stderrBuffer = Buffer.alloc(0)
  let spawnFailure = null

  function appendStderr(chunk) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (buf.byteLength >= MAX_STDERR_BYTES) {
      stderrBuffer = Buffer.from(buf.subarray(buf.byteLength - MAX_STDERR_BYTES))
      return
    }
    const combined = Buffer.concat([stderrBuffer, buf])
    stderrBuffer = combined.byteLength > MAX_STDERR_BYTES
      ? combined.subarray(combined.byteLength - MAX_STDERR_BYTES)
      : combined
  }

  function getStderrSnippet() {
    if (stderrBuffer.byteLength === 0) return ''
    return redactSecrets(truncateUtf8(stderrBuffer.toString('utf8').trim(), 512), secrets)
  }

  function failAll(error) {
    for (const entry of pending.values()) {
      entry.cleanup()
      entry.reject(error)
    }
    pending.clear()
  }

  function writeMessage(message) {
    if (closed) {
      return Promise.reject(new ToolError('MCP_CLOSED', `MCP server '${config.name}' is closed`))
    }
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(new ToolError('MCP_DISCONNECTED', `MCP server '${config.name}' stdin is not writable`))
    }
    const payload = JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'
    return new Promise((resolve, reject) => {
      try {
        child.stdin.write(payload, 'utf8', (err) => {
          if (err) {
            reject(new ToolError('MCP_DISCONNECTED', `Failed writing to MCP server '${config.name}' stdin`))
          } else {
            resolve()
          }
        })
      } catch {
        reject(new ToolError('MCP_DISCONNECTED', `Failed writing to MCP server '${config.name}' stdin`))
      }
    })
  }

  function handleLine(rawLine) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line.trim()) return

    let message
    try {
      message = JSON.parse(line)
    } catch {
      failAll(new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${config.name}' sent invalid JSON`))
      return
    }

    if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
      failAll(new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${config.name}' sent an invalid JSON-RPC message`))
      return
    }

    const { id, method, result, error } = message

    // Server-initiated request or notification.
    if (typeof method === 'string') {
      if (id !== undefined && (typeof id === 'string' || Number.isSafeInteger(id))) {
        writeMessage({
          id,
          error: { code: -32601, message: 'Method not supported by this client' },
        }).catch(() => {})
      }
      return
    }

    if (!pending.has(id)) return
    const entry = pending.get(id)
    pending.delete(id)
    entry.cleanup()

    const hasResult = Object.prototype.hasOwnProperty.call(message, 'result')
    const hasError = Object.prototype.hasOwnProperty.call(message, 'error')
    if (hasResult === hasError) {
      entry.reject(new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${config.name}' sent an invalid JSON-RPC response`))
      return
    }
    if (hasError) {
      const rpcCode = isPlainObject(error) && typeof error.code === 'number' ? error.code : undefined
      const rawMsg = isPlainObject(error) && typeof error.message === 'string' ? error.message : 'RPC error'
      entry.reject(new ToolError(
        'MCP_RPC_ERROR',
        redactSecrets(truncateUtf8(rawMsg, 512), secrets),
        { rpcCode }
      ))
      return
    }
    entry.resolve(result)
  }

  child.stderr?.on('data', appendStderr)
  child.stderr?.on('error', () => {})
  child.stdin?.on('error', () => {})

  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffered = ''
  let bufferedBytes = 0

  child.stdout?.on('data', (chunk) => {
    if (closed) return
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    let text
    try {
      text = decoder.decode(buf, { stream: true })
    } catch {
      failAll(new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${config.name}' emitted invalid UTF-8`))
      void close()
      return
    }
    buffered += text
    bufferedBytes += Buffer.byteLength(text, 'utf8')

    let newlineIndex
    while ((newlineIndex = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, newlineIndex)
      buffered = buffered.slice(newlineIndex + 1)
      const lineBytes = Buffer.byteLength(line, 'utf8')
      bufferedBytes = Buffer.byteLength(buffered, 'utf8')
      if (lineBytes > maxOutputBytes) {
        failAll(new ToolError('MCP_RESPONSE_TOO_LARGE', `MCP server '${config.name}' message exceeded maxOutputBytes`))
        void close()
        return
      }
      handleLine(line)
    }

    if (bufferedBytes > maxOutputBytes) {
      failAll(new ToolError('MCP_RESPONSE_TOO_LARGE', `MCP server '${config.name}' message exceeded maxOutputBytes`))
      void close()
    }
  })

  child.stdout?.on('error', () => {})

  child.on('error', (err) => {
    spawnFailure = err
    const msg = redactSecrets(`MCP server '${config.name}' failed to start: ${err?.message ?? 'spawn error'}`, secrets)
    failAll(new ToolError('MCP_SPAWN_ERROR', msg))
  })

  child.on('close', (code, signal) => {
    if (closed || spawnFailure) return
    const detail = getStderrSnippet()
    const suffix = detail ? `: ${detail}` : ''
    const statusText = signal ? `signal ${signal}` : `code ${code}`
    failAll(new ToolError('MCP_DISCONNECTED', `MCP server '${config.name}' exited (${statusText})${suffix}`))
  })

  function close() {
    if (closePromise) return closePromise
    closed = true
    failAll(new ToolError('MCP_CLOSED', `MCP server '${config.name}' was closed`))
    closePromise = (async () => {
      try { child.stdin?.end() } catch {}
      signalProcessTree(child, 'SIGTERM')
      const exitedGracefully = await waitForChildExit(child, STDIO_CLOSE_GRACE_MS)
      if (!exitedGracefully) {
        signalProcessTree(child, 'SIGKILL')
        await waitForChildExit(child, STDIO_CLOSE_GRACE_MS)
      }
      try { child.stdin?.destroy() } catch {}
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
    })()
    return closePromise
  }

  return {
    setProtocolVersion() {},
    async notify(method, params) {
      await writeMessage(params === undefined ? { method } : { method, params })
    },
    request(method, params, options = {}) {
      if (closed) {
        return Promise.reject(new ToolError('MCP_CLOSED', `MCP server '${config.name}' is closed`))
      }
      if (spawnFailure) {
        const msg = redactSecrets(`MCP server '${config.name}' failed to start: ${spawnFailure?.message ?? 'spawn error'}`, secrets)
        return Promise.reject(new ToolError('MCP_SPAWN_ERROR', msg))
      }
      const timeoutMs = options.timeoutMs !== undefined
        ? validateTimeoutMs(options.timeoutMs, 'timeoutMs', defaultTimeoutMs)
        : defaultTimeoutMs
      const id = ++nextId
      const combined = createCombinedSignal(options.signal, timeoutMs)

      return new Promise((resolve, reject) => {
        const onAbort = () => {
          if (!pending.has(id)) return
          pending.delete(id)
          combined.dispose()
          if (!closed && method !== 'initialize') {
            writeMessage({
              method: 'notifications/cancelled',
              params: {
                requestId: id,
                reason: combined.timedOut() ? 'Request timed out' : 'Client cancelled',
              },
            }).catch(() => {})
          }
          reject(new ToolError(
            combined.timedOut() ? 'MCP_TIMEOUT' : 'MCP_ABORTED',
            combined.timedOut()
              ? `MCP request '${method}' timed out after ${timeoutMs}ms`
              : `MCP request '${method}' was aborted`
          ))
        }

        if (combined.signal.aborted) {
          combined.dispose()
          reject(new ToolError(
            combined.timedOut() ? 'MCP_TIMEOUT' : 'MCP_ABORTED',
            combined.timedOut()
              ? `MCP request '${method}' timed out`
              : `MCP request '${method}' was aborted`
          ))
          return
        }

        combined.signal.addEventListener('abort', onAbort, { once: true })
        pending.set(id, {
          resolve,
          reject,
          cleanup() {
            combined.signal.removeEventListener('abort', onAbort)
            combined.dispose()
          },
        })

        const payload = params === undefined ? { id, method } : { id, method, params }
        writeMessage(payload).catch((err) => {
          const entry = pending.get(id)
          if (!entry) return
          pending.delete(id)
          entry.cleanup()
          entry.reject(err)
        })
      })
    },
    close,
  }
}

/**
 * Parses a Streamable HTTP `text/event-stream` response until the JSON-RPC
 * response with `expectedId` is received or `maxBytes` is exceeded.
 */
async function readSseForResponse(response, { expectedId, maxBytes, signal, makeAbortError, makeTooLargeError, serverName, secrets }) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let totalBytes = 0
  let dataLines = []

  function processEvent() {
    if (dataLines.length === 0) return { found: false }
    const rawData = dataLines.join('\n')
    dataLines = []
    if (!rawData.trim()) return { found: false }
    let parsed
    try {
      parsed = JSON.parse(rawData)
    } catch {
      throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${serverName}' sent invalid JSON inside SSE event`)
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    for (const msg of messages) {
      if (!isPlainObject(msg) || msg.jsonrpc !== '2.0') {
        throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${serverName}' sent invalid JSON-RPC in SSE event`)
      }
      if (typeof msg.method === 'string') continue
      if (msg.id === expectedId) return { found: true, message: msg }
    }
    return { found: false }
  }

  function processLine(line) {
    if (line === '') return processEvent()
    if (line.startsWith(':')) return { found: false }
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') dataLines.push(value)
    return { found: false }
  }

  function consumeText(text, flush = false) {
    buffer += text
    let match
    while ((match = /\r\n|\n|\r/.exec(buffer)) !== null) {
      const line = buffer.slice(0, match.index)
      buffer = buffer.slice(match.index + match[0].length)
      const outcome = processLine(line)
      if (outcome.found) return outcome
    }
    if (flush) {
      if (buffer.length > 0) {
        const line = buffer
        buffer = ''
        const outcome = processLine(line)
        if (outcome.found) return outcome
      }
      return processEvent()
    }
    return { found: false }
  }

  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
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
        if (totalBytes > maxBytes) throw makeTooLargeError()
        let text
        try {
          text = decoder.decode(chunk, { stream: true })
        } catch {
          throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${serverName}' SSE stream is not valid UTF-8`)
        }
        const outcome = consumeText(text, false)
        if (outcome.found) {
          try { Promise.resolve(reader.cancel()).catch(() => {}) } catch {}
          return outcome.message
        }
      }
      let tail = ''
      try {
        tail = decoder.decode()
      } catch {
        throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${serverName}' SSE stream is not valid UTF-8`)
      }
      const outcome = consumeText(tail, true)
      if (outcome.found) return outcome.message
      throw new ToolError(
        'MCP_PROTOCOL_ERROR',
        redactSecrets(`MCP server '${serverName}' closed SSE stream before returning a response`, secrets)
      )
    } catch (err) {
      try { Promise.resolve(reader.cancel()).catch(() => {}) } catch {}
      if (err instanceof ToolError) throw err
      if (signal.aborted) throw makeAbortError()
      throw new ToolError('MCP_NETWORK_ERROR', `Failed to read SSE response from MCP server '${serverName}'`)
    } finally {
      try { reader.releaseLock() } catch {}
    }
  }

  const text = await readBoundedResponseText(response, {
    maxBytes,
    signal,
    makeAbortError,
    makeTooLargeError,
    makeNetworkError: () => new ToolError('MCP_NETWORK_ERROR', `Failed to read SSE response from MCP server '${serverName}'`),
  })
  const outcome = consumeText(text, true)
  if (outcome.found) return outcome.message
  throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${serverName}' SSE response did not match request id`)
}

function createHttpTransport(config, secrets) {
  const url = validateEndpointUrl(config.url, 'url')
  const { normalized: baseHeaders } = validateHeaders(config.headers)
  if (config.token !== undefined) {
    if (Object.prototype.hasOwnProperty.call(baseHeaders, 'authorization')) {
      throw new TypeError('Specify either token or headers.authorization, not both')
    }
    baseHeaders.authorization = `Bearer ${config.token}`
  }

  const fetchImpl = config.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetch must be a function')
  }

  const maxOutputBytes = config.maxOutputBytes
  const defaultTimeoutMs = config.timeoutMs

  let nextId = 0
  let sessionId = null
  let negotiatedProtocolVersion = null
  let closed = false
  let closePromise = null

  function buildHeaders({ includeJsonContent = false } = {}) {
    const headers = { ...baseHeaders }
    if (includeJsonContent) {
      headers['content-type'] = 'application/json'
      headers.accept = 'application/json, text/event-stream'
    }
    if (sessionId) headers['mcp-session-id'] = sessionId
    if (negotiatedProtocolVersion) headers['mcp-protocol-version'] = negotiatedProtocolVersion
    return headers
  }

  function captureSessionId(response) {
    const raw = getHeader(response?.headers, 'mcp-session-id')
    if (raw === undefined) return
    const valid = validateSessionId(raw)
    if (valid) sessionId = valid
  }

  async function sendPost(body, options, expectResponse) {
    if (closed) {
      throw new ToolError('MCP_CLOSED', `MCP server '${config.name}' is closed`)
    }
    const timeoutMs = options.timeoutMs !== undefined
      ? validateTimeoutMs(options.timeoutMs, 'timeoutMs', defaultTimeoutMs)
      : defaultTimeoutMs
    const combined = createCombinedSignal(options.signal, timeoutMs)
    const makeAbortError = () => new ToolError(
      combined.timedOut() ? 'MCP_TIMEOUT' : 'MCP_ABORTED',
      combined.timedOut()
        ? `MCP request to '${config.name}' timed out after ${timeoutMs}ms`
        : `MCP request to '${config.name}' was aborted`
    )
    const makeTooLargeError = () => new ToolError(
      'MCP_RESPONSE_TOO_LARGE',
      `MCP server '${config.name}' response exceeded maxOutputBytes`
    )

    try {
      let response
      try {
        response = await raceWithAbort(
          fetchImpl(url, {
            method: 'POST',
            headers: buildHeaders({ includeJsonContent: true }),
            body: JSON.stringify(body),
            redirect: 'error',
            signal: combined.signal,
          }),
          combined.signal,
          makeAbortError
        )
      } catch (err) {
        if (err instanceof ToolError) throw err
        if (combined.signal.aborted) throw makeAbortError()
        if (isRedirectRejection(err)) {
          throw new ToolError('MCP_REDIRECT_REJECTED', `MCP server '${config.name}' attempted a redirect, which is disallowed`)
        }
        throw new ToolError('MCP_NETWORK_ERROR', `Network request to MCP server '${config.name}' failed`)
      }

      if (response.status >= 300 && response.status < 400) {
        discardResponseBody(response)
        throw new ToolError(
          'MCP_REDIRECT_REJECTED',
          `MCP server '${config.name}' returned redirect status ${response.status}, which is disallowed`,
          { status: response.status }
        )
      }

      captureSessionId(response)

      if (!response.ok) {
        discardResponseBody(response)
        throw new ToolError(
          'MCP_HTTP_ERROR',
          `MCP server '${config.name}' returned HTTP ${response.status}`,
          { status: response.status }
        )
      }

      if (!expectResponse) {
        discardResponseBody(response)
        return undefined
      }

      if (response.status === 202 || response.status === 204) {
        discardResponseBody(response)
        throw new ToolError(
          'MCP_PROTOCOL_ERROR',
          `MCP server '${config.name}' returned HTTP ${response.status} without a JSON-RPC response`,
          { status: response.status }
        )
      }

      const contentType = parseContentType(getHeader(response.headers, 'content-type'))
      let message
      if (contentType === 'text/event-stream') {
        message = await readSseForResponse(response, {
          expectedId: body.id,
          maxBytes: maxOutputBytes,
          signal: combined.signal,
          makeAbortError,
          makeTooLargeError,
          serverName: config.name,
          secrets,
        })
      } else if (contentType === 'application/json' || contentType.endsWith('+json')) {
        const text = await readBoundedResponseText(response, {
          maxBytes: maxOutputBytes,
          signal: combined.signal,
          makeAbortError,
          makeTooLargeError,
          makeNetworkError: () => new ToolError('MCP_NETWORK_ERROR', `Failed to read response from MCP server '${config.name}'`),
        })
        let parsed
        try {
          parsed = JSON.parse(text)
        } catch {
          throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${config.name}' returned invalid JSON`)
        }
        const candidates = Array.isArray(parsed) ? parsed : [parsed]
        message = candidates.find(
          (item) => isPlainObject(item) && item.jsonrpc === '2.0' && typeof item.method !== 'string' && item.id === body.id
        )
        if (!message) {
          throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${config.name}' response did not match request id`)
        }
      } else {
        discardResponseBody(response)
        throw new ToolError(
          'MCP_PROTOCOL_ERROR',
          `MCP server '${config.name}' returned unsupported content-type`
        )
      }

      const hasResult = Object.prototype.hasOwnProperty.call(message, 'result')
      const hasError = Object.prototype.hasOwnProperty.call(message, 'error')
      if (hasResult === hasError) {
        throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${config.name}' returned an invalid JSON-RPC response`)
      }
      if (hasError) {
        const rpcCode = isPlainObject(message.error) && typeof message.error.code === 'number'
          ? message.error.code
          : undefined
        const rawMsg = isPlainObject(message.error) && typeof message.error.message === 'string'
          ? message.error.message
          : 'RPC error'
        throw new ToolError(
          'MCP_RPC_ERROR',
          redactSecrets(truncateUtf8(rawMsg, 512), secrets),
          { rpcCode }
        )
      }
      return message.result
    } finally {
      combined.dispose()
    }
  }

  return {
    setProtocolVersion(version) {
      negotiatedProtocolVersion = version
    },
    async notify(method, params) {
      const payload = params === undefined
        ? { jsonrpc: '2.0', method }
        : { jsonrpc: '2.0', method, params }
      await sendPost(payload, {}, false)
    },
    async request(method, params, options = {}) {
      const id = ++nextId
      const payload = params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params }
      return sendPost(payload, options, true)
    },
    close() {
      if (closePromise) return closePromise
      closed = true
      const activeSessionId = sessionId
      sessionId = null
      closePromise = (async () => {
        if (!activeSessionId) return
        const combined = createCombinedSignal(undefined, Math.min(defaultTimeoutMs, HTTP_DELETE_TIMEOUT_MS))
        try {
          const headers = { ...baseHeaders, 'mcp-session-id': activeSessionId }
          if (negotiatedProtocolVersion) headers['mcp-protocol-version'] = negotiatedProtocolVersion
          const response = await raceWithAbort(
            fetchImpl(url, {
              method: 'DELETE',
              headers,
              redirect: 'error',
              signal: combined.signal,
            }),
            combined.signal,
            () => new ToolError('MCP_TIMEOUT', 'Session termination timed out')
          )
          discardResponseBody(response)
        } catch {
          // Best-effort DELETE; servers may reject with 405 or already drop the session.
        } finally {
          combined.dispose()
        }
      })()
      return closePromise
    },
  }
}

/**
 * Connects to an MCP server over stdio or Streamable HTTP/SSE, performs the
 * full initialization handshake, lists tools with pagination, and returns a
 * managed handle for invoking allowed tools and closing cleanly.
 */
export async function connectMcpServer(config) {
  if (!isPlainObject(config)) {
    throw new TypeError('config must be a plain object')
  }
  if (
    typeof config.name !== 'string' ||
    config.name.trim().length === 0 ||
    config.name.length > 128 ||
    CONTROL_CHARS.test(config.name)
  ) {
    throw new TypeError('config.name must be a non-empty single-line string (<= 128 chars)')
  }
  if (config.transport !== 'stdio' && config.transport !== 'http') {
    throw new TypeError("config.transport must be 'stdio' or 'http'")
  }

  const name = config.name.trim()
  const timeoutMs = validateTimeoutMs(config.timeoutMs, 'timeoutMs', DEFAULT_TIMEOUT_MS)
  const maxOutputBytes = validatePositiveInt(config.maxOutputBytes, 'maxOutputBytes', {
    min: 1024,
    max: 64 * 1024 * 1024,
    fallback: DEFAULT_MAX_OUTPUT_BYTES,
  })
  const allowTools = normalizeNameFilter(config.allowTools, 'allowTools')
  const denyTools = normalizeNameFilter(config.denyTools, 'denyTools')

  const secrets = []
  let token
  if (config.transport === 'http') {
    if (config.token !== undefined) {
      token = validateSecret(config.token, 'token')
      secrets.push(token)
    }
    const headerCheck = validateHeaders(config.headers)
    secrets.push(...headerCheck.secrets)
  } else {
    secrets.push(...collectEnvSecrets(config.env))
  }

  const normalizedConfig = { ...config, name, timeoutMs, maxOutputBytes, token }
  const transport = config.transport === 'stdio'
    ? createStdioTransport(normalizedConfig, secrets)
    : createHttpTransport(normalizedConfig, secrets)

  let closed = false

  try {
    const initResult = await transport.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    })

    if (!isPlainObject(initResult) || typeof initResult.protocolVersion !== 'string' || !initResult.protocolVersion.trim()) {
      throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${name}' returned an invalid initialize result`)
    }
    const protocolVersion = initResult.protocolVersion.trim()
    transport.setProtocolVersion(protocolVersion)

    await transport.notify('notifications/initialized')

    const rawTools = []
    const seenCursors = new Set()
    let cursor = undefined
    const advertisesTools = isPlainObject(initResult.capabilities) && initResult.capabilities.tools !== undefined

    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      let pageResult
      try {
        pageResult = await transport.request('tools/list', cursor !== undefined ? { cursor } : {})
      } catch (err) {
        if (!advertisesTools && err instanceof ToolError && err.rpcCode === -32601 && page === 0) {
          pageResult = { tools: [] }
        } else {
          throw err
        }
      }

      if (!isPlainObject(pageResult) || !Array.isArray(pageResult.tools)) {
        throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${name}' returned an invalid tools/list result`)
      }

      for (const tool of pageResult.tools) {
        if (!isPlainObject(tool) || typeof tool.name !== 'string' || tool.name.length === 0) {
          throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${name}' listed a tool with an invalid name`)
        }
        rawTools.push(tool)
        if (rawTools.length > MAX_TOOLS) {
          throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${name}' exceeded maximum tool count (${MAX_TOOLS})`)
        }
      }

      const nextCursor = pageResult.nextCursor
      if (typeof nextCursor === 'string' && nextCursor.length > 0) {
        if (seenCursors.has(nextCursor)) {
          throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${name}' returned a repeated pagination cursor`)
        }
        seenCursors.add(nextCursor)
        cursor = nextCursor
      } else {
        break
      }
      if (page === MAX_TOOL_PAGES - 1) {
        throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${name}' exceeded maximum tools/list pages (${MAX_TOOL_PAGES})`)
      }
    }

    const usedNames = new Set()
    const tools = []
    const byPrefixed = new Map()
    const byRaw = new Map()

    for (const tool of rawTools) {
      if (allowTools && !allowTools.has(tool.name)) continue
      if (denyTools && denyTools.has(tool.name)) continue
      let prefixed = formatMcpToolName(name, tool.name, false)
      if (usedNames.has(prefixed)) {
        prefixed = formatMcpToolName(name, tool.name, true)
      }
      if (usedNames.has(prefixed)) {
        throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${name}' produced duplicate tool name '${prefixed}'`)
      }
      usedNames.add(prefixed)

      const entry = Object.freeze({
        name: prefixed,
        rawName: tool.name,
        server: name,
        description: truncateUtf8(typeof tool.description === 'string' ? tool.description : '', MAX_DESCRIPTION_BYTES),
        parameters: normalizeParametersSchema(tool.inputSchema),
      })
      tools.push(entry)
      byPrefixed.set(prefixed, entry)
      byRaw.set(tool.name, entry)
    }

    const frozenTools = Object.freeze(tools)

    return {
      name,
      protocolVersion,
      tools: frozenTools,
      async callTool(toolName, args = {}, options = {}) {
        if (closed) {
          throw new ToolError('MCP_CLOSED', `MCP server '${name}' is closed`)
        }
        if (typeof toolName !== 'string' || toolName.length === 0) {
          throw new TypeError('toolName must be a non-empty string')
        }
        const entry = byPrefixed.get(toolName) ?? byRaw.get(toolName)
        if (!entry) {
          throw new ToolError('TOOL_NOT_ALLOWED', `Tool '${truncateUtf8(toolName, 64)}' is not available on MCP server '${name}'`)
        }
        if (args !== undefined && args !== null && !isPlainObject(args)) {
          throw new TypeError('args must be a plain object')
        }
        const result = await transport.request(
          'tools/call',
          { name: entry.rawName, arguments: args ?? {} },
          options
        )
        if (!isPlainObject(result)) {
          throw new ToolError('MCP_PROTOCOL_ERROR', `MCP server '${name}' returned an invalid tools/call result`)
        }
        const text = extractMcpText(result)
        return {
          isError: result.isError === true,
          content: Array.isArray(result.content) ? result.content : [],
          ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
          text,
        }
      },
      async close() {
        closed = true
        await transport.close()
      },
    }
  } catch (err) {
    closed = true
    await transport.close().catch(() => {})
    if (err instanceof ToolError) {
      throw new ToolError(err.code, redactSecrets(err.message, secrets), {
        status: err.status,
        rpcCode: err.rpcCode,
      })
    }
    throw new ToolError('MCP_ERROR', redactSecrets(err?.message ?? 'MCP connection failed', secrets))
  }
}
