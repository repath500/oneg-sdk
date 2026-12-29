export class ExternalHarnessError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ExternalHarnessError'
    this.code = code
  }
}

export const fail = (code, message, cause) => {
  throw new ExternalHarnessError(code, message, cause && { cause })
}

/** A relative path that stays inside its folder. */
export const safePath = path => typeof path === 'string' && path.trim() !== '' && !path.includes('\\') && !path.includes('\0') &&
  path.split('/').every(part => part && part !== '.' && part !== '..')

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// Newline-delimited JSON-RPC over a duplex byte stream. ACP puts jsonrpc: "2.0"
// on every message. Codex app-server omits it. Everything else is shared.
export function createPeer({ transport, header = {}, onRequest, onNotification, maxLineBytes, maxTotalBytes }) {
  const pending = new Map()
  let nextId = 0
  let failure
  let rejectClosed
  // Rejects once when the stream breaks. Never resolves.
  const closed = new Promise((_, reject) => { rejectClosed = reject })
  closed.catch(() => {})

  function shut(error) {
    if (failure) return
    failure = error
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
    rejectClosed(error)
  }

  async function send(message) {
    if (failure) throw failure
    try {
      await transport.write(JSON.stringify({ ...header, ...message }) + '\n')
    } catch (cause) {
      shut(new ExternalHarnessError('disconnected', 'Agent input stream failed', { cause }))
      throw failure
    }
  }

  function receive(line) {
    let message
    try { message = JSON.parse(line) } catch { fail('protocol_error', 'Agent sent invalid JSON') }
    if (!record(message) || (header.jsonrpc && message.jsonrpc !== header.jsonrpc)) {
      fail('protocol_error', 'Agent sent an invalid message')
    }
    const { id, method, params, result, error } = message
    if (typeof method === 'string') {
      if (id === undefined) return onNotification(method, params ?? {})
      // Zero is a valid id. OpenCode starts there.
      if (typeof id !== 'string' && !Number.isSafeInteger(id)) fail('protocol_error', 'Invalid request id')
      const answer = onRequest(method, params ?? {})
      // Do not block the reader on agent backpressure. send() records failures.
      send(answer === undefined
        ? { id, error: { code: -32601, message: 'Method not supported by this client' } }
        : { id, result: answer }).catch(() => {})
      return
    }
    const waiter = pending.get(id)
    if (!waiter || (error === undefined) === (result === undefined)) {
      fail('protocol_error', 'Agent sent an unmatched response')
    }
    pending.delete(id)
    if (error === undefined) return waiter.resolve(result)
    waiter.reject(new ExternalHarnessError('agent_error', `${waiter.method} was rejected`, { cause: error }))
  }

  async function pump() {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let buffer = ''
    let total = 0
    for await (const chunk of transport.output) {
      if (failure) return
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += bytes.byteLength
      if (total > maxTotalBytes) fail('protocol_error', 'Agent output limit exceeded')
      try { buffer += decoder.decode(bytes, { stream: true }) } catch {
        fail('protocol_error', 'Agent output is not UTF-8')
      }
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (Buffer.byteLength(line) > maxLineBytes) fail('protocol_error', 'Agent message limit exceeded')
        if (line.trim()) receive(line)
      }
      if (Buffer.byteLength(buffer) > maxLineBytes) fail('protocol_error', 'Agent message limit exceeded')
    }
    fail('disconnected', 'Agent closed its output before finishing')
  }
  pump().catch(error => shut(error instanceof ExternalHarnessError
    ? error : new ExternalHarnessError('disconnected', 'Agent output stream failed', { cause: error })))

  return {
    closed,
    notify: (method, params) => send(params === undefined ? { method } : { method, params }),
    request(method, params, timeoutMs) {
      const id = ++nextId
      return new Promise((resolve, reject) => {
        const timer = timeoutMs && setTimeout(() => {
          pending.delete(id)
          const error = new ExternalHarnessError('timeout', `${method} timed out`)
          reject(error)
          shut(error)
        }, timeoutMs)
        const settle = callback => value => { clearTimeout(timer); callback(value) }
        pending.set(id, { method, resolve: settle(resolve), reject: settle(reject) })
        send({ id, method, params }).catch(settle(reject))
      })
    }
  }
}
