import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createClient } from '../client/index.mjs'
import { createCloudHost } from '../host/cloud.mjs'
import { digest, exportChanges } from '../host/workspace.mjs'
import { unitsRoute } from '../examples/units.mjs'

const call = (callId, name, args) => ({ kind: 'call', callId, name, args: JSON.stringify(args) })
const done = { kind: 'done', callId: '', name: '', args: 'Finished' }
const answer = fact => ({ model: 'test-v1', fact, usage: { inputTokens: 10, outputTokens: 5 } })
const clientFor = host => createClient({ baseUrl: 'https://test.invalid/v1', fetch: host.fetch })
const start = (host, index = 0) => clientFor(host).run(host.specs[index], { idempotencyKey: 'key-' + index })

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-test-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

function setup() {
  const counts = { calls: 0, created: 0, closed: 0, commands: [] }
  const route = unitsRoute({
    id: 'openai-direct',
    async complete({ facts, model }) {
      assert.equal(model, 'test-v1')
      counts.calls++
      if (!facts.length) return answer(call('a', 'read', { path: 'units.json' }))
      const last = facts.at(-1)
      if (last.callId === 'a') return answer(call('b', 'apply_patch', {
        path: 'units.json', expected: JSON.parse(last.args).digest, before: ':360}', after: ':3600}'
      }))
      if (last.callId === 'b') return answer(call('c', 'run_recipe', { recipe: 'verify' }))
      return answer(done)
    }
  }, {
    id: 'e2b',
    async create() {
      let files
      return {
        id: 'vm-' + ++counts.created,
        async writeFiles(input) { files = input },
        async readFile(path) { return files[path] },
        async run({ cmd, args }) {
          counts.commands.push({ cmd, args })
          const exitCode = JSON.parse(files['units.json']).hour === 3600 ? 0 : 1
          files['units.json'] = 'guest mutation'
          return { exitCode, stdout: 'private output', stderr: '' }
        },
        async close() { counts.closed++ }
      }
    }
  }, 'test-v1')
  return { counts, route }
}

function open(t, ...routes) {
  const host = createCloudHost({ routes })
  t.after(() => host.close())
  return host
}

test('restart after a durable edit, verify in fresh guests and export one applicable patch', async t => {
  const { counts, route } = setup()
  const dir = directory(t)
  const options = { database: join(dir, 'worker.sqlite'), routes: [route] }
  const first = createCloudHost(options)
  const run = await start(first)
  for (let i = 0; i < 4; i++) await first.step(run.id)
  assert.equal(counts.calls, 2)
  assert.equal(counts.created, 0)
  first.close()
  const second = createCloudHost(options)
  t.after(() => second.close())
  const recovered = await clientFor(second).runs.getByKey('key-0')
  await second.drain(recovered.id)
  const result = await recovered.result()
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.verification.status, 'passed')
  assert.equal(result.cleanup, 'confirmed')
  assert.equal(result.generation, 1)
  assert.deepEqual(result.usage, { modelCalls: 4, inputTokens: 40, outputTokens: 20, inferenceMicrosUSD: null })
  assert.deepEqual(counts, { calls: 4, created: 2, closed: 2, commands: [route.recipe, route.recipe] })
  writeFileSync(join(dir, 'units.json'), route.files['units.json'])
  execFileSync('git', ['apply', '-'], { cwd: dir, input: result.patch })
  assert.equal(readFileSync(join(dir, 'units.json'), 'utf8'), '{"minute":60,"hour":3600}\n')
  const history = await Array.fromAsync(recovered.events({ limit: 1 }))
  assert.equal(history.filter(e => e.kind === 'journal.committed').length, 1)
  assert.doesNotMatch(JSON.stringify(history), /private output|guest mutation|minute/)
})

test('only registered routes launch and each of the four native rows keeps its selection', async t => {
  const rows = ['N1', 'N2', 'N3', 'N4'].map(row => {
    const { route } = setup()
    if (row === 'N2') route.sandbox.id = 'vercel'
    if (row === 'N3') { route.slot = 'M2'; route.model = 'other' }
    if (row === 'N4') { route.provider.id = 'openrouter'; route.provider.upstream = 'openai' }
    return route
  })
  const host = open(t, ...rows)
  const client = clientFor(host)
  for (const [i, spec] of host.specs.entries()) {
    const plan = await client.plans.resolve(spec)
    assert.equal(plan.row, 'N' + (i + 1))
    assert.deepEqual(plan.resolved, spec)
    assert.deepEqual(await client.plans.get(plan.id), plan)
  }
  for (const changes of [{ shell: true }, { limits: { modelCalls: 500 } }, { provider: { id: 'openai-direct', apiKey: 'x' } }]) {
    const plan = await client.plans.resolve({ ...host.specs[0], ...changes })
    assert.equal(plan.resourcesAllocated, false)
    assert.equal(plan.ready, false)
  }
  assert.throws(() => createCloudHost({ routes: [rows[0], rows[0]] }), /Ambiguous/)
})

