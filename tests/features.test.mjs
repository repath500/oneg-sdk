import test from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '../client/index.mjs'
import { createCloudHost } from '../host/cloud.mjs'
import { createProvider } from '../providers/index.mjs'
import { unitsRoute } from '../examples/units.mjs'
import { simulation } from '../examples/simulation.mjs'

const usage = { prompt_tokens: 100, completion_tokens: 20 }
const fixed = '{"minute":60,"hour":3600}\n'
const done = { kind: 'done', callId: '', name: '', args: 'Finished' }
const call = (callId, name, args) => ({ kind: 'call', callId, name, args: JSON.stringify(args) })
const answer = (fact, inputTokens = 100, outputTokens = 20) => ({ model: 'm', fact, usage: { inputTokens, outputTokens } })
const sandbox = () => simulation().sandbox
const input = { model: 'm', task: 'fix', facts: [], stream: true }

function open(t, routes, options) {
  const host = createCloudHost({ routes, ...options })
  t.after(() => host.close())
  return host
}
async function launch(host, index = 0) {
  return createClient({ baseUrl: 'https://test.invalid/v1', fetch: host.fetch })
    .run(host.specs[index], { idempotencyKey: 'key-' + index })
}
async function complete(host, index) {
  const run = await launch(host, index)
  await host.drain(run.id)
  return { run, result: await run.result(), events: await Array.fromAsync(run.events()) }
}

const frame = value => 'data: ' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\n\n'
const delta = (delta, finish_reason = null) => frame({ model: 'm', choices: [{ index: 0, delta, finish_reason }] })
const tail = frame({ model: 'm', choices: [], usage }) + frame('[DONE]')
// Deliver a wire body in fixed-size pieces, which splits characters and frames.
const wire = (text, size) => new Response(new ReadableStream({
  start(controller) {
    const bytes = new TextEncoder().encode(text)
    for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size))
    controller.close()
  }
}), { status: 200, headers: { 'content-type': 'text/event-stream' } })
const streaming = (text, size = 7) => createProvider({
  id: 'vercel-gateway', apiKey: 'test', fetch: async () => wire(text, size)
})

test('streamed text and tool arguments survive arbitrary byte boundaries', async () => {
  const body = delta({ role: 'assistant', content: 'Zürich ' }) + delta({ content: '→ 🩸' }) + delta({}, 'stop') + tail
  for (const size of [1, 2, 3, 1000]) {
    const seen = []
    const response = await streaming(body, size).complete({ ...input, onDelta: text => seen.push(text) })
    assert.deepEqual(seen, ['Zürich ', '→ 🩸'])
    assert.equal(response.fact.kind, 'done')
    assert.equal(response.fact.args, 'Zürich → 🩸')
    assert.deepEqual(response.usage, { inputTokens: 100, outputTokens: 20 })
  }
  const piece = (fn, id) => delta({ tool_calls: [{ index: 0, ...(id && { id, type: 'function' }), function: fn }] })
  const tool = piece({ name: 'read', arguments: '{"pa' }, 'c1') + piece({ arguments: 'th":"units.json"}' }) +
    delta({}, 'tool_calls') + tail
  const repeated = piece({ name: 'read', arguments: '{"path":' }, 'c1') + piece({ arguments: '"units.json"}' }, 'c1') +
    delta({}, 'tool_calls') + frame({ model: 'm', choices: [{ index: 0, delta: { content: '' }, finish_reason: null }], usage }) +
    frame('[DONE]')
  assert.deepEqual((await streaming(repeated).complete(input)).fact, call('c1', 'read', { path: 'units.json' }))
  const { fact } = await streaming(tool, 5).complete(input)
  assert.deepEqual(fact, call('c1', 'read', { path: 'units.json' }))
})

test('truncated, usage-free, invalid and cancelled streams never yield a decision', async () => {
  const text = delta({ content: 'hello' })
  const broken = [
    text, text + delta({}, 'stop') + text + tail, text + delta({}, 'stop'), text + delta({}, 'stop') + frame('[DONE]'), text + tail,
    text + frame('{nope') + tail, delta({ tool_calls: [{ index: 1, id: 'x', function: {} }] }) + tail
  ]
  for (const body of broken) await assert.rejects(streaming(body).complete(input))
  await assert.rejects(createProvider({
    id: 'openai-direct', apiKey: 'test',
    fetch: async () => new Response(new Uint8Array([100, 97, 116, 97, 58, 255, 10, 10]))
  }).complete(input))
  const controller = new AbortController()
  const stalled = createProvider({
    id: 'openai-direct', apiKey: 'test',
    fetch: async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)) } }))
  })
  await assert.rejects(stalled.complete({
    ...input, signal: controller.signal, onDelta: () => controller.abort()
  }), { code: 'ABORTED' })
})

