import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '../client/index.mjs'
import { createLocalHost } from '../host/local.mjs'
import { fixtureSpec } from '../host/fixture.mjs'

test('a process can exit after the recorded edit and another process continues exactly once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-crash-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = join(dir, 'run.sqlite')
  const launch = createLocalHost(db)
  const baseUrl = 'https://offline.invalid/v1'
  const client = createClient({ baseUrl, fetch: launch.fetch })
  const plan = await client.plans.resolve(fixtureSpec)
  const run = await client.runs.start({ planId: plan.id, digest: plan.digest }, { idempotencyKey: 'crash-test' })
  launch.close()
  // Exit directly without calling close on the database or finalizing the turn.
  const worker = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createLocalHost } from './host/local.mjs'
    const host = createLocalHost(process.argv[1])
    for (let n = 0; n < 16; n++) {
      const current = host.step(process.argv[2])
      if (current.generation === 1 && current.phase === 'running') process.exit(71)
    }
    process.exit(1)
  `, db, run.id], { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10000 })
  assert.equal(worker.status, 71, worker.stderr)
  const recovery = createLocalHost(db)
  t.after(() => recovery.close())
  const resumed = await createClient({ baseUrl, fetch: recovery.fetch }).runs.get(run.id)
  const before = []
  for await (const event of resumed.events()) before.push(event)
  assert.equal(before.at(-1).data.name, 'apply_patch')
  assert.equal(before.at(-1).kind, 'tool.finished')
  recovery.drain(run.id)
  const after = []
  for await (const event of resumed.events({ after: before.at(-1).sequence })) after.push(event)
  assert.deepEqual(after.filter(e => e.kind === 'tool.started').map(e => e.data.name), ['run_recipe'])
  const result = await resumed.result()
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.generation, 1)
})
