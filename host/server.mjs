import { createServer } from 'node:http'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { error } from './transport.mjs'

const MAX_BODY_BYTES = 1048576 // 1 MiB
const DEFAULT_MAX_CONCURRENT_RUNS = 8
const DEFAULT_KEEPALIVE_MS = 15000
const DEFAULT_POLL_INTERVAL_MS = 100
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function validateWebhook(webhook) {
  if (webhook === undefined) return null
  if (!webhook || typeof webhook !== 'object' || Array.isArray(webhook)) {
    throw new TypeError('Expected webhook object { url, secret? }')
  }
  let parsed
  try {
    parsed = new URL(webhook.url)
  } catch {
    throw new TypeError('Expected valid webhook url')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError('Webhook url must use http: or https:')
  }
  if (parsed.protocol !== 'https:' && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new TypeError('Webhook url must use https: (http: is allowed only for loopback hosts)')
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('Webhook url must not include credentials')
  }
  if (webhook.secret !== undefined && (typeof webhook.secret !== 'string' || !webhook.secret.length)) {
    throw new TypeError('Webhook secret must be a non-empty string')
  }
  const fetchFn = webhook.fetch ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    throw new TypeError('Webhook requires a fetch implementation')
  }
  return { url: parsed.href, secret: webhook.secret, fetch: fetchFn }
}