test('live text reaches the operator, is not journaled, and a broken viewer cannot fail the run', async t => {
  const body = delta({ content: 'provisional words' }) + delta({}, 'stop') + tail
  const route = { ...unitsRoute(streaming(body), simulation('openai-direct', 'vercel').sandbox, 'm'), stream: true }
  route.files = { ...route.files, 'units.json': fixed }
  const seen = []
  const host = open(t, [route], { onDelta(event) { seen.push(event); throw new Error('viewer closed') } })
  const { result, events, run } = await complete(host)
  assert.equal(result.outcome, 'succeeded')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].runId, run.id)
  assert.equal(seen[0].text, 'provisional words')
  assert.doesNotMatch(JSON.stringify(events), /provisional/)
})

test('Gateway requests stay on the fixed endpoint and use the N5 row', async t => {
  const requests = []
  const route = simulation('openai-direct', 'vercel')
  const { scriptedFetch } = await import('../examples/simulation.mjs')
  route.provider = createProvider({ id: 'vercel-gateway', apiKey: 'test', fetch(url, options) {
    requests.push([String(url), JSON.parse(options.body)])
    return scriptedFetch(url, options)
  } })
  const { result } = await complete(open(t, [route]))
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.route, 'N5')
  for (const [url, body] of requests) {
    assert.equal(url, 'https://ai-gateway.vercel.sh/v1/chat/completions')
    assert.equal(body.max_tokens, 2048)
    assert.equal(body.max_completion_tokens, undefined)
  }
})

const pricing = {
  inputMicrosPerMillion: 1000000, outputMicrosPerMillion: 10000000, maxInputTokens: 1000, inferenceMicrosUSD: 5000
}
const priced = (complete, extra) => ({
  ...unitsRoute({ id: 'openai-direct', complete }, sandbox(), 'm'), maxOutputTokens: 100, pricing, ...extra
})

test('a price cap refuses the call that could cross it, before it is sent', async t => {
  let calls = 0
  // Each call reserves 2,000 micros and settles at 1,500. A fourth cannot fit.
  const route = priced(async () => answer(call('c' + ++calls, 'search', { query: 'q' + calls }), 1000, 50))
  const { result } = await complete(open(t, [route]))
  assert.equal(calls, 3)
  assert.equal(result.outcome, 'budget_exhausted')
  assert.equal(result.reason, 'insufficient_budget')
  assert.equal(result.usage.inferenceMicrosUSD, 4500)
  assert.equal(result.usage.reservedMicrosUSD, 0)
  assert.equal(result.unresolved, null)
})

test('usage above the reservation stops the run, and a lost call keeps its reservation', async t => {
  const over = await complete(open(t, [priced(async () => answer(done, 1001, 1))]))
  assert.equal(over.result.reason, 'reported_usage_exceeded')
  assert.equal(over.result.usage.inferenceMicrosUSD, 1011)
  const lost = await complete(open(t, [priced(async () => { throw new Error('socket') })]))
  assert.equal(lost.result.reason, 'inference_uncertain')
  assert.equal(lost.result.usage.reservedMicrosUSD, 2000)
})

test('parallel reads return in caller order from one snapshot, and only when enabled', async t => {
  let results
  const complete1 = async ({ facts }) => {
    if (!facts.length) return answer(call('r', 'read_many', { paths: ['units.json', 'README.md', 'gone.txt'] }))
    results = JSON.parse(facts.at(-1).args)
    return answer(done)
  }
  const base = unitsRoute({ id: 'openai-direct', complete: complete1 }, sandbox(), 'm')
  base.files = { ...base.files, 'units.json': fixed }
  const on = await complete(open(t, [{ ...base, parallelReads: true }]))
  assert.equal(on.result.outcome, 'succeeded')
  assert.deepEqual(results.map(entry => entry.path), ['units.json', 'README.md', 'gone.txt'])
  assert.equal(results[0].text, fixed)
  assert.ok(results[2].error)
  const off = await complete(open(t, [base]))
  assert.equal(off.result.outcome, 'failed')
  assert.equal(off.result.reason, 'invalid_read_batch')
})

