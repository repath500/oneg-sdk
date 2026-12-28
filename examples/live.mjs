// Operator opt-in example. Only the tiny synthetic repository is uploaded.
// Use an explicit key so rerunning after a lost response cannot create a new job.
import { mkdirSync } from 'node:fs'
import { createClient, createCloudHost, createProvider, createSandboxDriver } from '../index.mjs'
import { unitsRoute } from './units.mjs'
import { scriptedFetch } from './simulation.mjs'

const env = process.env
const key = process.argv[3]
// --live-sandbox uses scripted model replies and a real, billable sandbox.
const scripted = process.argv[2] === '--live-sandbox'
if ((process.argv[2] !== '--live' && !scripted) || !key || !/^[a-zA-Z0-9_-]{1,128}$/.test(key)) {
  console.error('This example incurs real charges. Use node examples/live.mjs --live|--live-sandbox <opaque-launch-key>')
  process.exit(2)
}
const provider = createProvider(scripted ? { id: 'openai-direct', apiKey: 'scripted', fetch: scriptedFetch } : {
  id: env.AGENT_PROVIDER, apiKey: env.AGENT_MODEL_KEY, timeoutMs: 120000,
  upstream: env.AGENT_PROVIDER === 'openrouter' ? env.AGENT_UPSTREAM : undefined
})
const sandbox = createSandboxDriver({
  id: env.AGENT_SANDBOX,
  credentials: env.AGENT_SANDBOX === 'vercel'
    ? { teamId: env.VERCEL_TEAM_ID, projectId: env.VERCEL_PROJECT_ID, token: env.VERCEL_TOKEN }
    : { apiKey: env.E2B_API_KEY }
})
// Provider errors carry a code and status only, never a key or response body.
const observed = (label, method) => async input => {
  const began = performance.now()
  let status = 'ok'
  try { return await method(input) } catch (error) {
    status = [error?.code, error?.status].filter(Boolean).join(' ') || 'error'
    throw error
  } finally { console.error(label, status, Math.round(performance.now() - began) + ' ms') }
}
// Optional price card in US dollars per million tokens, with a cap for the run.
const micros = value => Math.ceil(Number(value) * 1e6)
const pricing = env.AGENT_MAX_USD && !scripted ? {
  inputMicrosPerMillion: micros(env.AGENT_PRICE_INPUT), outputMicrosPerMillion: micros(env.AGENT_PRICE_OUTPUT),
  maxInputTokens: 20000, inferenceMicrosUSD: micros(env.AGENT_MAX_USD)
} : undefined
const route = {
  ...unitsRoute(
    { ...provider, complete: observed('inference', provider.complete) },
    { ...sandbox, create: observed('sandbox', input => sandbox.create(input)) }, scripted ? 'scripted' : env.AGENT_MODEL
  ),
  revision: env.AGENT_REVISION, pricing, stream: !scripted, finalOnly: true, maxOutputTokens: 8192, wallSeconds: 300, rateLimitRetries: 10,
  task: 'Correct the seconds in an hour in units.json. Preserve minute and all other files. ' +
    'Read the file, use apply_patch, then finish. The host verifies the result afterwards.'
}
const state = new URL('../.state/', import.meta.url)
mkdirSync(state, { recursive: true, mode: 0o700 })
const host = createCloudHost({ database: new URL('live.sqlite', state), routes: [route] })
try {
  const client = createClient({ baseUrl: 'https://embedded.invalid/v1', fetch: host.fetch })
  let run
  try { run = await client.runs.getByKey(key) } catch (error) {
    if (error.code !== 'NOT_FOUND') throw error
    run = await client.run(host.specs[0], { idempotencyKey: key })
  }
  console.log('Run', run.id)
  const progress = await host.drain(run.id)
  const result = await run.result()
  if (result.pending) {
    console.error('Existing operation requires reconciliation', progress.pending)
    process.exitCode = 6
  } else {
    console.log(JSON.stringify(result, null, 2))
    if (result.outcome !== 'succeeded') process.exitCode = 4
  }
} finally {
  host.close()
}
