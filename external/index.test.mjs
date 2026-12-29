import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { createExternalHarness, guestConfig } from './index.mjs'

const files = { 'src/units.json': '{"hour":60}', 'README.md': 'An hour is 3600 seconds. ✓' }
const fixed = '{"hour":3600}'
const cwd = '/work'
const ids = ['opencode', 'codex']

// A scripted agent on the far side of a duplex byte stream. `script` can replace
// any handler. Returning undefined sends no response.
function agent(id, guest, script) {
  const input = new PassThrough()
  const output = new PassThrough()
  const messages = []
  const replies = new Map()
  const base = id === 'opencode' ? { jsonrpc: '2.0' } : {}
  const raw = data => output.write(data)
  const send = message => raw(JSON.stringify({ ...base, ...message }) + '\n')
  const api = {
    raw, send, output, guest, messages,
    ask: (requestId, method, params) => new Promise(resolve => {
      replies.set(requestId, resolve)
      send({ id: requestId, method, params })
    }),
    work() {
      guest.files['src/units.json'] = fixed
      Object.assign(guest.ledger, { modelCalls: 2, inputTokens: 20, outputTokens: 4, reportedModels: ['m-2026'] })
    },
    complete: (status = 'completed') => send({
      method: 'turn/completed', params: { threadId: 'th', turn: { id: 'tu', status, error: null } }
    })
  }
  const defaults = id === 'opencode' ? {
    initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
    'session/new': () => ({ sessionId: 's', configOptions: [{ id: 'model', currentValue: 'relay/m' }] }),
    'session/prompt': () => { api.work(); return { stopReason: 'end_turn' } }
  } : {
    initialize: () => ({ userAgent: 'x' }),
    'model/list': () => ({ data: [{ model: 'm' }], nextCursor: null }),
    'thread/start': () => ({
      thread: { id: 'th' }, model: 'm', modelProvider: 'relay', cwd, approvalPolicy: 'never', instructionSources: [],
      sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [] }
    }),
    'turn/start': () => { api.work(); setImmediate(api.complete); return { turn: { id: 'tu', status: 'inProgress' } } }
  }
  const handlers = { ...defaults, ...script }
  createInterface({ input }).on('line', async line => {
    const message = JSON.parse(line)
    messages.push(message)
    if (!message.method) return replies.get(message.id)?.(message)
    const result = await handlers[message.method]?.(api, message.params)
    if (message.id !== undefined && result !== undefined) send({ id: message.id, result })
  })
  return { input, output, messages }
}

function setup(id, { script, policy, receipt, session: patch, options, input } = {}) {
  const log = []
  const guest = {
    files: {}, ledger: { modelCalls: 0, deniedCalls: 0, inputTokens: 0, outputTokens: 0, reportedModels: [] }
  }
  let peer
  async function connect(request) {
    peer = agent(id, guest, script)
    return {
      id: 'lease-1',
      policy: {
        runId: request.runId, sessionId: 'lease-1', harness: request.id, model: request.model,
        provider: request.provider.id, upstream: request.provider.upstream, maxCalls: request.maxCalls,
        enforcement: 'broker', isolation: 'sandbox', network: 'broker-only', credentials: 'run-scoped',
        shell: 'disabled', ...policy
      },
      transport: {
        output: peer.output,
        write: async data => { peer.input.write(data) },
        stop: async () => { log.push('stop'); peer.output.destroy() }
      },
      workspace: {
        cwd,
        write: async value => { log.push('write'); Object.assign(guest.files, value) },
        snapshot: async () => { log.push('snapshot'); return { ...guest.files } }
      },
      receipt: async () => {
        log.push('receipt')
        return {
          final: true, runId: request.runId, sessionId: 'lease-1', provider: request.provider.id,
          upstream: request.provider.upstream, requestedModel: request.model, maxCalls: request.maxCalls,
          ...guest.ledger, ...receipt
        }
      },
      close: async () => { log.push('close'); return { cleanup: 'confirmed' } },
      ...patch
    }
  }
  const harness = createExternalHarness({ id, connect, cancelGraceMs: 50, cleanupTimeoutMs: 200, ...options })
  const run = extra => harness.run({
    runId: 'run-1', task: 'Fix the hour.', model: 'm', provider: { id: 'openrouter', upstream: 'azure' }, files,
    writable: ['src/units.json'], maxCalls: 3, ...input, ...extra
  })
  return { harness, run, log, sent: () => peer.messages }
}