test('final-only verification defers model checks and allocates one guest', async t => {
  const { result, events } = await complete(open(t, [{ ...simulation(), finalOnly: true }]))
  // The scripted model asks for the recipe anyway, and gets a deferral.
  assert.equal(result.outcome, 'succeeded')
  assert.equal(events.filter(event => event.kind === 'sandbox.cleanup').length, 1)
})

const externalRoute = run => ({
  ...unitsRoute({ id: 'openai-direct', async complete() { throw new Error('must not be used') } }, sandbox(), 'm'),
  harness: { id: 'codex', run }
})
const externalUsage = { modelCalls: 3, inputTokens: 300, outputTokens: 60 }

test('an external harness result is journaled, billed and verified by the host', async t => {
  const route = externalRoute(async ({ files, writable, maxCalls }) => {
    assert.deepEqual(writable, ['units.json'])
    assert.equal(maxCalls, 8)
    return { files: { ...files, 'units.json': fixed }, usage: externalUsage, model: 'm' }
  })
  const { result, events } = await complete(open(t, [route]))
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.route, 'B')
  assert.equal(result.generation, 1)
  assert.equal(result.usage.modelCalls, 3)
  assert.match(result.patch, /\+\{"minute":60,"hour":3600\}/)
  assert.equal(events.filter(event => event.kind === 'journal.committed').length, 1)
})

test('the host accepts routes for each one-shot CLI', async t => {
  for (const id of ['critique-code', 'hermes', 'openclaw', 'pi']) {
    const run = async ({ files }) => ({ files: { ...files, 'units.json': fixed }, usage: externalUsage, model: 'm' })
    const { result } = await complete(open(t, [{ ...externalRoute(run), harness: { id, run } }]))
    assert.equal(result.outcome, 'succeeded', id)
  }
})

test('external failures keep a valid bill, and unknown ones stay unresolved', async t => {
  const fail = details => externalRoute(async () => { throw Object.assign(new Error('private'), details) })
  const known = await complete(open(t, [fail({ code: 'agent_error', cleanup: 'confirmed', usage: externalUsage })]))
  assert.equal(known.result.outcome, 'failed')
  assert.equal(known.result.reason, 'harness_agent_error')
  assert.equal(known.result.usage.modelCalls, 3)
  assert.equal(known.result.cleanup, 'confirmed')
  assert.equal(known.result.unresolved, null)
  const spent = await complete(open(t, [fail({ code: 'budget_exhausted', cleanup: 'confirmed', usage: externalUsage })]))
  assert.equal(spent.result.outcome, 'budget_exhausted')
  for (const details of [{}, { code: 'timeout', cleanup: 'unconfirmed', usage: externalUsage }, { code: 'timeout', cleanup: 'confirmed' }]) {
    const { result } = await complete(open(t, [fail(details)]))
    assert.equal(result.reason, 'harness_uncertain')
    assert.equal(result.unresolved.kind, 'external')
    assert.equal(result.cleanup, 'unknown')
    assert.doesNotMatch(JSON.stringify(result), /private/)
  }
  const protectedEdit = await complete(open(t, [externalRoute(async ({ files }) =>
    ({ files: { ...files, 'README.md': 'changed' }, usage: externalUsage, model: 'm' }))]))
  assert.equal(protectedEdit.result.outcome, 'interrupted')
  assert.equal(protectedEdit.result.patch, '')
})

