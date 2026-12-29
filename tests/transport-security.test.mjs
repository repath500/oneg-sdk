import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { listen } from '../host/server.mjs'
import { createTelemetry } from '../host/otel.mjs'

const TOKEN = 'a'.repeat(32)

function minimalHost(results) {
  const runs = new Map()
  return {
    async drain(runId) {
      const r = runs.get(runId)
      if (r) r.phase = 'finished'
    },
    async fetch(url, init = {}) {
      const u = url instanceof URL ? url : new URL(String(url), 'http://127.0.0.1')
      if (init.method === 'POST' && u.pathname === '/v1/runs') {
        const id = init.headers?.['idempotency-key'] ?? 'run_1'
        runs.set(id, { id, sessionId: 'ses_' + id, phase: 'accepted' })
        return Response.json(runs.get(id), { status: 202 })
      }
      const m = /^\/v1\/runs\/([^/]+)\/result$/.exec(u.pathname)
      if (init.method === 'GET' && m) {
        const id = decodeURIComponent(m[1])
        return Response.json(results[id] ?? { runId: id, outcome: 'succeeded' }, { status: 200 })
      }
      return Response.json({ error: { code: 'NOT_FOUND', message: 'nope' } }, { status: 404 })
    }
  }
}

test('server webhooks require https except loopback, refuse redirects, and send timestamp, delivery ID, legacy and v2 signatures', async t => {
  const host = minimalHost({})

  await assert.rejects(
    () => listen({ host, token: TOKEN, webhook: { url: 'http://hooks.example.com/cb', secret: 's' } }),
    { name: 'TypeError', message: /https:/ }
  )
  await assert.rejects(
    () => listen({ host, token: TOKEN, webhook: { url: 'https://user:pass@hooks.example.com/cb', secret: 's' } }),
    { name: 'TypeError', message: /credentials/ }
  )

  for (const loopback of ['http://127.0.0.1:9999/cb', 'http://localhost:9999/cb', 'http://[::1]:9999/cb']) {
    const srv = await listen({ host, token: TOKEN, webhook: { url: loopback, fetch: async () => new Response('ok') } })
    await srv.close()
  }

  const deliveries = []
  const secret = 'whsec_test_replay_guard'
  const server = await listen({
    host,
    token: TOKEN,
    webhook: {
      url: 'https://hooks.example.com/turnkeep',
      secret,
      async fetch(url, init) {
        deliveries.push({ url, init })
        return new Response('ok', { status: 200 })
      }
    }
  })
  t.after(() => server.close())

  const before = Math.floor(Date.now() / 1000)
  for (const key of ['run_a', 'run_b']) {
    const res = await fetch(`${server.baseUrl}/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ planId: 'p', digest: 'd' })
    })
    assert.equal(res.status, 202)
  }

  const deadline = Date.now() + 2000
  while (deliveries.length < 2 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const after = Math.floor(Date.now() / 1000)
  assert.equal(deliveries.length, 2)

  const seenIds = new Set()
  for (const { init } of deliveries) {
    assert.equal(init.redirect, 'error')
    const ts = init.headers['X-Turnkeep-Timestamp']
    assert.match(ts, /^\d+$/)
    assert.ok(Number(ts) >= before && Number(ts) <= after + 1)

    const deliveryId = init.headers['X-Turnkeep-Delivery']
    assert.match(deliveryId, /^del_[0-9a-f]{32}$/)
    seenIds.add(deliveryId)

    const legacyExpected = 'sha256=' + createHmac('sha256', secret).update(init.body).digest('hex')
    assert.equal(init.headers['X-Turnkeep-Signature'], legacyExpected)

    const v2Expected = 'v1=' + createHmac('sha256', secret).update(`${ts}.${init.body}`).digest('hex')
    assert.equal(init.headers['X-Turnkeep-Signature-V2'], v2Expected)
  }
  assert.equal(seenIds.size, 2)

  // Stable delivery ID across redeliveries of the same runId (and no signatures when secret omitted)
  const unsigned = []
  const server2 = await listen({
    host: minimalHost({}),
    token: TOKEN,
    webhook: {
      url: 'http://127.0.0.1:9999/unsigned',
      async fetch(url, init) {
        unsigned.push({ url, init })
        return new Response('ok', { status: 200 })
      }
    }
  })
  t.after(() => server2.close())
  await fetch(`${server2.baseUrl}/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'idempotency-key': 'run_a' },
    body: JSON.stringify({ planId: 'p', digest: 'd' })
  })
  const deadline2 = Date.now() + 2000
  while (unsigned.length < 1 && Date.now() < deadline2) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(unsigned.length, 1)
  assert.equal(unsigned[0].init.redirect, 'error')
  assert.equal(unsigned[0].init.headers['X-Turnkeep-Delivery'], deliveries.find(d => JSON.parse(d.init.body).runId === 'run_a').init.headers['X-Turnkeep-Delivery'])
  assert.equal(unsigned[0].init.headers['X-Turnkeep-Signature'], undefined)
  assert.equal(unsigned[0].init.headers['X-Turnkeep-Signature-V2'], undefined)
})

test('telemetry OTLP export requires https except loopback when headers are configured and refuses redirects', async () => {
  assert.throws(
    () => createTelemetry({ otlpEndpoint: 'http://otel.example.com/v1/traces', headers: { authorization: 'Bearer tok' } }),
    { name: 'TypeError', message: /https:/ }
  )
  assert.throws(
    () => createTelemetry({ otlpEndpoint: 'http://otel.example.com', headers: { 'x-api-key': 'secret' } }),
    { name: 'TypeError', message: /https:/ }
  )

  // Unauthenticated http without headers remains allowed; loopback http with headers is allowed.
  assert.ok(createTelemetry({ otlpEndpoint: 'http://otel.example.com' }))
  for (const endpoint of ['http://127.0.0.1:4318', 'http://localhost:4318', 'http://[::1]:4318']) {
    assert.ok(createTelemetry({ otlpEndpoint: endpoint, headers: { 'x-api-key': 'secret' } }))
  }

  const sent = []
  const telemetry = createTelemetry({
    otlpEndpoint: 'https://otel.example.com',
    headers: { 'x-api-key': 'secret' },
    fetch: async (url, init) => {
      sent.push({ url, init })
      return new Response(null, { status: 200 })
    }
  })
  telemetry.record({
    run: { id: 'run_otel_1', engine: { provider: 'openai-direct', model: 'm' }, result: { outcome: 'succeeded' } },
    events: [{ kind: 'run.accepted', recordedAt: '2026-12-29T00:00:00.000Z', data: {} }]
  })
  await telemetry.flush()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].init.redirect, 'error')
})