test('changed trusted recipe invalidates earlier plans and stops active runs before inference', async t => {
  const { route, counts } = setup()
  const options = { database: join(directory(t), 'db'), routes: [route] }
  const first = createCloudHost(options)
  const plan = await clientFor(first).plans.resolve(first.specs[0])
  const run = await start(first)
  first.close()
  route.recipe.args.push('change')
  const second = createCloudHost(options)
  t.after(() => second.close())
  const client = clientFor(second)
  await assert.rejects(client.runs.start({ planId: plan.id, digest: plan.digest },
    { idempotencyKey: 'other' }), { code: 'PLAN_STALE' })
  await second.drain(run.id)
  assert.equal((await (await client.runs.get(run.id)).result()).reason, 'route_changed')
  assert.equal(counts.calls, 0)
})

test('a concurrent worker cannot duplicate pending inference and cancellation aborts the owner', async t => {
  const { route, counts } = setup()
  route.provider.complete = ({ signal }) => new Promise((_, reject) => {
    counts.calls++
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const host = open(t, route)
  const run = await start(host)
  const work = host.step(run.id)
  assert.equal((await host.drain(run.id)).pending.kind, 'model')
  assert.equal((await run.cancel()).phase, 'cancelling')
  await work
  const result = await run.result()
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.unresolved.kind, 'model')
  assert.equal(counts.calls, 1)
})

test('a second process never resends an uncertain operation after a worker loss', async t => {
  const { route, counts } = setup()
  const options = { database: join(directory(t), 'db'), routes: [route] }
  const host = createCloudHost(options)
  t.after(() => host.close())
  const run = await start(host)
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createCloudHost } from './host/cloud.mjs'
    import { unitsRoute } from './examples/units.mjs'
    const route = unitsRoute({id:'openai-direct',complete(){process.exit(0)}},{id:'e2b',create(){}},'test-v1')
    const host = createCloudHost({database:process.argv[1],routes:[route]})
    await host.step(process.argv[2])
    process.exit(2)
  `, options.database, run.id], { cwd: new URL('../', import.meta.url), timeout: 5000 })
  const { pending } = await host.drain(run.id)
  assert.equal(counts.calls, 0)
  assert.throws(() => host.interrupt(run.id, 'wrong'), /mismatch/)
  host.interrupt(run.id, pending.id)
  const result = await run.result()
  assert.equal(result.outcome, 'interrupted')
  assert.equal(result.unresolved.id, pending.id)
  assert.equal(result.usage.modelCalls, 1)
})

test('broker refuses edits to protected files and stale content before an independent failing check', async t => {
  const { route, counts } = setup()
  const reasons = []
  route.provider.complete = async ({ facts }) => {
    if (facts.length) reasons.push(JSON.parse(facts.at(-1).args).error)
    const path = facts.length ? 'units.json' : 'README.md'
    return answer(facts.length === 4 ? done : call('try' + facts.length, 'apply_patch', {
      path, expected: digest(facts.length ? 'stale' : route.files[path]), before: 'a', after: 'b'
    }))
  }
  const host = open(t, route)
  const run = await start(host)
  await host.drain(run.id)
  const result = await run.result()
  assert.deepEqual(reasons, ['not_writable', 'digest_mismatch'])
  assert.equal(result.outcome, 'verification_failed')
  assert.equal(result.patch, '')
  assert.equal(counts.closed, 1)
})

for (const mode of ['upload', 'readback', 'command', 'cleanup']) {
  test('guest ' + mode + ' failure prevents success and attempts cleanup', async t => {
    const { route, counts } = setup()
    route.provider.complete = async () => answer(done)
    const create = route.sandbox.create
    route.sandbox.create = async () => {
      const guest = await create()
      if (mode === 'readback') guest.readFile = async () => 'different'
      if (mode === 'upload') guest.writeFiles = async () => { throw new Error('sensitive') }
      if (mode === 'command') guest.run = async () => { throw new Error('sensitive') }
      if (mode === 'cleanup') guest.close = async () => { counts.closed++; throw new Error('sensitive') }
      return guest
    }
    const host = open(t, route)
    const run = await start(host)
    await host.drain(run.id)
    const result = await run.result()
    assert.equal(counts.closed, 1)
    assert.equal(result.outcome, mode === 'cleanup' ? 'interrupted' : 'failed')
    assert.doesNotMatch(JSON.stringify(result), /sensitive/)
    if (mode === 'cleanup') assert.equal(result.unresolved.sandboxId, 'vm-1')
  })
}

test('full-file diffs preserve empty files, Unicode and missing trailing newlines', t => {
  const dir = directory(t)
  const before = { a: '', b: 'ü\n', c: 'xyz' }
  const after = { a: 'a', b: '', c: 'π\n' }
  for (const [file, value] of Object.entries(before)) writeFileSync(join(dir, file), value)
  execFileSync('git', ['apply', '-'], { cwd: dir, input: exportChanges(before, after) })
  for (const [file, value] of Object.entries(after)) assert.equal(readFileSync(join(dir, file), 'utf8'), value)
})

test('loopback HTTP authenticates launches and a new client can collect the result', async t => {
  const { listen } = await import('../host/server.mjs')
  const { route } = setup()
  const host = createCloudHost({ routes: [route] })
  const token = 'development-test-only-'.repeat(2)
  const server = await listen({ host, token })
  t.after(async () => { await server.close(); host.close() })
  const baseUrl = server.baseUrl
  const guest = createClient({ baseUrl })
  await assert.rejects(guest.plans.resolve(host.specs[0]), { code: 'UNAUTHORIZED' })
  const client = createClient({ baseUrl, token })
  const first = await client.run(host.specs[0], { idempotencyKey: 'wire-key' })
  const second = await createClient({ baseUrl, token }).runs.getByKey('wire-key')
  assert.equal(first.id, second.id)
  const result = await second.pollResult({ maxAttempts: 100, pollIntervalMs: 10 })
  assert.equal(result.outcome, 'succeeded')
  const history = await Array.fromAsync(second.events())
  assert.equal(history.at(-1).kind, 'run.finished')
  assert.doesNotMatch(JSON.stringify(history), /development-test-only/)
})

test('CLI resolves, launches, recovers, pages and exports the verified patch over HTTP', async t => {
  const { listen } = await import('../host/server.mjs')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { route } = setup()
  const host = createCloudHost({ routes: [route] })
  const token = 'example-development-token-only-123'
  const server = await listen({ host, token })
  t.after(async () => { await server.close(); host.close() })
  const cli = async (...args) => (await promisify(execFile)(process.execPath, ['client/cli.mjs', ...args], {
    cwd: new URL('../', import.meta.url), timeout: 5000,
    env: { CLOUD_AGENT_URL: server.baseUrl, CLOUD_AGENT_TOKEN: token }
  })).stdout
  const path = join(directory(t), 'spec.json')
  writeFileSync(path, JSON.stringify(host.specs[0]))
  const plan = JSON.parse(await cli('plan', path))
  const run = JSON.parse(await cli('start', plan.id, plan.digest, 'cli-attempt'))
  assert.equal(JSON.parse(await cli('recover', 'cli-attempt')).id, run.id)
  const handle = await clientFor(host).runs.get(run.id)
  const result = await handle.pollResult({ maxAttempts: 100, pollIntervalMs: 10 })
  assert.equal(result.outcome, 'succeeded')
  const events = (await cli('events', run.id, '1')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(events[0].sequence, 2)
  assert.equal(events.at(-1).kind, 'run.finished')
  assert.equal(await cli('patch', run.id), result.patch)
})

test('both Chat Completions routes drive every native tool through mocked HTTP', async t => {
  const { simulation } = await import('../examples/simulation.mjs')
  const host = open(t, simulation('openai-direct'), simulation('openrouter'))
  for (const i of [0, 1]) {
    const run = await start(host, i)
    await host.drain(run.id)
    const result = await run.result()
    assert.equal(result.outcome, 'succeeded')
    assert.equal(result.usage.modelCalls, 6)
    assert.equal(result.generation, 1)
    assert.equal(result.route, i === 0 ? 'N1' : 'N4')
    const events = await Array.fromAsync(run.events())
    assert.deepEqual(events.filter(e => e.kind === 'tool.finished').map(e => e.data.name),
      ['list', 'search', 'read', 'apply_patch', 'run_recipe'])
    assert.equal(events.filter(e => e.kind === 'sandbox.cleanup').length, 2)
  }
  assert.equal(host.specs[1].provider.upstream, 'openai')
})

test('inference errors are redacted and the worker never retries an uncertain call', async t => {
  const { route, counts } = setup()
  route.provider.complete = async () => { counts.calls++; throw new Error('api key or private payload') }
  const host = open(t, route)
  const run = await start(host)
  await host.drain(run.id)
  await host.drain(run.id)
  const result = await run.result()
  assert.equal(counts.calls, 1)
  assert.equal(result.reason, 'inference_uncertain')
  assert.equal(result.unresolved.kind, 'model')
  assert.doesNotMatch(JSON.stringify([result, await Array.fromAsync(run.events())]), /private payload/)
})
