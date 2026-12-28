import { randomBytes } from 'node:crypto'
import { createClient } from '../client/index.mjs'
import { createCloudHost } from '../host/cloud.mjs'
import { listen } from '../host/server.mjs'
import { simulation } from './simulation.mjs'

const host = createCloudHost({ routes: [simulation(), simulation('openrouter')] })
const token = randomBytes(32).toString('hex')
const service = await listen({ host, token })
try {
  const client = createClient({ baseUrl: service.baseUrl, token })
  const spec = host.specs[1]
  console.log('Simulated provider and VMs · authenticated loopback HTTP · native Blood tools')
  const run = await client.run(spec, { idempotencyKey: 'demo' })
  const result = await run.pollResult({ maxAttempts: 100, pollIntervalMs: 50 })
  for await (const event of run.events()) {
    console.log(event.sequence, event.kind, event.data.name ?? event.data.kind ?? '')
  }
  console.log(result.outcome, result.verification?.status, result.cleanup, result.usage)
  if (result.outcome !== 'succeeded' || result.generation !== 1) process.exitCode = 1
  else console.log(result.patch)
} finally {
  await service.close()
  host.close()
}