const rejects = (promise, code, extra = {}) => assert.rejects(promise, { name: 'ExternalHarnessError', code, ...extra })

for (const id of ids) {
  const start = id === 'opencode' ? 'session/prompt' : 'turn/start'

  test(`${id} completes a run and returns broker usage`, async () => {
    const run = setup(id)
    assert.equal(run.harness.id, id)
    assert.deepEqual(await run.run(), {
      files: { ...files, 'src/units.json': fixed },
      usage: { modelCalls: 2, inputTokens: 20, outputTokens: 4 }, model: 'm-2026'
    })
    // The agent is dead before its output or its bill is read.
    assert.deepEqual(run.log, ['write', 'snapshot', 'stop', 'receipt', 'snapshot', 'close'])
    for (const message of run.sent()) assert.equal(message.jsonrpc, id === 'opencode' ? '2.0' : undefined)
    const expected = id === 'opencode' ? ['initialize', 'session/new', 'session/prompt']
      : ['initialize', 'initialized', 'model/list', 'thread/start', 'turn/start']
    assert.deepEqual(run.sent().map(message => message.method), expected)
  })

  test(`${id} survives split UTF-8, batched lines and blank lines`, async () => {
    const run = setup(id, { script: {
      async initialize(api) {
        const reply = id === 'opencode' ? { jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, note: '✓é' } }
          : { id: 1, result: { note: '✓é' } }
        const notice = JSON.stringify({ ...(id === 'opencode' && { jsonrpc: '2.0' }), method: 'x/unknown', params: {} })
        for (const byte of Buffer.from(`${notice}\n\r\n${JSON.stringify(reply)}\n${notice}\n`)) {
          api.raw(Buffer.from([byte]))
          await null
        }
      }
    } })
    assert.equal((await run.run()).files['src/units.json'], fixed)
  })

  test(`${id} gets no source when any policy guarantee is missing`, async () => {
    const cases = [{ runId: 'other' }, { sessionId: 'other' }, { maxCalls: 4 }, { maxCalls: undefined },
      { model: 'x' }, { provider: 'x' }, { upstream: undefined }, { enforcement: 'client' }, { isolation: 'none' },
      { network: 'open' }, { credentials: 'account' }, { shell: 'enabled' }]
    await Promise.all(cases.map(async policy => {
      const run = setup(id, { policy })
      await rejects(run.run(), 'policy_unavailable', { cleanup: 'confirmed' })
      assert.deepEqual(run.log, ['stop', 'close'])
      assert.deepEqual(run.sent(), [])
    }))
    await rejects(setup(id, { session: { policy: undefined } }).run(), 'policy_unavailable')
    await rejects(setup(id, { session: { receipt: undefined } }).run(), 'policy_unavailable')
  })

  test(`${id} rejects receipts that do not prove the run`, async () => {
    const cases = [{ final: false }, { runId: 'x' }, { sessionId: 'x' }, { upstream: 'other' }, { provider: 'x' },
      { requestedModel: 'x' }, { maxCalls: 9 }, { modelCalls: 4 }, { modelCalls: 0 }, { inputTokens: -1 },
      { outputTokens: 1.5 }, { deniedCalls: undefined }, { reportedModels: [] }, { reportedModels: ['a', 'b'] }]
    await Promise.all(cases.map(receipt =>
      rejects(setup(id, { receipt }).run(), 'attestation_invalid', { cleanup: 'confirmed' })))
    const hung = setup(id, { session: { receipt: () => new Promise(() => {}) } })
    await rejects(hung.run(), 'attestation_unavailable', { cleanup: 'confirmed' })
  })

  test(`${id} reports exhaustion with its usage`, async () => {
    const usage = { modelCalls: 2, inputTokens: 20, outputTokens: 4 }
    await rejects(setup(id, { receipt: { deniedCalls: 1 } }).run(), 'budget_exhausted', { usage })
  })

  test(`${id} rejects edits outside the policy`, async () => {
    const edits = [
      guest => { guest.files['README.md'] = 'changed' },
      guest => { guest.files['extra.txt'] = 'new' },
      guest => { delete guest.files['README.md'] },
      guest => { guest.files['src/units.json'] = null }
    ]
    await Promise.all(edits.map(edit => rejects(setup(id, {
      script: { [start](api) {
        api.work()
        edit(api.guest)
        if (id === 'opencode') return { stopReason: 'end_turn' }
        setImmediate(api.complete)
        return { turn: { id: 'tu' } }
      } }
    }).run(), 'workspace_violation', { cleanup: 'confirmed' })))
  })

  test(`${id} fails closed on broken streams`, async () => {
    const cases = [
      [api => { api.raw('not json\n') }, 'protocol_error'],
      [api => { api.raw(Buffer.from([0xff, 0x0a])) }, 'protocol_error'],
      [api => { api.send({ id: 99, result: {} }) }, 'protocol_error'],
      [api => { api.raw('x'.repeat(3000)) }, 'protocol_error'],
      [api => { api.output.end() }, 'disconnected'],
      [api => { api.output.destroy(new Error('reset')) }, 'disconnected'],
      [() => {}, 'timeout']
    ]
    await Promise.all(cases.map(([initialize, code]) => rejects(setup(id, {
      script: { initialize }, options: { maxLineBytes: 2048, rpcTimeoutMs: 100 }
    }).run(), code, { cleanup: 'confirmed' })))
  })

  test(`${id} cancels the active turn, then stops the guest`, async () => {
    const controller = new AbortController()
    const cancel = id === 'opencode' ? 'session/cancel' : 'turn/interrupt'
    const run = setup(id, { script: {
      [start](api) {
        api.guest.ledger.modelCalls = 1
        setTimeout(() => controller.abort(), 20)
        if (id === 'codex') return { turn: { id: 'tu' } }
      },
      'turn/interrupt': () => ({})
    } })
    await rejects(run.run({ signal: controller.signal }), 'cancelled', {
      cleanup: 'confirmed', usage: { modelCalls: 1, inputTokens: 0, outputTokens: 0 }
    })
    assert.equal(run.sent().at(-1).method, cancel)
    assert.deepEqual(run.log.slice(-3), ['stop', 'receipt', 'close'])
  })

  test(`${id} enforces its own deadline`, async () => {
    const run = setup(id, { script: { [start]() {} }, options: { wallMs: 80 } })
    await rejects(run.run(), 'timeout', { cleanup: 'confirmed' })
  })

  test(`${id} never succeeds with unconfirmed teardown`, async () => {
    for (const close of [async () => ({ cleanup: 'unconfirmed' }), async () => {}, async () => { throw new Error('x') },
      () => new Promise(() => {})]) {
      await rejects(setup(id, { session: { close } }).run(), 'cleanup_unconfirmed', { cleanup: 'unconfirmed' })
    }
  })
}