test('handoff carries journaled edits from a failed run to another harness and sandbox', async t => {
  let calls = 0
  const first = unitsRoute({
    id: 'openrouter', upstream: 'openai',
    async complete({ facts }) {
      calls++
      if (!facts.length) return answer(call('a', 'read', { path: 'units.json' }))
      if (facts.length === 2) return answer(call('b', 'apply_patch', {
        path: 'units.json', expected: JSON.parse(facts.at(-1).args).digest, before: ':360}', after: ':3600}'
      }))
      throw new Error('provider limit')
    }
  }, sandbox(), 'm')
  let received
  const second = externalRoute(async ({ files }) => {
    received = files['units.json']
    return { files, usage: externalUsage, model: 'm' }
  })
  const other = { ...second, task: 'A different task' }
  const host = open(t, [first, second, other])
  const { run, result } = await complete(host)
  assert.equal(result.outcome, 'interrupted')
  assert.equal(result.generation, 1)
  assert.throws(() => host.handoff(run.id, host.specs[2], { idempotencyKey: 'x' }), /differs/)
  assert.throws(() => host.handoff(run.id, { ...host.specs[1], extra: 1 }, { idempotencyKey: 'x' }), /not registered/)
  const next = host.handoff(run.id, host.specs[1], { idempotencyKey: 'move' })
  assert.equal(host.handoff(run.id, host.specs[1], { idempotencyKey: 'move' }).id, next.id)
  assert.throws(() => host.handoff(run.id, host.specs[0], { idempotencyKey: 'move' }), /already bound/)
  assert.throws(() => host.handoff(next.id, host.specs[1], { idempotencyKey: 'early' }), /finished run/)
  await host.drain(next.id)
  const client = createClient({ baseUrl: 'https://test.invalid/v1', fetch: host.fetch })
  const final = await (await client.runs.get(next.id)).result()
  assert.equal(received, fixed)
  assert.equal(calls, 3)
  assert.equal(final.outcome, 'succeeded')
  assert.equal(final.continuedFrom, run.id)
  assert.match(final.patch, /-\{"minute":60,"hour":360\}/)
  assert.throws(() => host.handoff(next.id, host.specs[1], { idempotencyKey: 'again' }), /already succeeded/)
})

test('a definite provider refusal is resolved, while a server error stays uncertain', async t => {
  const reply = status => unitsRoute(createProvider({
    id: 'openai-direct', apiKey: 'test', fetch: async () => Response.json({ error: { message: 'private' } }, { status })
  }), sandbox(), 'm')
  for (const status of [401, 402, 429]) {
    const { result, events } = await complete(open(t, [{ ...reply(status), maxOutputTokens: 100, pricing }]))
    assert.equal(result.outcome, 'failed')
    assert.equal(result.reason, 'inference_rejected')
    assert.equal(result.unresolved, null)
    assert.equal(result.usage.reservedMicrosUSD, 0)
    assert.equal(events.find(event => event.kind === 'model.rejected').data.status, status)
    assert.doesNotMatch(JSON.stringify([result, events]), /private/)
  }
  const { result } = await complete(open(t, [reply(503)]))
  assert.equal(result.reason, 'inference_uncertain')
  assert.equal(result.unresolved.kind, 'model')
})

test('only HTTP 429 is resent, within its retry limit and the deadline', async t => {
  const route = (statuses, extra, headers = {}) => {
    const sent = []
    const provider = createProvider({ id: 'openai-direct', apiKey: 'test', async fetch() {
      const status = statuses[sent.length] ?? 200
      sent.push(performance.now())
      return status !== 200 ? new Response('{}', { status, headers }) : Response.json({
        model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }], usage
      })
    } })
    const base = unitsRoute(provider, sandbox(), 'm')
    return { sent, route: { ...base, files: { ...base.files, 'units.json': fixed }, rateLimitRetries: 2, ...extra } }
  }
  const check = async ({ route, sent }) => ({ ...await complete(open(t, [route])), sent })
  const [recovered, exhausted, off, mixed, late] = await Promise.all([
    check(route([429, 429], {}, { 'retry-after': '1' })), check(route([429, 429, 429])),
    check(route([429], { rateLimitRetries: 0 })), check(route([429, 503])),
    check(route([429], { wallSeconds: 2 }, { 'retry-after': '60' }))
  ])
  assert.equal(recovered.result.outcome, 'succeeded')
  assert.equal(recovered.result.usage.modelCalls, 1)
  assert.equal(recovered.events.find(event => event.kind === 'model.completed').data.rateLimited, 2)
  assert.ok(recovered.sent[1] - recovered.sent[0] >= 990)
  assert.equal(exhausted.sent.length, 3)
  assert.equal(exhausted.result.reason, 'inference_rejected')
  assert.equal(off.sent.length, 1)
  assert.equal(mixed.sent.length, 2)
  assert.equal(mixed.result.reason, 'inference_uncertain')
  assert.equal(late.sent.length, 1)
  assert.equal(late.result.reason, 'inference_rejected')
})

