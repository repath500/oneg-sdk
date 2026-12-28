import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createE2BSandboxDriver } from '../sandboxes/e2b.mjs'
import { createClient } from '../client/index.mjs'
import { createCloudHost } from '../host/cloud.mjs'
import { estimate, priceCard, record, reserve } from '../host/meter.mjs'
import { emit, reply, summary, transport } from '../host/transport.mjs'
import { listen } from '../host/server.mjs'
import { simulation } from '../examples/simulation.mjs'

test('OpenRouter and E2B adapters run together without any network or shell', async t => {
  const allocations = []
  const commands = []
  const closed = []
  const route = simulation('openrouter')
  route.sandbox = createE2BSandboxDriver({
    credentials: { apiKey: 'sandbox-only-secret' },
    Sandbox: {
      async create(options) {
        allocations.push(options)
        const sandboxId = 'mock-' + allocations.length
        const files = new Map()
        return {
          sandboxId,
          async kill() { closed.push(sandboxId) },
          files: {
            async makeDir(path) { files.set(path, { type: 'dir' }) },
            async getInfo(path) {
              if (!files.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
              return files.get(path)
            },
            async writeFiles(batch) {
              for (const { path, data } of batch) files.set(path, { type: 'file', text: data })
            },
            async read(path) { return files.get(path).text }
          },
          commands: {
            async run(last, options) {
              commands.push({ argv: [...options.shell, last], envs: options.envs })
              const text = files.get(options.cwd + '/units.json').text
              return { exitCode: JSON.parse(text).hour === 3600 ? 0 : 1, stdout: '', stderr: '' }
            }
          }
        }
      }
    }
  })
  const host = createCloudHost({ routes: [route] })
  t.after(() => host.close())
  const client = createClient({ baseUrl: 'https://test.invalid/v1', fetch: host.fetch })
  const run = await client.run(host.specs[0], { idempotencyKey: 'driver-e2e' })
  await host.drain(run.id)
  const result = await run.result()
  assert.equal(result.outcome, 'succeeded', JSON.stringify(result))
  assert.equal(allocations.length, 2)
  assert.deepEqual(closed, ['mock-1', 'mock-2'])
  for (const options of allocations) {
    assert.equal(options.allowInternetAccess, false)
    assert.equal(options.network.allowPublicTraffic, false)
    assert.deepEqual(options.envs, {})
    assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 120000)
  }
  assert.equal(commands.length, 2)
  for (const command of commands) {
    assert.deepEqual(command, { argv: [route.recipe.cmd, ...route.recipe.args], envs: {} })
  }
  const events = await Array.fromAsync(run.events())
  assert.doesNotMatch(JSON.stringify([events, result, host.specs]), /sandbox-only-secret|simulation-only/)
})

test('setup and cleanup failure retains the allocated ID even on a misleading not-found error', async t => {
  const route = simulation()
  route.sandbox = createE2BSandboxDriver({
    credentials: { apiKey: 'sandbox-only-secret' }, limits: { closeRetries: 0 },
    Sandbox: { async create() {
      return {
        sandboxId: 'orphan-id',
        async kill() { throw new Error('Credential not found') }
      }
    } }
  })
  const host = createCloudHost({ routes: [route] })
  t.after(() => host.close())
  const client = createClient({ baseUrl: 'https://test.invalid/v1', fetch: host.fetch })
  const run = await client.run(host.specs[0], { idempotencyKey: 'setup-failure' })
  await host.drain(run.id)
  const result = await run.result()
  assert.equal(result.outcome, 'interrupted')
  assert.equal(result.unresolved.sandboxId, 'orphan-id')
  assert.equal(result.reason, 'cleanup_uncertain')
})

