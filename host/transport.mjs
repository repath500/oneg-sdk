import { randomUUID } from 'node:crypto'

export const id = prefix => prefix + '_' + randomUUID()
export const reply = (value, status = 200) => Response.json(value, { status })
export const error = (code, message, status = 400) => reply({ error: { code, message } }, status)
export const summary = ({ id, sessionId, phase }) => ({ id, sessionId, phase })

export function emit(run, kind, data = {}) {
  run.events.push({
    version: 1, id: id('evt'), runId: run.id, attemptId: run.attemptId,
    sequence: run.events.length + 1, recordedAt: new Date().toISOString(), kind, data
  })
}

const DEFAULT_EVENTS_LIMIT = 50
const MAX_EVENTS_LIMIT = 200

export function transport({
  plan,
  start,
  read,
  page,
  listRuns,
  getPlan,
  getByKey,
  cancel,
  handoff,
  interrupt
}) {
  return async function localFetch(input, init) {
    const req = new Request(input, init)
    const url = new URL(req.url)
    const path = url.pathname

    if (req.method === 'POST' && (path === '/v1/plans' || path === '/v1/runs')) {
      let body
      try { body = await req.json() } catch { return error('INVALID_JSON', 'Expected JSON body') }
      return path === '/v1/plans' ? plan(body) : start(body, req.headers.get('idempotency-key'))
    }

    if (req.method === 'GET' && path === '/v1/runs') {
      if (typeof listRuns !== 'function') return error('NOT_FOUND', 'Unknown local endpoint', 404)
      const query = Object.fromEntries(url.searchParams.entries())
      try {
        const result = await listRuns(query)
        return result instanceof Response ? result : reply(result)
      } catch (err) {
        return error('INVALID_QUERY', err instanceof Error ? err.message : 'Invalid query', 400)
      }
    }

    const planMatch = /^\/v1\/plans\/([^/]+)$/.exec(path)
    if (req.method === 'GET' && planMatch) return getPlan(planMatch[1])

    const keyMatch = /^\/v1\/runs\/by-key\/([^/]+)$/.exec(path)
    if (req.method === 'GET' && keyMatch) {
      let key
      try { key = decodeURIComponent(keyMatch[1]) } catch { return error('INVALID_KEY', 'Malformed launch key') }
      const run = getByKey(key)
      return run ? reply(summary(run)) : error('NOT_FOUND', 'Unknown launch key', 404)
    }

    const match = /^\/v1\/runs\/([^/]+)(?:\/(events|result|cancel|handoff|interrupt))?$/.exec(path)
    if (!match) return error('NOT_FOUND', 'Unknown local endpoint', 404)
    const [, runId, action] = match
    const run = read(runId)
    if (!run) return error('NOT_FOUND', 'Unknown run', 404)

    if (action === 'cancel') {
      if (req.method !== 'POST') return error('METHOD_NOT_ALLOWED', 'Unsupported method', 405)
      return reply(cancel(runId))
    }

    if (action === 'handoff') {
      if (typeof handoff !== 'function') return error('NOT_FOUND', 'Unknown local endpoint', 404)
      if (req.method !== 'POST') return error('METHOD_NOT_ALLOWED', 'Unsupported method', 405)
      let body
      try { body = await req.json() } catch { return error('INVALID_JSON', 'Expected JSON body') }
      if (!body || typeof body !== 'object' || Array.isArray(body) || !('spec' in body)) {
        return error('INVALID_HANDOFF', 'Expected JSON body with spec')
      }
      const idempotencyKey = req.headers.get('idempotency-key')
      try {
        const result = await handoff(runId, body.spec, { idempotencyKey })
        return result instanceof Response ? result : reply(result, 202)
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Handoff failed'
        if (/already bound/i.test(msg)) return error('KEY_CONFLICT', msg, 409)
        if (/finished run|already succeeded/i.test(msg)) return error('INVALID_STATE', msg, 409)
        return error('INVALID_HANDOFF', msg, 400)
      }
    }

    if (action === 'interrupt') {
      if (typeof interrupt !== 'function') return error('NOT_FOUND', 'Unknown local endpoint', 404)
      if (req.method !== 'POST') return error('METHOD_NOT_ALLOWED', 'Unsupported method', 405)
      let body
      try { body = await req.json() } catch { return error('INVALID_JSON', 'Expected JSON body') }
      if (typeof body?.operationId !== 'string' || !body.operationId.length) {
        return error('INVALID_INTERRUPT', 'Expected operationId')
      }
      try {
        const result = await interrupt(runId, body.operationId)
        return result instanceof Response ? result : reply(result, 200)
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Interrupt failed'
        if (/still running|mismatch/i.test(msg)) return error('CONFLICT', msg, 409)
        return error('INTERRUPT_FAILED', msg, 400)
      }
    }

    if (req.method !== 'GET') return error('METHOD_NOT_ALLOWED', 'Unsupported method', 405)
    if (!action) return reply(summary(run))
    if (action === 'result') return run.result ? reply(run.result) : reply(summary(run), 202)
    if (action === 'events') {
      const after = Number(url.searchParams.get('after') ?? 0)
      if (!Number.isSafeInteger(after) || after < 0) return error('BAD_CURSOR', 'Expected nonnegative integer')
      const rawLimit = url.searchParams.get('limit')
      const limit = rawLimit === null ? DEFAULT_EVENTS_LIMIT : Number(rawLimit)
      if (!Number.isSafeInteger(limit) || limit < 1) return error('BAD_LIMIT', 'Expected positive integer')
      const size = Math.min(limit, MAX_EVENTS_LIMIT)
      if (page) return reply(page(runId, after, size))
      const events = run.events.slice(after, after + size)
      return reply({ events, hasMore: after + events.length < run.events.length })
    }
    return error('NOT_FOUND', 'Unknown local endpoint', 404)
  }
}
