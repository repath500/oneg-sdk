import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '../client/index.mjs'
import { createLocalHost } from '../host/local.mjs'
import { checkout, execute, fixtureSpec, verify } from '../host/fixture.mjs'

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-offline-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const connect = host => createClient({ baseUrl: 'https://offline.invalid/v1', fetch: host.fetch })
const start = async (client, spec = fixtureSpec, key = 'attempt-1') => {
  const plan = await client.plans.resolve(spec)
  assert.equal(plan.ready, true, JSON.stringify(plan))
  const input = { planId: plan.id, digest: plan.digest }
  const run = await client.runs.start(input, { idempotencyKey: key })
  return { run, input }
}

test('reopen SQLite at every step, replay from cursor and apply the one exported edit', async t => {
  const dir = directory(t)
  const db = join(dir, 'progress.sqlite')
  let host = createLocalHost(db)
  t.after(() => host.close())
  const { run, input } = await start(connect(host))
  const seen = []
  for (let i = 0; i < 16; i++) {
    host.close()
    host = createLocalHost(db)
    const client = connect(host)
    const retried = await client.runs.start(input, { idempotencyKey: 'attempt-1' })
    assert.equal(retried.id, run.id)
    const state = host.step(run.id)
    for await (const event of retried.events({ after: seen.length })) seen.push(event)
    if (state.phase === 'finished') break
  }
  const reopened = await connect(host).runs.get(run.id)
  const result = await reopened.result()
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.verification.status, 'passed')
  assert.equal(result.generation, 1)
  assert.equal(result.usage.modelCalls, 4)
  assert.equal(seen.filter(e => e.kind === 'journal.committed').length, 1)
  assert.deepEqual(seen.map(e => e.sequence), seen.map((_, i) => i + 1))
  assert.equal(seen.at(-1).kind, 'run.finished')
  const replay = []
  for await (const event of reopened.events({ after: 0 })) replay.push(event)
  assert.deepEqual(replay, seen)
  mkdirSync(join(dir, 'src'))
  const source = 'src/units.json'
  writeFileSync(join(dir, source), checkout()[source])
  execFileSync('git', ['apply', '-'], { cwd: dir, input: result.patch })
  assert.deepEqual(verify({ [source]: readFileSync(join(dir, source), 'utf8') }), result.verification)
})

test('rejects cloud choices, mismatched fixture inputs and zero allowance', async t => {
  const host = createLocalHost()
  t.after(() => host.close())
  const client = connect(host)
  for (const spec of [
    { ...fixtureSpec, harness: { id: 'opencode' }, sandbox: { id: 'e2b' },
      provider: { id: 'openai-direct' }, model: { id: 'M1' } },
    { ...fixtureSpec, source: { ...fixtureSpec.source, commit: 'other' } },
    { ...fixtureSpec, limits: { modelCalls: 0 } }
  ]) {
    const plan = await client.plans.resolve(spec)
    assert.equal(plan.ready, false)
    assert.equal(plan.resourcesAllocated, false)
    assert.ok(plan.issues[0].code)
  }
})

test('resolver reports actionable nested changes without silently selecting a fallback', async t => {
  const host = createLocalHost()
  t.after(() => host.close())
  const client = connect(host)
  for (const [field, value, pointer, suggested] of [
    ['provider', { id: 'unknown' }, '/provider/id', 'fixture'],
    ['limits', { modelCalls: 25 }, '/limits/modelCalls', 24]
  ]) {
    const plan = await client.plans.resolve({ ...fixtureSpec, [field]: value })
    assert.equal(plan.ready, false)
    assert.equal(plan.issues[0].path, pointer)
    const alternative = plan.issues[0].alternatives[0]
    assert.deepEqual(alternative.changes, { [pointer]: suggested })
    assert.equal(alternative.requiresNewPlan, true)
  }
  assert.throws(() => fixtureSpec.policy.allowedPaths.push('outside'), TypeError)
})

