import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { oneg, createSandboxDriver } from 'oneg-sdk/workers'
import { smoke } from './worker-smoke.mjs'

test('Workers oneg runs a remote CLI, checks its edits and can consume Cloud Host SSE', async () => {
  assert.deepEqual(await smoke(), {
    files: { 'a.js': 'hello ✓' }, usage: { modelCalls: 1, inputTokens: 4, outputTokens: 2 },
    model: 'test', closed: true, streamed: 'ok', mapped: true
  })
})

test('workerd resolves the root and shortcut without loading the native engine', () => {
  execFileSync(process.execPath, ['--conditions=workerd', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import * as sdk from 'oneg-sdk'
    import shortcut from 'oneg-sdk/oneg'
    import { oneg } from 'oneg-sdk/workers'
    import { SUPPORTED_SANDBOX_DRIVERS } from 'oneg-sdk/sandboxes'
    assert.equal(sdk.oneg, oneg)
    assert.equal(shortcut, oneg)
    assert.equal(sdk.createCloudHost, undefined)
    assert.deepEqual(SUPPORTED_SANDBOX_DRIVERS, sdk.SUPPORTED_SANDBOX_DRIVERS)
    assert.equal(process.moduleLoadList.some(name => name.includes('node:sqlite')), false)
  `], { cwd: new URL('../', import.meta.url) })
})

test('Worker rejects native-only routes and options before allocating anything', async () => {
  assert.throws(() => createSandboxDriver({ id: 'docker' }), /Cloud Host/)
  await assert.rejects(oneg('Edit', { harness: 'agentred' }), /Cloud Host/)
  for (const key of ['test', 'dir', 'apply', 'budget']) {
    await assert.rejects(oneg('Edit', { harness: 'codex', [key]: true }), /Unsupported Workers option/)
  }
})

test('Worker context tracks teardown when a guest arrives after cancellation', async () => {
  const pending = []
  const ctx = { waitUntil(promise) { assert.equal(this, ctx); pending.push(promise) } }
  const controller = new AbortController()
  const allocation = Promise.withResolvers()
  const started = Promise.withResolvers()
  let closed = false
  const run = oneg('Edit', {
    ctx, signal: controller.signal, harness: 'codex', provider: 'openai-direct', apiKey: 'key', model: 'test',
    files: { a: 'initial' }, writable: ['a'],
    sandbox: { create() { started.resolve(); return allocation.promise } }
  })
  await started.promise
  controller.abort()
  await assert.rejects(run, { code: 'cancelled', cleanup: 'unknown' })
  allocation.resolve({ id: 'guest', async destroy() { await new Promise(setImmediate); closed = true } })
  await Promise.all(pending)
  assert.equal(closed, true)
})