test('an unstoppable agent yields no files or usage', async () => {
  const log = []
  const harness = createExternalHarness({
    id: 'opencode', cleanupTimeoutMs: 50,
    async connect(request) {
      const guest = { files: {}, ledger: { modelCalls: 0 } }
      const peer = agent('opencode', guest)
      return {
        id: 'l',
        policy: {
          runId: 'r', sessionId: 'l', harness: 'opencode', model: 'm', provider: 'p', upstream: undefined, maxCalls: 1,
          enforcement: 'broker', isolation: 'sandbox', network: 'broker-only', credentials: 'run-scoped', shell: 'disabled'
        },
        transport: { output: peer.output, write: async data => { peer.input.write(data) }, stop: () => new Promise(() => {}) },
        workspace: { cwd, write: async value => { Object.assign(guest.files, value) }, snapshot: async () => ({ ...guest.files }) },
        receipt: async () => { log.push('receipt') },
        close: async () => ({ cleanup: 'confirmed' })
      }
    }
  })
  await rejects(harness.run({
    runId: 'r', task: 't', model: 'm', provider: 'p', files, writable: ['README.md'], maxCalls: 1
  }), 'stop_unconfirmed', { usage: undefined })
  assert.deepEqual(log, [])
})

test('OpenCode permissions are single use and limited to writable files', async () => {
  const options = [{ optionId: 'a', kind: 'allow_always' }, { optionId: 'o', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }]
  const outcomes = []
  const run = setup('opencode', { script: { async 'session/prompt'(api) {
    const ask = async (id, kind, paths, extra = {}) => {
      const reply = await api.ask(id, 'session/request_permission', {
        sessionId: 's', toolCall: { toolCallId: 't', kind, locations: paths.map(path => ({ path })) }, options, ...extra
      })
      outcomes.push(reply.result.outcome.optionId ?? reply.result.outcome.outcome)
    }
    await ask(0, 'edit', ['/work/src/units.json'])
    await ask('b', 'edit', ['/work/README.md'])
    await ask(2, 'edit', ['/work/src/units.json', '/etc/passwd'])
    await ask(3, 'edit', [])
    await ask(4, 'execute', ['/work/src/units.json'])
    await ask(5, 'edit', ['/work/src/units.json'], { sessionId: 'other' })
    await ask(6, 'edit', ['/work/src/units.json'], { options: options.slice(0, 1) })
    for (const [id, method] of [[7, 'fs/write_text_file'], [8, 'terminal/create']]) {
      assert.equal((await api.ask(id, method, {})).error.code, -32601)
    }
    api.work()
    return { stopReason: 'end_turn' }
  } } })
  await run.run()
  assert.deepEqual(outcomes, ['o', 'r', 'r', 'r', 'r', 'r', 'cancelled'])
})

