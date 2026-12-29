import test from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '../client/index.mjs'
import { prepare } from '../host/worker.mjs'
import { createCloudHost } from '../host/cloud.mjs'
import { scriptedModel, folderSandbox } from './support.mjs'
import { withTaskFiles } from '../providers/repo-map.mjs'
import { buildMessages } from '../providers/schema.mjs'

const file = 'lib/math.mjs'
const source = 'export const n = 0'
const patch = (before, after) => [['apply_patch', { path: file, before: String(before), after: String(after) }]]
const verify = { cmd: 'node', args: ['--input-type=module', '-e', `import {n} from './${file}'; process.exit(n === 1 ? 0 : 1)`] }

async function run(t, steps, options = {}) {
  const provider = scriptedModel(steps)
  const sandbox = folderSandbox()
  const host = createCloudHost({ routes: [{
    revision: 'loop', repository: 'test/math', files: { [file]: source }, writable: [file],
    task: 'Fix ./lib/math.mjs.', provider, sandbox, model: 'm', recipe: verify,
    finalOnly: true, maxRepairRounds: 1, repoMap: true, optionalPatchDigest: true,
    exec: { allow: ['node'] }, modelCalls: 24, ...options
  }] })
  t.after(() => host.close())
  const job = await createClient({ baseUrl: 'https://test.invalid/v1', fetch: host.fetch })
    .run(host.specs[0], { idempotencyKey: 'test' })
  await host.drain(job.id)
  return { result: await job.result(), requests: provider.requests, sandbox }
}

test('small named source files are user data and stable across committed edits', async t => {
  const { requests, result } = await run(t, [patch(0, 1), 'Fixed'])
  assert.equal(result.verification.status, 'passed')
  assert.equal(requests.length, 2)
  for (const input of requests) {
    assert.equal(input.repoMap, requests[0].repoMap)
    assert.equal(input.directRepair, true)
    for (const concisePrompt of [false, true]) {
      const { messages } = buildMessages(input.task, input.facts, 'openrouter', { ...input, concisePrompt })
      assert.match(messages[0].content, /host checks the final tree/)
      assert.ok(!messages[0].content.includes(source))
      assert.ok(messages[1].content.includes(source))
    }
  }
})

test('source seeding respects map, read gates, digest requirements and verification policy', async t => {
  for (const options of [{ repoMap: false }, { hooks: { beforeTool: () => false } }, { optionalPatchDigest: false }]) {
    const { requests } = await run(t, ['Done'], { ...options, maxRepairRounds: 0 })
    assert.ok(!requests[0].repoMap?.includes(source))
    assert.equal(requests[0].directRepair, undefined)
  }
  const { requests } = await run(t, ['Done'], { verifyMode: 'none' })
  assert.equal(requests[0].directRepair, undefined)
})

test('only exact, complete named source files fit in the bounded map', () => {
  const files = { [file]: source, 'big.py': 'é'.repeat(1500), 'secret.env': 'private', 'a.js': 'other' }
  const task = 'Fix lib/math.mjs, big.py, secret.env and data.js'
  assert.equal(withTaskFiles('map', files, task, []), 'map\n\nInitial files (JSON, before any tool calls). Use these directly unless changed:\n' +
    JSON.stringify({ path: file, writable: false, text: source }))
  const full = 'm'.repeat(6144)
  assert.equal(withTaskFiles(full, files, task, []), full)
})

const cycle = values => values.flatMap((value, i) => [
  patch(i ? values[i - 1] : 0, value),
  [['exec', { cmd: 'node', args: ['-e', 'process.exit(0)'] }]]
])

test('four edit/test cycles on one target go to real verification before another inference', async t => {
  const { requests, result, sandbox } = await run(t, [...cycle([2, 3, 4, 1]), 'unnecessary'])
  assert.equal(requests.length, 8)
  assert.equal(result.generation, 4)
  assert.equal(result.verification.status, 'passed')
  assert.deepEqual(sandbox.stats.runs.at(-1), [verify.cmd, ...verify.args])
})

test('successful exec cannot certify a broken tree and a repair must pass a new check', async t => {
  const { requests, result, sandbox } = await run(t, [...cycle([1, 2, 1, 2]), patch(2, 1), 'Fixed'], { allowCreate: true, modelCalls: 10 })
  assert.equal(requests.length, 10)
  assert.equal(requests[8].facts.at(-1).kind, 'steer')
  assert.match(requests[8].facts.at(-1).args, /final check failed/)
  assert.equal(result.generation, 5)
  assert.equal(result.verification.status, 'passed')
  assert.equal(sandbox.stats.runs.filter(args => args.includes('--input-type=module')).length, 2)
})

test('a continuing loop cannot spend more than the repair allowance', async t => {
  const { requests, result } = await run(t, cycle([1, 2, 3, 4, 5, 6, 7, 8, 9]))
  assert.equal(requests.length, 16)
  assert.equal(result.outcome, 'verification_failed')
  assert.equal(result.verification.status, 'failed')
})

test('progress across distinct versions with broad permissions and queued calls is preserved', async t => {
  const steps = cycle([2, 3, 4, 5])
  const { result } = await run(t, [...steps, patch(5, 1), 'Fixed'], { allowCreate: true })
  assert.equal(result.summary, 'Fixed')
  steps.at(-1).push(...patch(5, 1))
  const queued = await run(t, [...steps, 'Fixed'], { multiTool: true })
  assert.equal(queued.result.generation, 5)
  assert.equal(queued.result.verification.status, 'passed')
  assert.equal(queued.result.summary, 'Fixed')
})

test('replay checks only opted-in journals with no outstanding structured result', async t => {
  const { requests } = await run(t, [...cycle([1, 2, 1, 2]), 'Done'], { verifyMode: 'none' })
  const state = {
    phase: 'running', deadline: Date.now() + 60000, usage: { modelCalls: 8 },
    events: [], facts: requests[8].facts, generation: 4
  }
  const route = { spec: { policy: { allowedPaths: [file] }, limits: { modelCalls: 24 } } }
  const next = (flags, extras) => prepare({ ...structuredClone(state), ...flags }, { ...route, ...extras }).kind
  assert.equal(next({}), 'model') // legacy journal
  assert.equal(next({ directRepair: true }), 'verification')
  assert.equal(next({ directRepair: true }), 'verification')
  assert.equal(next({ directRepair: true }, { resultSchema: {} }), 'model')
  assert.equal(next({ directRepair: true }, { toolRegistry: {} }), 'model')
  assert.equal(next({ directRepair: true }, { workspace: {} }), 'model')
})