// Single-project development listener. Only binds IPv4 loopback. Work is
// independent of the client socket. The caller owns the host and its database.
export async function listen({
  host,
  token,
  port = 0,
  onWorkerError = () => {},
  maxConcurrentRuns = DEFAULT_MAX_CONCURRENT_RUNS,
  requeuePending = false,
  webhook,
  keepaliveMs = DEFAULT_KEEPALIVE_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS
}) {
  if (typeof token !== 'string' || !/^[!-~]{32,256}$/.test(token)) {
    throw new TypeError('Expected a 32–256 character bearer token')
  }
  if (!Number.isSafeInteger(maxConcurrentRuns) || maxConcurrentRuns < 1) {
    throw new TypeError('Expected positive integer maxConcurrentRuns')
  }
  if (!Number.isSafeInteger(keepaliveMs) || keepaliveMs < 10) {
    throw new TypeError('Expected keepaliveMs >= 10')
  }
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 5) {
    throw new TypeError('Expected pollIntervalMs >= 5')
  }
  const webhookConfig = validateWebhook(webhook)

  const expected = Buffer.from('Bearer ' + token)
  const running = new Map()
  const queued = []
  const queuedSet = new Set()
  const activeStreams = new Set()
  const pendingWebhooks = new Set()
  let closing = false

  function deliverWebhook(runId) {
    if (!webhookConfig) return
    const task = (async () => {
      try {
        const res = await host.fetch(
          new URL('/v1/runs/' + encodeURIComponent(runId) + '/result', 'http://127.0.0.1'),
          { method: 'GET' }
        )
        if (res.status !== 200) return
        const result = await res.json()
        const body = JSON.stringify({
          event: 'run.finished',
          runId,
          outcome: result?.outcome,
          result
        })
        const timestamp = String(Math.floor(Date.now() / 1000))
        const deliveryId = 'del_' + createHash('sha256').update(`run.finished\0${runId}`).digest('hex').slice(0, 32)
        const headers = {
          'content-type': 'application/json',
          'X-Turnkeep-Timestamp': timestamp,
          'X-Turnkeep-Delivery': deliveryId
        }
        if (webhookConfig.secret) {
          const digest = createHmac('sha256', webhookConfig.secret).update(body).digest('hex')
          headers['X-Turnkeep-Signature'] = 'sha256=' + digest
          const v2 = createHmac('sha256', webhookConfig.secret).update(`${timestamp}.${body}`).digest('hex')
          headers['X-Turnkeep-Signature-V2'] = 'v1=' + v2
        }
        await webhookConfig.fetch(webhookConfig.url, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(10000)
        })
      } catch {
        onWorkerError(runId)
      }
    })().finally(() => pendingWebhooks.delete(task))
    pendingWebhooks.add(task)
  }

  function pumpQueue() {
    while (!closing && running.size < maxConcurrentRuns && queued.length > 0) {
      const nextId = queued.shift()
      queuedSet.delete(nextId)
      startRun(nextId)
    }
  }

  function startRun(runId) {
    if (running.has(runId)) return
    const task = Promise.resolve()
      .then(() => host.drain(runId))
      .then(() => deliverWebhook(runId))
      .catch(() => onWorkerError(runId))
      .finally(() => {
        running.delete(runId)
        pumpQueue()
      })
    running.set(runId, task)
  }

  function enqueue(runId) {
    if (closing || running.has(runId) || queuedSet.has(runId)) return
    if (running.size < maxConcurrentRuns) {
      startRun(runId)
    } else {
      queued.push(runId)
      queuedSet.add(runId)
    }
  }

  function isAuthorized(req) {
    const actual = Buffer.from(req.headers.authorization ?? '')
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  }

  async function writeResponse(res, response) {
    const bytes = Buffer.from(await response.arrayBuffer())
    res.writeHead(response.status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(bytes)
  }

  async function handleStream(req, res, runId, target) {
    const rawAfter = target.searchParams.get('after') ?? req.headers['last-event-id'] ?? '0'
    const after = Number(rawAfter)
    if (!Number.isSafeInteger(after) || after < 0) {
      await writeResponse(res, error('BAD_CURSOR', 'Expected nonnegative integer'))
      return
    }

    const eventsUrl = cursor =>
      new URL(`/v1/runs/${encodeURIComponent(runId)}/events?after=${cursor}&limit=200`, 'http://127.0.0.1')

    const initialRes = await host.fetch(eventsUrl(after), { method: 'GET' })
    if (!initialRes.ok) {
      await writeResponse(res, initialRes)
      return
    }
    const firstPage = await initialRes.json()

    req.setTimeout?.(0)
    res.setTimeout?.(0)
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no'
    })
    res.flushHeaders?.()

    let lastSeq = after
    let closed = false
    let seenFinished = false
    let replaying = true
    let polling = false
    const buffered = []
    let unsubscribe = null
    let keepaliveTimer = null
    let pollTimer = null

    function cleanup() {
      if (closed) return
      closed = true
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer)
        keepaliveTimer = null
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (typeof unsubscribe === 'function') {
        try { unsubscribe() } catch {}
        unsubscribe = null
      }
      activeStreams.delete(cleanup)
      if (!res.writableEnded) {
        try { res.end() } catch {}
      }
    }

    activeStreams.add(cleanup)
    req.on('close', cleanup)
    res.on('close', cleanup)

    function sendEvent(evt) {
      if (closed || res.writableEnded || !evt || typeof evt !== 'object') return
      if (typeof evt.runId === 'string' && evt.runId !== runId) return
      if (typeof evt.sequence === 'number') {
        if (evt.sequence <= lastSeq) return
        lastSeq = evt.sequence
        const kind = typeof evt.kind === 'string' && evt.kind ? evt.kind : 'message'
        res.write(`id: ${evt.sequence}\nevent: ${kind}\ndata: ${JSON.stringify(evt)}\n\n`)
        if (kind === 'run.finished') {
          seenFinished = true
          cleanup()
        }
        return
      }
      const kind = typeof evt.kind === 'string' && evt.kind ? evt.kind : 'text.delta'
      res.write(`event: ${kind}\ndata: ${JSON.stringify(evt)}\n\n`)
    }

    function onLiveEvent(evt) {
      if (closed) return
      if (replaying) {
        buffered.push(evt)
      } else {
        sendEvent(evt)
      }
    }

    if (typeof host.subscribe === 'function') {
      try {
        unsubscribe = host.subscribe(runId, onLiveEvent)
      } catch {
        unsubscribe = null
      }
    }

    try {
      let page = firstPage
      while (!closed && !seenFinished) {
        const events = Array.isArray(page?.events) ? page.events : []
        for (const evt of events) {
          sendEvent(evt)
          if (closed || seenFinished) break
        }
        if (closed || seenFinished || !page?.hasMore) break
        const nextRes = await host.fetch(eventsUrl(lastSeq), { method: 'GET' })
        if (!nextRes.ok) break
        page = await nextRes.json()
      }
    } catch {
      cleanup()
      return
    }

    replaying = false
    for (const evt of buffered) {
      sendEvent(evt)
      if (closed || seenFinished) break
    }
    buffered.length = 0

    if (closed || seenFinished) return

    keepaliveTimer = setInterval(() => {
      if (!closed && !res.writableEnded) {
        try { res.write(': keepalive\n\n') } catch { cleanup() }
      }
    }, keepaliveMs)
    keepaliveTimer.unref?.()

    if (typeof host.subscribe !== 'function') {
      pollTimer = setInterval(async () => {
        if (closed || seenFinished || polling) return
        polling = true
        try {
          let hasMore = true
          while (hasMore && !closed && !seenFinished) {
            const pollRes = await host.fetch(eventsUrl(lastSeq), { method: 'GET' })
            if (!pollRes.ok) {
              cleanup()
              return
            }
            const page = await pollRes.json()
            const events = Array.isArray(page?.events) ? page.events : []
            for (const evt of events) {
              sendEvent(evt)
              if (closed || seenFinished) return
            }
            hasMore = Boolean(page?.hasMore) && events.length > 0
          }
        } catch {
          cleanup()
        } finally {
          polling = false
        }
      }, pollIntervalMs)
      pollTimer.unref?.()
    }
  }

  async function handle(req) {
    if (!isAuthorized(req)) {
      return error('UNAUTHORIZED', 'Bearer token required', 401)
    }
    if (!req.url.startsWith('/v1/')) return error('NOT_FOUND', 'Unknown endpoint', 404)
    if (!['GET', 'POST'].includes(req.method)) return error('METHOD_NOT_ALLOWED', 'Unsupported method', 405)
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) return error('TOO_LARGE', 'Request too large', 413)
      chunks.push(chunk)
    }
    const target = new URL(req.url, 'http://127.0.0.1')
    const key = req.headers['idempotency-key']
    const response = await host.fetch(target, {
      method: req.method,
      headers: key ? { 'idempotency-key': key } : {},
      body: req.method === 'POST' ? Buffer.concat(chunks) : undefined
    })
    const isStart = req.method === 'POST' && target.pathname === '/v1/runs'
    const isHandoff = req.method === 'POST' && /^\/v1\/runs\/[^/]+\/handoff$/.test(target.pathname)
    if ((isStart || isHandoff) && response.status === 202) {
      const accepted = await response.clone().json()
      if (accepted?.id && accepted.phase !== 'finished') enqueue(accepted.id)
    }
    return response
  }

  const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
    try {
      const target = new URL(req.url ?? '/', 'http://127.0.0.1')
      const streamMatch = /^\/v1\/runs\/([^/]+)\/stream$/.exec(target.pathname)
      if (streamMatch) {
        if (!isAuthorized(req)) {
          await writeResponse(res, error('UNAUTHORIZED', 'Bearer token required', 401))
          return
        }
        if (req.method !== 'GET') {
          await writeResponse(res, error('METHOD_NOT_ALLOWED', 'Unsupported method', 405))
          return
        }
        await handleStream(req, res, streamMatch[1], target)
        return
      }
      const response = await handle(req)
      await writeResponse(res, response)
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"error":{"code":"INTERNAL","message":"Request failed"}}')
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  })

  server.listen(port, '127.0.0.1')
  await once(server, 'listening')

  if (requeuePending && typeof host.listActiveRuns === 'function') {
    const active = await host.listActiveRuns()
    for (const item of active ?? []) {
      const runId = typeof item === 'string' ? item : item?.id
      if (typeof runId === 'string' && runId.length > 0 && item?.phase !== 'finished') {
        enqueue(runId)
      }
    }
  }

  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    async close() {
      closing = true
      queued.length = 0
      queuedSet.clear()
      for (const stopStream of [...activeStreams]) stopStream()
      await new Promise(resolve => server.close(resolve))
      await Promise.allSettled([...running.values(), ...pendingWebhooks])
    }
  }
}