test('cancelling while waiting out a rate limit leaves nothing unresolved', async t => {
  let sent = 0
  const provider = createProvider({ id: 'openai-direct', apiKey: 'test', async fetch() {
    sent++
    return new Response('{}', { status: 429, headers: { 'retry-after': '20' } })
  } })
  const host = open(t, [{ ...unitsRoute(provider, sandbox(), 'm'), rateLimitRetries: 5 }])
  const run = await launch(host)
  const work = host.step(run.id)
  while (!sent) await new Promise(resolve => setTimeout(resolve, 5))
  await new Promise(resolve => setTimeout(resolve, 20))
  await run.cancel()
  await work
  const result = await run.result()
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.unresolved, null)
  assert.equal(sent, 1)
})

test('streamed reasoning and assistant text are preserved across OpenRouter tool turns, stripped on OpenAI direct, and omitted on handoff', async t => {
  const requests = []
  const orProvider = createProvider({
    id: 'openrouter', upstream: 'tencent', apiKey: 'test',
    async fetch(_url, init) {
      const body = JSON.parse(init.body)
      requests.push(body)
      if (requests.length === 1) {
        const piece = (d, finish = null) => frame({ model: 'm', choices: [{ index: 0, delta: d, finish_reason: finish }] })
        const streamBody =
          piece({ role: 'assistant', reasoning: 'Step 1 ', reasoning_details: [{ type: 'reasoning.text', text: 'Step 1 ', format: 'unknown', index: 0 }] }) +
          piece({ reasoning: 'check file.', reasoning_details: [{ type: 'reasoning.text', text: 'check file.', format: 'unknown', index: 0 }], content: 'Reading units.' }) +
          piece({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"units.json"}' } }] }) +
          piece({}, 'tool_calls') + tail
        return wire(streamBody, 17)
      }
      return wire(delta({ content: 'All good.' }) + delta({}, 'stop') + tail, 17)
    }
  })
  const base = unitsRoute(orProvider, simulation('openrouter', 'vercel').sandbox, 'm')
  base.files = { ...base.files, 'units.json': fixed }
  const { result } = await complete(open(t, [{ ...base, stream: true, parallelReads: true, preserveReasoning: true, finalOnly: true }]))
  assert.equal(result.outcome, 'succeeded')
  assert.equal(requests.length, 2)
  assert.match(requests[0].messages[0].content, /read_many/)
  assert.doesNotMatch(requests[0].messages[0].content, /run_recipe/)
  const assistantTurn = requests[1].messages[2]
  assert.equal(assistantTurn.role, 'assistant')
  assert.equal(assistantTurn.content, 'Reading units.')
  // reasoning_details is sent when preserveReasoning is enabled, without duplicating reasoning alongside it
  assert.equal(assistantTurn.reasoning, undefined)
  assert.deepEqual(assistantTurn.reasoning_details, [{ type: 'reasoning.text', text: 'Step 1 check file.', format: 'unknown', index: 0 }])

  // Models that pass exec.script or stringify JSON array arguments (even with raw newlines) are normalized cleanly.
  const execHelper = createProvider({
    id: 'openrouter', upstream: 'tencent', apiKey: 'test',
    async fetch(_url, init) {
      const body = JSON.parse(init.body)
      const args = body.messages[1].content === 'script'
        ? JSON.stringify({ cmd: 'node', args: ['--input-type=module', '-e'], script: 'const x = 1\nconsole.log(x)' })
        : JSON.stringify({ cmd: 'node', args: '["-e","const x = 1\nconsole.log(x)"]' })
      return Response.json({
        model: 'm', usage,
        choices: [{ index: 0, finish_reason: 'tool_calls', message: {
          role: 'assistant', content: null,
          tool_calls: [{ id: 'e1', type: 'function', function: { name: 'exec', arguments: args } }]
        } }]
      })
    }
  })
  const normScript = await execHelper.complete({ model: 'm', task: 'script', facts: [], execAllow: ['node'] })
  assert.deepEqual(JSON.parse(normScript.fact.args), { cmd: 'node', args: ['--input-type=module', '-e', 'const x = 1\nconsole.log(x)'] })
  const normStr = await execHelper.complete({ model: 'm', task: 'stringified', facts: [], execAllow: ['node'] })
  assert.deepEqual(JSON.parse(normStr.fact.args), { cmd: 'node', args: ['-e', 'const x = 1\nconsole.log(x)'] })

  // OpenAI direct keeps assistant content but never sends OpenRouter-only reasoning fields.
  const oaiRequests = []
  const oaiProvider = createProvider({
    id: 'openai-direct', apiKey: 'test',
    async fetch(_url, init) {
      oaiRequests.push(JSON.parse(init.body))
      return Response.json({ model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }], usage })
    }
  })
  await oaiProvider.complete({
    model: 'm', task: 'fix',
    facts: [call('c1', 'list', {}), { kind: 'result', callId: 'c1', name: 'list', args: '{"files":[]}' }],
    turnContext: { c1: { content: 'Listing.', reasoning: 'secret thought', reasoningDetails: [{ type: 'reasoning.text', text: 'secret thought' }] } }
  })
  assert.equal(oaiRequests[0].messages[2].content, 'Listing.')
  assert.equal(oaiRequests[0].messages[2].reasoning, undefined)
  assert.equal(oaiRequests[0].messages[2].reasoning_details, undefined)
})