test('OpenCode selects the pinned model or fails', async () => {
  const session = () => ({ sessionId: 's', configOptions: [{ id: 'model', currentValue: 'relay/other' }] })
  const reply = value => () => ({ configOptions: [{ id: 'model', currentValue: value }] })
  const good = setup('opencode', { script: { 'session/new': session, 'session/set_config_option': reply('relay/m') } })
  await good.run()
  const bad = setup('opencode', { script: { 'session/new': session, 'session/set_config_option': reply('relay/other') } })
  await rejects(bad.run(), 'policy_mismatch')
  await rejects(setup('opencode', { script: { initialize: () => ({ protocolVersion: 2 }) } }).run(), 'unsupported')
  for (const stopReason of ['refusal', 'max_tokens', 'max_turn_requests', 'cancelled', undefined]) {
    await rejects(setup('opencode', { script: { 'session/prompt': () => ({ stopReason }) } }).run(), 'agent_stopped')
  }
})

test('Codex declines approvals and receives file contents in its prompt', async () => {
  const replies = []
  const run = setup('codex', { script: { async 'turn/start'(api, { input }) {
    assert.ok(input[0].text.includes(JSON.stringify(files)))
    for (const [id, method] of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
      'execCommandApproval', 'applyPatchApproval', 'item/tool/requestUserInput'].entries()) {
      const { result, error } = await api.ask(id, method, {})
      replies.push(result?.decision ?? error.code)
    }
    api.work()
    // Completion may overtake the turn/start response.
    api.send({ method: 'turn/completed', params: { threadId: 'child', turn: { id: 'tu', status: 'failed' } } })
    api.complete()
    return { turn: { id: 'tu' } }
  } } })
  await run.run()
  assert.deepEqual(replies, ['decline', 'decline', 'denied', 'denied', -32601])
})

test('Codex must echo the exact policy, catalog model and completed status', async () => {
  const good = {
    thread: { id: 'th' }, model: 'm', modelProvider: 'relay', cwd, approvalPolicy: 'never', instructionSources: [],
    sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [] }
  }
  const sandbox = extra => ({ sandbox: { ...good.sandbox, ...extra } })
  await Promise.all([{ model: 'x' }, { modelProvider: 'openai' }, { cwd: '/' }, { approvalPolicy: 'on-request' },
    { instructionSources: ['/work/AGENTS.md'] }, sandbox({ type: 'dangerFullAccess' }), sandbox({ networkAccess: true }),
    sandbox({ writableRoots: ['/'] })
  ].map(patch => rejects(setup('codex', { script: { 'thread/start': () => ({ ...good, ...patch }) } }).run(), 'policy_mismatch')))
  await rejects(setup('codex', { script: { 'model/list': () => ({ data: [], nextCursor: null }) } }).run(), 'unsupported')
  for (const status of ['failed', 'interrupted']) {
    await rejects(setup('codex', { script: { 'turn/start'(api) {
      setImmediate(() => api.complete(status))
      return { turn: { id: 'tu' } }
    } } }).run(), 'agent_stopped')
  }
  await rejects(setup('codex', { script: { 'turn/start'(api) {
    api.send({ method: 'model/rerouted', params: { threadId: 'th', turnId: 'tu', fromModel: 'm', toModel: 'x' } })
    return { turn: { id: 'tu' } }
  } } }).run(), 'policy_mismatch')
})