test('direct Chat Completions and Vercel Sandbox adapters run the same repair through the package exports', async t => {
  const { createSandboxDriver, createCloudHost, createClient } = await import('../index.mjs')
  const { createMockVercelSdk } = await import('../sandboxes/vercel.mock.mjs')
  const { MockVercelSandbox, createdCalls, instances } = createMockVercelSdk({
    onRunCommand({ cwd }, files) {
      const content = files.get(cwd + '/units.json').content.toString()
      const exitCode = JSON.parse(content).hour === 3600 ? 0 : 1
      return { exitCode, stdout: async () => '', stderr: async () => '' }
    }
  })
  const route = simulation()
  route.sandbox = createSandboxDriver({
    id: 'vercel', Sandbox: MockVercelSandbox,
    credentials: { token: 'test-token', teamId: 'team_mock', projectId: 'prj_mock' }
  })
  const host = createCloudHost({ routes: [route] })
  t.after(() => host.close())
  const client = createClient({ baseUrl: 'https://test.invalid/v1', fetch: host.fetch })
  const run = await client.run(host.specs[0], { idempotencyKey: 'vercel-e2e' })
  await host.drain(run.id)
  const result = await run.result()
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.route, 'N2')
  assert.equal(instances.length, 2)
  for (const [i, vm] of instances.entries()) {
    assert.equal(createdCalls[i].networkPolicy, 'deny-all')
    assert.equal(createdCalls[i].persistent, false)
    assert.equal(vm._deleteCalls, 1)
    assert.deepEqual(vm._commandsRun[0].args, route.recipe.args)
  }
})

test('meter supports cachedInputMicrosPerMillion, cached token accounting, and dynamic reserve()', () => {
  // Default cachedInputMicrosPerMillion equals inputMicrosPerMillion
  const defaultCard = priceCard({
    inputMicrosPerMillion: 2_000_000,
    outputMicrosPerMillion: 10_000_000,
    maxInputTokens: 1000,
    inferenceMicrosUSD: 5000,
  }, 100)
  assert.equal(defaultCard.cachedInputMicrosPerMillion, 2_000_000)
  assert.equal(defaultCard.reservation, 3000)
  assert.equal(estimate(defaultCard, 1000, 100, 800), 3000)

  // Discounted cachedInputMicrosPerMillion (10% of uncached rate)
  const discounted = priceCard({
    inputMicrosPerMillion: 2_000_000,
    outputMicrosPerMillion: 10_000_000,
    cachedInputMicrosPerMillion: 200_000,
    maxInputTokens: 1000,
    inferenceMicrosUSD: 5000,
  }, 100)
  assert.equal(discounted.cachedInputMicrosPerMillion, 200_000)
  // 200 uncached @ 2/1k = 400 micros; 800 cached @ 0.2/1k = 160 micros; 100 output @ 10/1k = 1000 micros => 1560
  assert.equal(estimate(discounted, 1000, 100, 800), 1560)

  // Invalid cachedInputMicrosPerMillion rejected
  assert.throws(() => priceCard({
    inputMicrosPerMillion: 1_000_000,
    outputMicrosPerMillion: 1_000_000,
    cachedInputMicrosPerMillion: -1,
    maxInputTokens: 1000,
    inferenceMicrosUSD: 5000,
  }, 100), TypeError)

  // Dynamic reserve(run, route, estimatedInputTokens) vs 2-arg ceiling
  const route = { pricing: discounted, spec: { model: { maxOutputTokens: 100 } } }
  const run = { usage: { inputTokens: 0, outputTokens: 0, inferenceMicrosUSD: 3500, reservedMicrosUSD: 0 } }
  // Ceiling reservation is 3000 -> 3500 + 3000 > 5000 -> refused
  assert.equal(reserve(run, route), false)
  // Dynamic estimate for 200 input tokens: 200*2 + 100*10 = 1400 -> 3500 + 1400 = 4900 <= 5000 -> fits!
  assert.equal(reserve(run, route, 200), true)
  assert.equal(run.usage.reservedMicrosUSD, 1400)

  // Out-of-bounds estimatedInputTokens falls back to full ceiling
  assert.equal(reserve(run, route, 1500), false)

  // record() tracks cachedInputTokens and bills uncached + cached rates accurately
  run.usage.inferenceMicrosUSD = 0
  const ok = record(run, { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 800 }, route)
  assert.equal(ok, true)
  assert.equal(run.usage.inputTokens, 1000)
  assert.equal(run.usage.outputTokens, 100)
  assert.equal(run.usage.cachedInputTokens, 800)
  assert.equal(run.usage.inferenceMicrosUSD, 1560)
  assert.equal(run.usage.reservedMicrosUSD, 0)

  // When cachedInputTokens is omitted, run.usage does not gain cachedInputTokens key
  const plainRun = { usage: { inputTokens: 0, outputTokens: 0, inferenceMicrosUSD: null } }
  record(plainRun, { inputTokens: 10, outputTokens: 5 }, { pricing: null })
  assert.equal('cachedInputTokens' in plainRun.usage, false)
})

