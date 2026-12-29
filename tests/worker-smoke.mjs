// Also runs inside workerd via Wrangler. The guest and both upstream HTTP services
// are simulated. The SDK's relay, policy checks, snapshot decoding and SSE are real.
import { oneg, createClient, createCustomHarness, buildRepoMap, createBoatSandboxDriver, createProvider } from 'oneg-sdk/workers'

// Construct real Requests so the test catches unsupported workerd Fetch options.
function checkRequest(url, init) {
  const request = new Request(url, init)
  if (request.redirect === 'follow') throw new Error('Authenticated requests must not follow redirects')
}

export async function smoke(ctx) {
  const driver = createBoatSandboxDriver({
    credentials: { apiKey: 'sandbox-token' },
    async fetch(url, init) {
      checkRequest(url, init)
      if (init.method === 'DELETE') return Response.json({ ok: true })
      if (url.endsWith('/network')) return Response.json({ network: { mode: 'deny', inbound: 'boat-only', status: 'enforced' } })
      if (url.endsWith('/commands')) return Response.json({ exitCode: 0, stdout: 'test' })
      return Response.json({ sandbox: { id: 'guest', state: 'ready' } })
    }
  })
  const box = await driver.create({ runId: 'smoke' })
  try {
    if ((await box.run({ cmd: 'echo', args: ['test'] })).stdout !== 'test') throw new Error('Bad command result')
  } finally { await box.close() }
  const provider = createProvider({
    id: 'openai-direct', apiKey: 'provider-token',
    async fetch(url, init) {
      checkRequest(url, init)
      return Response.json({ model: 'test', choices: [{ message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2 } })
    }
  })
  await provider.complete({ model: 'test', task: 'Edit', facts: [] })
  const launched = Promise.withResolvers()
  const answered = Promise.withResolvers()
  let token, source, closed = false
  const guest = {
    id: 'guest',
    async exec({ args }) {
      if (args.includes('/guest/work')) {
        return { exitCode: 0, stdout: JSON.stringify({ 'a.js': Buffer.from(source).toString('base64') }) }
      }
      return { exitCode: 0, stdout: JSON.stringify({ root: '/guest' }) }
    },
    async lockNetwork() { return true },
    async destroy() { closed = true },
    async writeFiles(files) {
      if (JSON.stringify(files).includes('secret-key')) throw new Error('Key sent to guest')
      const config = files['/guest/bridge/config.json']
      if (config) token = JSON.parse(config).env.MODEL_RELAY_TOKEN
      else source = files['/guest/work/a.js']
    },
    async spawn() {
      return {
        async write(bytes) {
          const frame = JSON.parse(Buffer.from(bytes).toString())
          if (frame.type === 'launch') launched.resolve()
          if (frame.type === 'response') answered.resolve(frame.status)
        },
        output: (async function * () {
          yield '{"type":"ready","pids":[10]}\n'
          await launched.promise
          yield JSON.stringify({
            type: 'request', id: 1, method: 'POST', path: '/v1/chat/completions',
            authorization: 'Bearer ' + token, body: btoa('{"model":"test","messages":[]}')
          }) + '\n'
          if (await answered.promise !== 200) throw new Error('Relay rejected the request')
          source += ' ✓'
          yield '{"type":"exit","code":0}\n'
        })()
      }
    }
  }
  const result = await oneg('Edit', {
    ctx,
    sandbox: { binary: '/usr/bin/cli', create: async () => guest },
    harness: createCustomHarness({ id: 'cli', buildInvocation: () => ({ command: 'cli', args: [] }), parseOutput: () => true }),
    provider: 'openrouter', upstream: 'test-upstream', apiKey: 'secret-key', model: 'test',
    files: { 'a.js': 'hello' }, writable: ['a.js'], wallMs: 3000,
    fetch: async (url, init) => {
      checkRequest(url, init)
      const body = JSON.parse(init.body)
      if (init.headers.authorization !== 'Bearer secret-key' || body.provider.only[0] !== 'test-upstream') throw new Error('Wrong route')
      return Response.json({ model: 'test', usage: { prompt_tokens: 4, completion_tokens: 2 } })
    }
  })

  const client = createClient({
    baseUrl: 'https://host.invalid/v1', token: 'host-token',
    async fetch(url, init) {
      checkRequest(url, init)
      if (url.endsWith('/plans')) return Response.json({ ready: true, id: 'plan', digest: 'digest' })
      if (url.endsWith('/runs')) return Response.json({ id: 'run', sessionId: 'session', phase: 'running' }, { status: 202 })
      return new Response('event: text.delta\ndata: {"kind":"text.delta","data":{"text":"ok"}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
    }
  })
  const run = await client.run({ source: { repository: 'demo', commit: 'abc' }, task: { text: 'Edit' } }, { idempotencyKey: 'worker-demo' })
  let streamed = ''
  for await (const event of run.stream()) streamed += event.data.text
  return { ...result, closed, streamed, mapped: buildRepoMap(result.files).includes('a.js') }
}

export default { async fetch(request, env, ctx) { return Response.json(await smoke(ctx)) } }