test('opt-in sandboxed exec reuses one dev VM, discards guest mutations, blocks disallowed commands, and cleans up', async t => {
  let created = 0, closed = 0, runs = 0
  const sb = {
    id: 'vercel',
    async create({ runId }) {
      const id = 'vm-' + ++created + '-' + (runId.endsWith('-dev') ? 'dev' : 'verify')
      let guestFiles = {}
      return {
        id,
        async writeFiles(input) { guestFiles = { ...input } },
        async readFile(path) { return guestFiles[path] },
        async run({ cmd, args }) {
          runs++
          if (id.endsWith('-dev')) {
            const content = guestFiles['units.json']
            // Mutate guest file to prove mutations never persist to the host or next exec.
            guestFiles['units.json'] = 'corrupted-by-guest'
            return { exitCode: content.includes('3600') ? 0 : 1, stdout: `${cmd}:${args.join(' ')}:${content.trim()}`, stderr: '' }
          }
          return { exitCode: guestFiles['units.json'] === fixed ? 0 : 1, stdout: '', stderr: '' }
        },
        async close() { closed++ }
      }
    }
  }
  const outputs = []
  const provider = {
    id: 'openai-direct',
    async complete({ facts, execAllow }) {
      assert.deepEqual(execAllow, ['node'])
      if (facts.length) outputs.push(JSON.parse(facts.at(-1).args))
      const step = facts.length / 2
      if (step === 0) return answer(call('c0', 'exec', { cmd: 'sh', args: ['-c', 'echo nope'] }))
      if (step === 1) return answer(call('c1', 'exec', { cmd: 'node', args: ['-e', 'test1'] }))
      if (step === 2) return answer(call('c2', 'read', { path: 'units.json' }))
      if (step === 3) return answer(call('c3', 'apply_patch', {
        path: 'units.json', expected: outputs.at(-1).digest, before: ':360}', after: ':3600}'
      }))
      if (step === 4) return answer(call('c4', 'exec', { cmd: 'node', args: ['-e', 'test2'] }))
      return answer(done)
    }
  }
  const route = { ...unitsRoute(provider, sb, 'm'), finalOnly: true, exec: { allow: ['node'] } }
  const { result } = await complete(open(t, [route]))
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.cleanup, 'confirmed')
  // Disallowed 'sh' rejected without creating a VM; two 'node' exec calls reused ONE dev VM; final verify got 1 fresh VM.
  assert.equal(outputs[0].error, 'command_not_allowed')
  assert.equal(outputs[1].exitCode, 1)
  assert.match(outputs[1].stdout, /:360\}/)
  assert.equal(outputs[4].exitCode, 0)
  assert.match(outputs[4].stdout, /:3600\}/)
  assert.equal(created, 2)
  assert.equal(closed, 2)
  assert.equal(runs, 3)

  // Dev VM also closes cleanly if the run stops before verification.
  let earlyCreated = 0, earlyClosed = 0
  const earlySb = {
    id: 'vercel',
    async create() {
      earlyCreated++
      return { id: 'early-' + earlyCreated, async writeFiles() {}, async readFile() { return '' },
        async run() { return { exitCode: 0, stdout: 'ok', stderr: '' } }, async close() { earlyClosed++ } }
    }
  }
  const earlyProvider = {
    id: 'openai-direct',
    async complete({ facts }) {
      if (!facts.length) return answer(call('e1', 'exec', { cmd: 'node', args: ['-v'] }))
      throw new Error('boom')
    }
  }
  const early = await complete(open(t, [{ ...unitsRoute(earlyProvider, earlySb, 'm'), finalOnly: true, exec: { allow: ['node'] } }]))
  assert.equal(early.result.outcome, 'interrupted')
  assert.equal(earlyCreated, 1)
  assert.equal(earlyClosed, 1)
  assert.equal(early.result.cleanup, 'confirmed')
})

