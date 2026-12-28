// Local smoke benchmark only. Every decision launches a fresh release binary.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '../client/index.mjs'
import { checkout, execute, fixtureSpec, scriptedModel } from '../host/fixture.mjs'
import { createLocalHost } from '../host/local.mjs'
import { nextStep } from '../host/native.mjs'

// Generate the eight prefixes once so only JSON, process launch, replay and
// decoding are timed. A "done" fact still needs a final verification decision.
function prefixes() {
  const files = checkout()
  const facts = []
  const inputs = []
  for (const kind of ['model', 'tool', 'model', 'tool', 'model', 'tool', 'model', 'finish']) {
    inputs.push({ facts: facts.slice(), kind })
    if (kind === 'model') facts.push(scriptedModel(facts))
    if (kind === 'tool') {
      const call = facts.at(-1)
      facts.push({ ...call, kind: 'result', args: JSON.stringify(execute(files, call)) })
    }
  }
  return inputs
}

function stats(times) {
  times.sort((a, b) => a - b)
  const percentile = p => Number(times[Math.ceil(times.length * p) - 1].toFixed(3))
  return { samples: times.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) }
}

const dir = mkdtempSync(join(tmpdir(), 'agent-bench-'))
const host = createLocalHost(join(dir, 'bench.sqlite'))
try {
  const client = createClient({ baseUrl: 'https://offline.invalid/v1', fetch: host.fetch })
  const cases = prefixes()
  const decisions = []
  const tasks = []
  let reference
  for (let trial = -5; trial < 125; trial++) {
    for (const { facts, kind } of cases) {
      const start = performance.now()
      const command = nextStep(fixtureSpec.limits.modelCalls, facts)
      const elapsed = performance.now() - start
      assert.equal(command.kind, kind)
      if (trial >= 0) decisions.push(elapsed)
    }
    const start = performance.now()
    const run = await client.run(fixtureSpec, { idempotencyKey: 'bench-' + trial })
    host.drain(run.id)
    const result = await run.result()
    const elapsed = performance.now() - start
    assert.equal(result.outcome, 'succeeded')
    assert.equal(result.verification.status, 'passed')
    assert.equal(result.generation, 1)
    assert.equal(result.usage.modelCalls, 4)
    reference ??= result.patch
    assert.equal(result.patch, reference)
    if (trial >= 0) tasks.push(elapsed)
  }
  console.log(JSON.stringify({
    platform: process.platform, arch: process.arch, node: process.version,
    warmupTasks: 5, localCliDecision: stats(decisions), scriptedTaskWithSQLite: stats(tasks)
  }, null, 2))
} finally {
  host.close()
  rmSync(dir, { recursive: true, force: true })
}