test('a guest that arrives after cancellation is closed', async () => {
  const controller = new AbortController()
  let closed = 0
  let deliver
  const harness = createExternalHarness({ id: 'codex', connect: () => new Promise(resolve => { deliver = resolve }) })
  const running = harness.run({
    runId: 'r', task: 't', model: 'm', provider: 'p', files, writable: ['README.md'], maxCalls: 1, signal: controller.signal
  })
  setImmediate(() => controller.abort())
  await rejects(running, 'cancelled', { cleanup: 'unknown' })
  deliver({ close: async () => { closed++ } })
  await new Promise(setImmediate)
  assert.equal(closed, 1)
})

test('the upstream may come next to a provider ID, as the host worker sends it', async () => {
  let seen
  const harness = createExternalHarness({ id: 'opencode', connect: async request => { seen = request.provider; throw new Error('stop') } })
  await harness.run({
    runId: 'r', task: 't', model: 'm', provider: 'openrouter', upstream: 'azure', files: { a: '' }, writable: ['a'], maxCalls: 1
  }).catch(() => {})
  assert.deepEqual(seen, { id: 'openrouter', upstream: 'azure' })
})

test('invalid input never reaches the session factory', async () => {
  let connects = 0
  const harness = createExternalHarness({ id: 'codex', connect: () => { connects++ } })
  const valid = { runId: 'r', task: 't', model: 'm', provider: 'p', files, writable: ['README.md'], maxCalls: 1 }
  for (const patch of [{ maxCalls: 0 }, { maxCalls: undefined }, { maxCalls: 1.5 }, { writable: [] }, { writable: ['x'] },
    { files: { '../x': '' }, writable: ['../x'] }, { files: { '/x': '' }, writable: ['/x'] }, { files: {} },
    { model: '' }, { provider: undefined }, { provider: { id: 'p', upstream: '' } }]) {
    await rejects(harness.run({ ...valid, ...patch }), 'invalid_input')
  }
  await rejects(harness.run({ ...valid, signal: AbortSignal.abort() }), 'cancelled')
  assert.equal(connects, 0)
  assert.throws(() => createExternalHarness({ id: 'other', connect() {} }), { code: 'invalid_input' })
  assert.throws(() => createExternalHarness({ id: 'codex' }), { code: 'invalid_input' })
})

test('guest configuration denies by default and names the token without its value', () => {
  const base = { model: 'vendor/m', writable: ['src/units.json'], baseUrl: 'http://relay.internal/v1', home: '/home/a', cwd }
  const open = guestConfig({ id: 'opencode', ...base })
  const { permission, provider } = JSON.parse(open.env.OPENCODE_CONFIG_CONTENT)
  assert.equal(permission['*'], 'deny')
  assert.equal(permission.bash, undefined)
  assert.deepEqual(permission.edit, { '*': 'deny', 'src/units.json': 'allow', 'work/src/units.json': 'allow' })
  assert.equal(provider.relay.options.apiKey, '{env:MODEL_RELAY_TOKEN}')
  const toml = guestConfig({ id: 'codex', ...base }).files['/home/a/codex/config.toml']
  for (const line of ['shell_tool = false', 'unified_exec = false', 'network_access = false', 'env_key = "MODEL_RELAY_TOKEN"']) {
    assert.ok(toml.includes(line), line)
  }
  assert.throws(() => guestConfig({ id: 'codex', ...base, baseUrl: 'http://u:p@relay/v1' }), { code: 'invalid_input' })
  assert.throws(() => guestConfig({ id: 'opencode', ...base, writable: ['*'] }), { code: 'invalid_input' })
})