test('recoverableErrors records usage and lets the model recover from malformed tool turns', async t => {
  let turns = 0
  const provider = createProvider({
    id: 'openai-direct', apiKey: 'test',
    async fetch() {
      turns++
      if (turns === 1) {
        // Malformed tool args (missing required path) on HTTP 200
        return Response.json({
          model: 'm', usage: { prompt_tokens: 50, completion_tokens: 15 },
          choices: [{ index: 0, finish_reason: 'tool_calls', message: {
            role: 'assistant', content: null,
            tool_calls: [{ id: 'bad1', type: 'function', function: { name: 'read', arguments: '{}' } }]
          } }]
        })
      }
      if (turns === 2) {
        return Response.json({
          model: 'm', usage: { prompt_tokens: 90, completion_tokens: 20 },
          choices: [{ index: 0, finish_reason: 'tool_calls', message: {
            role: 'assistant', content: null,
            tool_calls: [{ id: 'ok1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'units.json', text: fixed }) } }]
          } }]
        })
      }
      return Response.json({
        model: 'm', usage: { prompt_tokens: 110, completion_tokens: 10 },
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Fixed.' } }]
      })
    }
  })
  const route = { ...unitsRoute(provider, sandbox(), 'm'), finalOnly: true, writeFile: true, recoverableErrors: true }
  const { result, events } = await complete(open(t, [route]))
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.usage.modelCalls, 3)
  assert.equal(result.usage.inputTokens, 250)
  assert.equal(result.usage.outputTokens, 45)
  assert.ok(events.some(e => e.kind === 'tool.rejected'))
})

test('multiTool runs several calls in one model turn and budget exhaustion still verifies changed files', async t => {
  let turns = 0
  const provider = createProvider({
    id: 'openai-direct', apiKey: 'test',
    async fetch() {
      turns++
      if (turns === 1) {
        return Response.json({
          model: 'm', usage,
          choices: [{ index: 0, finish_reason: 'tool_calls', message: {
            role: 'assistant', content: null,
            tool_calls: [
              { id: 'm1', type: 'function', function: { name: 'glob', arguments: JSON.stringify({ pattern: '*.json' }) } },
              { id: 'm2', type: 'function', function: { name: 'apply_patch', arguments: JSON.stringify({ path: 'units.json', before: ':360}', after: ':3600}' }) } }
            ]
          } }]
        })
      }
      throw new Error('should not call model a second time with modelCalls: 1')
    }
  })
  // Only 1 model call allowed: runs glob + apply_patch in 1 turn, then verifies changed files!
  const route = {
    ...unitsRoute(provider, sandbox(), 'm'),
    finalOnly: true, glob: true, optionalPatchDigest: true, multiTool: true, modelCalls: 1
  }
  const { result } = await complete(open(t, [route]))
  assert.equal(turns, 1)
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.verification.status, 'passed')
  assert.equal(result.usage.modelCalls, 1)
})

test('maxRepairRounds gives the model a bounded repair turn after failed verification', async t => {
  let turns = 0
  const provider = {
    id: 'openai-direct',
    async complete({ facts }) {
      turns++
      if (turns === 1) return answer(call('w1', 'write_file', { path: 'units.json', text: '{"minute":60,"hour":999}\n' }))
      if (turns === 2) return answer(done)
      if (turns === 3) {
        // After failed verification, facts ends with model_error
        assert.equal(facts.at(-1).kind, 'model_error')
        return answer(call('w2', 'write_file', { path: 'units.json', text: fixed }))
      }
      return answer(done)
    }
  }
  const route = { ...unitsRoute(provider, sandbox(), 'm'), finalOnly: true, writeFile: true, maxRepairRounds: 1 }
  const { result } = await complete(open(t, [route]))
  assert.equal(turns, 4)
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.verification.status, 'passed')
})