test('a lost launch response can be recovered by key across a restart', async t => {
  const db = join(directory(t), 'lookup.sqlite')
  const key = 'attempt/1?x=%20'
  const first = createLocalHost(db)
  const client = connect(first)
  const plan = await client.plans.resolve(fixtureSpec)
  const run = await client.runs.start({ planId: plan.id, digest: plan.digest }, { idempotencyKey: key })
  first.close()
  const second = createLocalHost(db)
  t.after(() => second.close())
  const fresh = connect(second)
  assert.deepEqual(await fresh.plans.get(plan.id), plan)
  assert.deepEqual((await fresh.runs.getByKey(key)).snapshot, run.snapshot)
  await assert.rejects(fresh.runs.getByKey('missing'), { code: 'NOT_FOUND', status: 404 })
  await assert.rejects(fresh.plans.get('missing'), { code: 'NOT_FOUND', status: 404 })
  second.drain(run.id)
  assert.equal((await fresh.runs.getByKey(key)).phase, 'finished')
})

test('rejects altered digest and duplicate key bound to a different plan', async t => {
  const host = createLocalHost()
  t.after(() => host.close())
  const client = connect(host)
  const { input } = await start(client)
  await assert.rejects(client.runs.start({ ...input, digest: 'wrong' }, { idempotencyKey: 'new' }))
  await assert.rejects(start(client))
})

test('expiry blocks new launches but preserves the original idempotent retry', async t => {
  const host = createLocalHost()
  t.after(() => host.close())
  const client = connect(host)
  const { run, input } = await start(client)
  const plan = await client.plans.get(input.planId)
  t.mock.method(Date, 'now', () => Date.parse(plan.expiresAt))
  assert.equal((await client.plans.get(input.planId)).issues[0].code, 'PLAN_STALE')
  await assert.rejects(client.runs.start(input, { idempotencyKey: 'late' }), { code: 'PLAN_STALE' })
  const retry = await client.runs.start(input, { idempotencyKey: 'attempt-1' })
  assert.equal(retry.id, run.id)
})

test('rejects launch keys that would change in a header or lookup URL', async t => {
  const host = createLocalHost()
  t.after(() => host.close())
  const client = connect(host)
  for (const idempotencyKey of [' space', 'space ', '.', '..', 'bad\tkey']) {
    await assert.rejects(client.run(fixtureSpec, { idempotencyKey }), TypeError)
    await assert.rejects(client.runs.getByKey(idempotencyKey), TypeError)
  }
})

test('cancellation before a pending write is terminal and does not apply the patch', async t => {
  const host = createLocalHost()
  t.after(() => host.close())
  const { run } = await start(connect(host))
  for (let i = 0; i < 3; i++) host.step(run.id)
  await run.cancel()
  host.drain(run.id)
  const r = await run.result()
  assert.equal(r.outcome, 'cancelled')
  assert.equal(r.patch, '')
  assert.equal(r.generation, 0)
})

test('call budget enforced by native reducer', async t => {
  const host = createLocalHost()
  t.after(() => host.close())
  const { run } = await start(connect(host), { ...fixtureSpec, limits: { modelCalls: 1 } })
  host.drain(run.id)
  const r = await run.result()
  assert.equal(r.outcome, 'budget_exhausted')
  assert.equal(r.usage.modelCalls, 1)
  assert.equal(r.patch, '')
})

test('file tool refuses stale edits, external paths and unregistered commands', () => {
  const files = checkout()
  const tool = (name, args) => execute(files, { name, args: JSON.stringify(args) })
  assert.throws(() => tool('apply_patch', { path: 'src/units.json', expected: 'old' }), /Stale/)
  assert.throws(() => tool('read', { path: '../outside' }), /outside/)
  assert.throws(() => tool('run_recipe', { recipe: 'untrusted' }))
  assert.deepEqual(files, checkout())
  assert.equal(verify(files).status, 'failed')
})