test('transport raises event pagination to 50 default / 200 cap and supports listRuns, handoff, and interrupt', async () => {
  const runs = new Map()
  const run = { id: 'run_1', sessionId: 'ses_1', attemptId: 'att_1', phase: 'running', events: [] }
  for (let i = 0; i < 230; i++) emit(run, 'step.tick', { i })
  runs.set(run.id, run)

  const seenCalls = []
  const fetchFn = transport({
    plan: () => reply({ ready: true }),
    start: () => reply(summary(run), 202),
    read: id => runs.get(id),
    getPlan: () => reply({ ready: true }),
    getByKey: () => null,
    cancel: id => summary(runs.get(id)),
    listRuns(query) {
      seenCalls.push({ op: 'listRuns', query })
      return { runs: [...runs.values()].map(summary), query }
    },
    handoff(runId, spec, opts) {
      seenCalls.push({ op: 'handoff', runId, spec, opts })
      if (opts.idempotencyKey === 'dup') throw new Error('Launch key already bound')
      return { id: 'run_2', sessionId: 'ses_2', phase: 'accepted', continuedFrom: runId }
    },
    interrupt(runId, operationId) {
      seenCalls.push({ op: 'interrupt', runId, operationId })
      if (operationId === 'wrong') throw new Error('Operation mismatch')
      return { id: runId, sessionId: 'ses_1', phase: 'finished' }
    },
  })

  // Event page defaults to 50 and caps at 200
  const pageDefault = await (await fetchFn('http://127.0.0.1/v1/runs/run_1/events')).json()
  assert.equal(pageDefault.events.length, 50)
  assert.equal(pageDefault.hasMore, true)

  const pageCapped = await (await fetchFn('http://127.0.0.1/v1/runs/run_1/events?after=0&limit=500')).json()
  assert.equal(pageCapped.events.length, 200)
  assert.equal(pageCapped.hasMore, true)

  const pageTail = await (await fetchFn('http://127.0.0.1/v1/runs/run_1/events?after=200&limit=50')).json()
  assert.equal(pageTail.events.length, 30)
  assert.equal(pageTail.hasMore, false)

  // GET /v1/runs
  const listRes = await fetchFn('http://127.0.0.1/v1/runs?phase=running&limit=10')
  assert.equal(listRes.status, 200)
  const listJson = await listRes.json()
  assert.equal(listJson.runs.length, 1)
  assert.deepEqual(listJson.query, { phase: 'running', limit: '10' })

  // POST /v1/runs/:id/handoff
  const handoffRes = await fetchFn('http://127.0.0.1/v1/runs/run_1/handoff', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'handoff-key-1' },
    body: JSON.stringify({ spec: { model: { id: 'm2' } } }),
  })
  assert.equal(handoffRes.status, 202)
  assert.equal((await handoffRes.json()).id, 'run_2')
  assert.deepEqual(seenCalls.at(-1), {
    op: 'handoff',
    runId: 'run_1',
    spec: { model: { id: 'm2' } },
    opts: { idempotencyKey: 'handoff-key-1' },
  })

  // Conflict error mapping on handoff
  const dupRes = await fetchFn('http://127.0.0.1/v1/runs/run_1/handoff', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'dup' },
    body: JSON.stringify({ spec: {} }),
  })
  assert.equal(dupRes.status, 409)

  // POST /v1/runs/:id/interrupt
  const intRes = await fetchFn('http://127.0.0.1/v1/runs/run_1/interrupt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operationId: 'op_123' }),
  })
  assert.equal(intRes.status, 200)
  assert.equal((await intRes.json()).phase, 'finished')

  const badInt = await fetchFn('http://127.0.0.1/v1/runs/run_1/interrupt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operationId: 'wrong' }),
  })
  assert.equal(badInt.status, 409)
})