test('dynamic policy templates, top-level launch(), and HTTP SSE / list / handoff work end to end', async t => {
  const { launch, listen } = await import('../index.mjs')
  const { scriptedFetch } = await import('../examples/simulation.mjs')
  const sb = sandbox()

  // 1. Top-level 5-line launch() API
  const job = await launch({
    files: { 'units.json': '{"minute":60,"hour":360}\n', 'README.md': 'units\n' },
    writable: ['units.json'],
    task: 'Fix hour to 3600',
    model: 'm',
    provider: { id: 'openai-direct', apiKey: 'test', fetch: scriptedFetch },
    sandbox: sb,
    verify: ['node', '-e', '0'],
    stream: false,
    finalOnly: false
  })
  t.after(() => job.close())
  const streamed = []
  for await (const evt of job.stream()) streamed.push(evt.kind)
  const launchedResult = await job.wait()
  assert.equal(launchedResult.outcome, 'succeeded')
  assert.equal(streamed.at(-1), 'run.finished')

  // 2. Dynamic policy template + HTTP SSE / runs.list / run.wait / run.handoff
  let firstCall = true
  const flakyProvider = {
    id: 'openai-direct',
    async complete({ facts }) {
      if (firstCall) { firstCall = false; throw new Error('network drop') }
      if (!facts.length) return answer(call('w1', 'write_file', { path: 'units.json', text: fixed }))
      return answer(done)
    }
  }
  const host = createCloudHost({
    templates: [{
      id: 'default-fix',
      provider: flakyProvider,
      sandbox: sb,
      model: 'm',
      recipe: { cmd: 'node', args: ['-e', '0'] },
      finalOnly: true,
      writeFile: true,
      stream: false
    }]
  })
  const token = 'sse-test-bearer-token-0123456789abcdef'
  const server = await listen({ host, token })
  t.after(async () => { await server.close(); await host.shutdown() })
  const client = createClient({ baseUrl: server.baseUrl, token })
  const dynamicSpec = {
    template: 'default-fix',
    source: { repository: 'acme/demo', files: { 'units.json': '{"minute":60,"hour":360}\n' } },
    policy: { allowedPaths: ['units.json'] },
    task: { text: 'Fix hour' }
  }
  const run1 = await client.run(dynamicSpec, { idempotencyKey: 'dyn-1' })
  const res1 = await run1.wait({ maxWaitMs: 5000 })
  assert.equal(res1.outcome, 'interrupted')
  const listed = await client.runs.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, run1.id)
  const run2 = await run1.handoff(dynamicSpec, { idempotencyKey: 'dyn-2' })
  const res2 = await run2.wait({ maxWaitMs: 5000 })
  assert.equal(res2.outcome, 'succeeded')
  assert.equal(res2.continuedFrom, run1.id)
})

test('a file the agent deletes is also gone from the warm exec VM', async t => {
  const guests = []
  const provider = { id: 'openai-direct', complete: async ({ facts }) => {
    const steps = [call('1', 'exec', { cmd: 'ls', args: [] }), call('2', 'delete_file', { path: 'old.mjs' }), call('3', 'exec', { cmd: 'ls', args: [] })]
    return answer(steps[facts.length / 2] ?? done)
  } }
  const route = {
    ...unitsRoute(provider, { id: 'e2b', async create({ onAllocated }) {
      const files = new Map()
      const guest = {
        id: 'vm-' + guests.length, seen: [],
        async writeFiles(input) { for (const [path, text] of Object.entries(input)) files.set(path, text) },
        async readFile(path) { return files.get(path) },
        async deleteFile(path) { files.delete(path) },
        async run() { guest.seen.push([...files.keys()].sort()); return { exitCode: 0, stdout: '', stderr: '' } },
        async close() {}
      }
      guests.push(guest)
      onAllocated(guest.id)
      return guest
    } }, 'm'),
    deleteFile: true, finalOnly: true, exec: { allow: ['ls'] }
  }
  route.files = { 'units.json': fixed, 'old.mjs': 'export {}\n' }
  route.writable = ['units.json', 'old.mjs']
  const { result } = await complete(open(t, [route]))
  assert.equal(result.outcome, 'succeeded', result.reason)
  assert.deepEqual(guests[0].seen, [['old.mjs', 'units.json'], ['units.json']])
})
