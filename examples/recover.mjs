import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '../client/index.mjs'
import { createLocalHost } from '../host/local.mjs'
import { fixtureSpec } from '../host/fixture.mjs'

const dir = mkdtempSync(join(tmpdir(), 'agent-demo-'))
const database = join(dir, 'demo.sqlite')
const connect = host => createClient({ baseUrl: 'https://offline.invalid/v1', fetch: host.fetch })
let host
try {
  host = createLocalHost(database)
  const client = connect(host)
  const plan = await client.plans.resolve(fixtureSpec)
  if (!plan.ready) throw new Error(JSON.stringify(plan.issues))
  const run = await client.runs.start({ planId: plan.id, digest: plan.digest },
    { idempotencyKey: 'units-repair-1' })
  console.log('Offline agent · Blood harness · scripted model')
  let cursor = 0
  let saved = false
  for (let step = 0; step < 16 && !saved; step++) {
    const state = host.step(run.id)
    for await (const event of run.events({ after: cursor })) {
      console.log(event.sequence, event.kind, event.data.name ?? '')
      cursor = event.sequence
      if (event.kind === 'journal.committed') saved = true
    }
    if (state.phase === 'finished') break
  }
  if (!saved) throw new Error('No edit was committed')
  host.close()
  host = undefined
  console.log('Reopening the host after the edit…')
  host = createLocalHost(database)
  const resumed = await connect(host).runs.get(run.id)
  host.drain(resumed.id)
  for await (const event of resumed.events({ after: cursor })) {
    console.log(event.sequence, event.kind, event.data.name ?? '')
  }
  const result = await resumed.result()
  console.log(result.patch)
  console.log(result.outcome, '·', result.verification.status, '·', result.generation, 'saved edit')
  if (result.outcome !== 'succeeded' || result.generation !== 1) process.exitCode = 1
} finally {
  host?.close()
  rmSync(dir, { recursive: true, force: true })
}