test('server supports SSE streaming (subscribe + Last-Event-ID + deltas + keepalive + polling fallback), concurrency gating, requeuePending, webhooks, and 1 MiB body limit', async t => {
  const token = 'server-upgrade-test-token-1234567890'
  const runs = new Map()
  const subscribers = new Map()
  let activeDrain = 0
  let peakDrain = 0
  const drainedOrder = []
  const webhooks = []

  function publish(runId, evt) {
    const subs = subscribers.get(runId)
    if (subs) for (const cb of [...subs]) cb(evt)
  }

  function makeRun(runId) {
    const r = { id: runId, sessionId: 'ses_' + runId, attemptId: 'att_' + runId, phase: 'accepted', events: [], result: null }
    emit(r, 'run.accepted', { row: 'N1' })
    runs.set(runId, r)
    return r
  }

  // Pre-seed an interrupted-between-steps run for requeuePending
  makeRun('run_resumed')

  const fakeHost = {
    fetch: transport({
      plan: body => reply({ ready: true, size: JSON.stringify(body).length }),
      start: (_body, key) => {
        const r = makeRun('run_' + key)
        return reply(summary(r), 202)
      },
      read: id => runs.get(id),
      getPlan: () => reply({ ready: true }),
      getByKey: () => null,
      cancel: id => summary(runs.get(id)),
    }),
    subscribe(runId, cb) {
      if (!subscribers.has(runId)) subscribers.set(runId, new Set())
      subscribers.get(runId).add(cb)
      return () => subscribers.get(runId)?.delete(cb)
    },
    listActiveRuns() {
      return [{ id: 'run_resumed', phase: 'accepted' }]
    },
    async drain(runId) {
      activeDrain++
      peakDrain = Math.max(peakDrain, activeDrain)
      try {
        await new Promise(resolve => setTimeout(resolve, 35))
        const r = runs.get(runId)
        if (!r || r.phase === 'finished') return
        publish(runId, { kind: 'text.delta', runId, text: 'live-chunk' })
        emit(r, 'attempt.started', { row: 'N1' })
        publish(runId, r.events.at(-1))
        await new Promise(resolve => setTimeout(resolve, 25))
        r.phase = 'finished'
        r.result = { runId, outcome: 'succeeded', reason: 'verified' }
        emit(r, 'run.finished', { outcome: 'succeeded' })
        publish(runId, r.events.at(-1))
        drainedOrder.push(runId)
      } finally {
        activeDrain--
      }
    },
  }

  const webhookSecret = 'whsec_test_secret_123'
  const server = await listen({
    host: fakeHost,
    token,
    maxConcurrentRuns: 2,
    requeuePending: true,
    keepaliveMs: 25,
    webhook: {
      url: 'https://hooks.example.invalid/turnkeep',
      secret: webhookSecret,
      async fetch(url, init) {
        webhooks.push({ url, headers: init.headers, body: init.body })
        return new Response('ok', { status: 200 })
      },
    },
  })
  t.after(() => server.close())

  const authHeaders = { authorization: `Bearer ${token}` }

  // 1. SSE stream on a live run receives replayed event, provisional text.delta, keepalive, durable events, and closes on run.finished
  const startRes = await fetch(`${server.baseUrl}/runs`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json', 'idempotency-key': 'sse1' },
    body: JSON.stringify({ planId: 'p1', digest: 'd1' }),
  })
  assert.equal(startRes.status, 202)
  const sseRes = await fetch(`${server.baseUrl}/runs/run_sse1/stream`, { headers: authHeaders })
  assert.equal(sseRes.status, 200)
  assert.match(sseRes.headers.get('content-type'), /text\/event-stream/)
  const sseBody = await sseRes.text()
  assert.match(sseBody, /id: 1\nevent: run\.accepted\n/)
  assert.match(sseBody, /event: text\.delta\ndata: .*"live-chunk"/)
  assert.match(sseBody, /: keepalive\n\n/)
  assert.match(sseBody, /id: 3\nevent: run\.finished\n/)

  // 2. Last-Event-ID header skips already-seen events
  const replayRes = await fetch(`${server.baseUrl}/runs/run_sse1/stream`, {
    headers: { ...authHeaders, 'Last-Event-ID': '2' },
  })
  const replayBody = await replayRes.text()
  assert.equal(replayBody.includes('id: 1\n'), false)
  assert.equal(replayBody.includes('id: 2\n'), false)
  assert.match(replayBody, /id: 3\nevent: run\.finished\n/)

  // 3. Concurrency queue gating: launch 4 more runs with maxConcurrentRuns = 2
  await Promise.all([1, 2, 3, 4].map(i =>
    fetch(`${server.baseUrl}/runs`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json', 'idempotency-key': `q${i}` },
      body: JSON.stringify({ planId: 'p', digest: 'd' }),
    })
  ))
  // Wait for all 6 runs (resumed + sse1 + q1..q4) to finish
  const deadline = Date.now() + 3000
  while (drainedOrder.length < 6 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.equal(drainedOrder.length, 6)
  assert.ok(drainedOrder.includes('run_resumed'), 'requeuePending should resume active run')
  assert.ok(peakDrain <= 2, `peak concurrency ${peakDrain} exceeded maxConcurrentRuns=2`)

  // Wait for webhook deliveries and verify HMAC-SHA256 X-Turnkeep-Signature
  while (webhooks.length < 6 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.equal(webhooks.length, 6)
  for (const wh of webhooks) {
    const expectedSig = 'sha256=' + createHmac('sha256', webhookSecret).update(wh.body).digest('hex')
    assert.equal(wh.headers['X-Turnkeep-Signature'], expectedSig)
    const payload = JSON.parse(wh.body)
    assert.equal(payload.event, 'run.finished')
    assert.equal(payload.outcome, 'succeeded')
  }

  // 4. Request body cap raised to 1 MiB (accepts 100 KiB, rejects >1 MiB)
  const bigOk = await fetch(`${server.baseUrl}/plans`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ data: 'x'.repeat(100_000) }),
  })
  assert.equal(bigOk.status, 200)

  const tooBig = await fetch(`${server.baseUrl}/plans`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: 'x'.repeat(1_050_000),
  })
  assert.equal(tooBig.status, 413)

  // 5. SSE polling fallback when host.subscribe is absent
  const pollRuns = new Map()
  const pollHost = {
    fetch: transport({
      plan: () => reply({ ready: true }),
      start: () => {
        const r = { id: 'run_poll', sessionId: 's', attemptId: 'a', phase: 'accepted', events: [], result: null }
        emit(r, 'run.accepted', {})
        pollRuns.set(r.id, r)
        return reply(summary(r), 202)
      },
      read: id => pollRuns.get(id),
      getPlan: () => reply({ ready: true }),
      getByKey: () => null,
      cancel: id => summary(pollRuns.get(id)),
    }),
    async drain(runId) {
      await new Promise(resolve => setTimeout(resolve, 25))
      const r = pollRuns.get(runId)
      r.phase = 'finished'
      r.result = { runId, outcome: 'succeeded' }
      emit(r, 'run.finished', { outcome: 'succeeded' })
    },
  }
  const pollServer = await listen({ host: pollHost, token, pollIntervalMs: 10 })
  t.after(() => pollServer.close())

  await fetch(`${pollServer.baseUrl}/runs`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json', 'idempotency-key': 'p1' },
    body: JSON.stringify({ planId: 'p', digest: 'd' }),
  })
  const pollStream = await fetch(`${pollServer.baseUrl}/runs/run_poll/stream`, { headers: authHeaders })
  assert.equal(pollStream.status, 200)
  const pollText = await pollStream.text()
  assert.match(pollText, /id: 1\nevent: run\.accepted\n/)
  assert.match(pollText, /id: 2\nevent: run\.finished\n/)
})
