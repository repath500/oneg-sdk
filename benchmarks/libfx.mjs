// Local engine overhead only. Both engines call one scripted loopback server
// over HTTP and SSE, take the same decisions and edit the same in-memory files.
// There is no real model or sandbox, so this says nothing about task quality.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFxAgent, createFxEngine, getBackendInfo } from 'libfx'
import { createClient, createCloudHost, createProvider } from '../index.mjs'
import { unitsRoute } from '../examples/units.mjs'

const digest = text => createHash('sha256').update(text).digest('hex')
const { files: source, task } = unitsRoute({}, {}, 'm')
const fixed = '{"minute":60,"hour":3600}\n'
const samples = Number(process.argv[2] ?? 100)

// Searches come first so the longer case has a longer history to replay.
const script = searches => [
  ...Array.from({ length: searches }, (_, i) => ['search', { query: 'q' + i }]),
  ['read', { path: 'units.json' }],
  ['apply_patch', { path: 'units.json', expected: digest(source['units.json']), before: ':360}', after: ':3600}' }]
]

let steps
let requests = 0
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { messages } = JSON.parse(Buffer.concat(chunks))
  const next = steps[messages.filter(message => message.role === 'tool').length]
  requests++
  const id = 'call_' + requests
  const send = value => res.write('data: ' + JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: 'm', ...value }) + '\n\n')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  send({ choices: [{ index: 0, finish_reason: null, delta: next
    ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name: next[0], arguments: JSON.stringify(next[1]) } }] }
    : { role: 'assistant', content: 'Done.' } }] })
  send({ choices: [{ index: 0, delta: {}, finish_reason: next ? 'tool_calls' : 'stop' }] })
  send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })
  res.end('data: [DONE]\n\n')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://localhost:' + server.address().port + '/v1'

function tools(files) {
  const string = { type: 'string' }
  const tool = (name, fields, idempotent, execute) => ({
    name, description: name, idempotent, execute: async args => execute(args),
    inputSchema: { type: 'object', properties: Object.fromEntries(fields.map(f => [f, string])), required: fields }
  })
  return [
    tool('search', ['query'], true, ({ query }) => ({
      matches: Object.keys(files).filter(path => files[path].includes(query)).map(path => ({ path }))
    })),
    tool('read', ['path'], true, ({ path }) => ({ path, text: files[path], digest: digest(files[path]) })),
    tool('apply_patch', ['path', 'expected', 'before', 'after'], false, ({ path, expected, before, after }) => {
      if (digest(files[path]) !== expected || files[path].split(before).length !== 2) throw new Error('stale')
      files[path] = files[path].replace(before, () => after)
      return { path, digest: digest(files[path]) }
    })
  ]
}

const dir = mkdtempSync(join(tmpdir(), 'engine-bench-'))
process.env.FX_SESSIONS_DIR = join(dir, 'fx')
const model = { model: 'm', provider: { name: 'local', baseUrl: origin, models: { m: { contextWindow: 128000, supportsToolUse: true } } } }

const engines = {
  async 'libfx engine, no storage'() {
    const files = { ...source }
    const engine = await createFxEngine({ ...model, tools: tools(files), instructions: 'Fix the file.' })
    try { await engine.prompt(task).result } finally { await engine.close() }
    return files['units.json']
  },
  async 'libfx agent, local files'() {
    const files = { ...source }
    const agent = createFxAgent({ ...model, tools: tools(files), instructions: 'Fix the file.' })
    try {
      const { stopReason } = await agent.session().prompt(task).result
      assert.equal(stopReason, 'end_turn')
    } finally { await agent.close() }
    return files['units.json']
  }
}

let blood
let key = 0
function openBlood() {
  let files
  const provider = createProvider({
    id: 'openai-direct', apiKey: 'local', fetch: (_, init) => fetch(origin + '/chat/completions', init)
  })
  const sandbox = { id: 'e2b', create: async () => ({
    id: 'memory', async writeFiles(input) { files = { ...input } }, async readFile(path) { return files[path] },
    async run() { return { exitCode: files['units.json'] === fixed ? 0 : 1 } }, async close() {}
  }) }
  const host = createCloudHost({
    database: join(dir, 'blood-' + key + '.sqlite'),
    routes: [{ ...unitsRoute(provider, sandbox, 'm'), stream: true, finalOnly: true, modelCalls: 24 }]
  })
  return { host, client: createClient({ baseUrl: 'https://local.invalid/v1', fetch: host.fetch }) }
}
engines['Blood host, SQLite'] = async () => {
  const run = await blood.client.run(blood.host.specs[0], { idempotencyKey: 'bench-' + ++key })
  await blood.host.drain(run.id)
  const result = await run.result()
  assert.equal(result.outcome, 'succeeded', JSON.stringify(result))
  return result.patch.includes('+' + fixed.trim()) ? fixed : ''
}

const results = []
try {
  for (const searches of [2, 18]) {
    steps = script(searches)
    blood = openBlood()
    const times = Object.fromEntries(Object.keys(engines).map(name => [name, []]))
    for (let trial = -5; trial < samples; trial++) {
      // Rotate the order so no engine always runs first.
      const names = Object.keys(engines)
      for (let i = 0; i < names.length; i++) {
        const name = names[(i + trial + 5) % names.length]
        const before = requests
        const start = performance.now()
        const output = await engines[name]()
        const elapsed = performance.now() - start
        assert.equal(output, fixed, name)
        assert.equal(requests - before, steps.length + 1, name + ' model calls')
        if (trial >= 0) times[name].push(elapsed)
      }
    }
    blood.host.close()
    for (const [name, list] of Object.entries(times)) {
      list.sort((a, b) => a - b)
      const at = p => Number(list[Math.ceil(list.length * p) - 1].toFixed(2))
      results.push({ modelCalls: steps.length + 1, engine: name, samples, p50Ms: at(0.5), p95Ms: at(0.95) })
    }
  }
  const { version } = JSON.parse(readFileSync(new URL('./node_modules/libfx/package.json', import.meta.url)))
  console.log(JSON.stringify({
    platform: process.platform + '-' + process.arch, node: process.version, libfx: version, backend: await getBackendInfo(), results
  }, null, 2))
} finally {
  server.closeAllConnections()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
