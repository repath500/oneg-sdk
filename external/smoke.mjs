// Drives a real, already unpacked CLI binary against a scripted loopback relay.
// Nothing here is billable and no account is used. NOT an isolation example: the
// binary runs on this machine, and only the model output is synthetic. See README.md.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createExternalHarness, guestConfig, TESTED_VERSIONS } from './index.mjs'

const [id, binary] = process.argv.slice(2)
if (!Object.hasOwn(TESTED_VERSIONS, id ?? '') || !binary) {
  console.error('Usage: node smoke.mjs <opencode|codex> <path-to-binary>')
  process.exit(2)
}
const model = process.env.SMOKE_MODEL ?? (id === 'codex' ? 'gpt-5.5' : 'synthetic-model')
const source = { 'units.json': '{"hour":60}\n', 'NOTES.md': 'An hour is 3600 seconds.\n' }

function chatReply(body, cwd) {
  const chunk = (delta, finish = null) => ({
    id: 'c', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }]
  })
  const usage = { ...chunk({}), choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }
  if (body.messages.some(message => message.role === 'tool')) {
    return [chunk({ role: 'assistant', content: 'Done.' }), chunk({}, 'stop'), usage]
  }
  const args = JSON.stringify({ filePath: join(cwd, 'units.json'), oldString: '60', newString: '3600' })
  return [chunk({
    role: 'assistant', tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'edit', arguments: args } }]
  }), chunk({}, 'tool_calls'), usage]
}

function responsesReply(body) {
  const patch = '*** Begin Patch\n*** Update File: units.json\n@@\n-{"hour":60}\n+{"hour":3600}\n*** End Patch\n'
  const codeMode = body.input.some(entry => entry.type === 'additional_tools')
  const call = codeMode
    ? { name: 'exec', input: `text(await tools.apply_patch(${JSON.stringify(patch)}))` }
    : { name: 'apply_patch', input: patch }
  const item = body.input.some(entry => entry.type.endsWith('_output'))
    ? { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: 'Done.' }] }
    : { type: 'custom_tool_call', id: 'i1', call_id: 'c1', ...call }
  const usage = {
    input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12
  }
  return [
    { type: 'response.created', response: { id: 'r1' } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r1', usage } }
  ]
}

const observed = { tools: new Set(), rejected: new Set() }
const expectedTools = {
  opencode: ['edit', 'glob', 'grep', 'read', 'write'],
  // exec is Codex code mode: a bare V8 isolate that can call apply_patch. It is not a shell.
  codex: ['apply_patch', 'tool_search', 'exec', 'wait']
}

function recordTools(tools = []) {
  for (const tool of tools) {
    if (tool.type === 'namespace') recordTools(tool.tools)
    else observed.tools.add(tool.name ?? tool.function?.name ?? tool.type)
  }
}

async function connect({ runId, provider, maxCalls, writable, onFirstCall, hang }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'external-smoke-')))
  const cwd = join(root, 'work')
  const home = join(root, 'home')
  await mkdir(cwd)
  await mkdir(home)
  await mkdir(join(root, 'tmp'))
  const token = randomBytes(24).toString('hex')
  const sessionId = randomUUID()
  const ledger = { modelCalls: 0, deniedCalls: 0, inputTokens: 0, outputTokens: 0 }
  const path = id === 'codex' ? '/v1/responses' : '/v1/chat/completions'
  const relay = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const deny = status => response.writeHead(status, { 'content-type': 'application/json' }).end('{"error":{"message":"denied"}}')
    if (request.headers.authorization !== `Bearer ${token}` || request.method !== 'POST' || request.url !== path) {
      observed.rejected.add(`${request.method} ${request.url}`)
      return deny(403)
    }
    const body = JSON.parse(raw)
    if (body.model !== model) return deny(403)
    if (ledger.modelCalls >= maxCalls) { ledger.deniedCalls++; return deny(403) }
    ledger.modelCalls++
    recordTools(body.tools)
    // Newer Codex catalog models get their tools as an input item instead.
    if (id === 'codex') for (const item of body.input) recordTools(item.type === 'additional_tools' ? item.tools : [])
    onFirstCall?.()
    if (hang) return
    ledger.inputTokens += 10
    ledger.outputTokens += 2
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of id === 'codex' ? responsesReply(body) : chatReply(body, cwd)) {
      if (event.type) response.write(`event: ${event.type}\n`)
      response.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    response.end(id === 'codex' ? '' : 'data: [DONE]\n\n')
  })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const config = guestConfig({
    id, model, writable, home, cwd, baseUrl: `http://127.0.0.1:${relay.address().port}/v1`
  })
  for (const [file, contents] of Object.entries(config.files)) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, contents)
  }
  const child = spawn(resolve(binary), config.args, {
    cwd, detached: true, stdio: ['pipe', 'pipe', process.env.SMOKE_DEBUG ? 'inherit' : 'ignore'],
    env: { PATH: '/usr/bin:/bin', TMPDIR: join(root, 'tmp'), ...config.env, MODEL_RELAY_TOKEN: token }
  })
  const exited = new Promise(done => { child.once('exit', done); child.once('error', done) })
  child.stdin.on('error', () => {})
  return {
    id: sessionId,
    // A test double's claim. Loopback plus a scripted model stand in for a real guest.
    policy: {
      runId, sessionId, harness: id, model, provider: provider.id, upstream: provider.upstream, maxCalls,
      enforcement: 'broker', isolation: 'sandbox', network: 'broker-only', credentials: 'run-scoped', shell: 'disabled'
    },
    transport: {
      output: child.stdout,
      write: data => new Promise((done, reject) => child.stdin.write(data, error => error ? reject(error) : done())),
      async stop() {
        try { process.kill(-child.pid, 'SIGKILL') } catch {}
        await exited
      }
    },
    workspace: {
      cwd,
      async write(files) { for (const [file, contents] of Object.entries(files)) await writeFile(join(cwd, file), contents) },
      async snapshot() {
        const entries = await readdir(cwd, { withFileTypes: true })
        return Object.fromEntries(await Promise.all(entries.map(async entry =>
          [entry.name, entry.isFile() ? await readFile(join(cwd, entry.name), 'utf8') : null])))
      }
    },
    async receipt() {
      return {
        ...ledger, final: true, runId, sessionId, provider: provider.id, upstream: provider.upstream,
        requestedModel: model, reportedModels: ledger.modelCalls ? [model] : [], maxCalls
      }
    },
    async close() {
      relay.closeAllConnections()
      await new Promise(done => relay.close(done))
      await rm(root, { recursive: true, force: true })
      return { cleanup: 'confirmed' }
    }
  }
}

const start = (extra = {}, input = {}) => createExternalHarness({
  id, wallMs: 45_000, connect: request => connect({ ...request, ...extra })
}).run({
  runId: randomUUID(), task: 'Set the number of seconds in an hour.', model, provider: { id: 'synthetic' },
  files: source, writable: ['units.json'], maxCalls: 4, ...input
})

const controller = new AbortController()
const results = await Promise.allSettled([
  start().then(result => {
    assert.deepEqual(result, {
      files: { ...source, 'units.json': '{"hour":3600}\n' },
      usage: { modelCalls: 2, inputTokens: 20, outputTokens: 4 }, model
    })
  }),
  assert.rejects(start({}, { maxCalls: 1 }), { code: 'budget_exhausted', cleanup: 'confirmed' }),
  assert.rejects(start({ hang: true, onFirstCall: () => controller.abort() }, { signal: controller.signal }),
    { code: 'cancelled', cleanup: 'confirmed' })
])
const names = ['edit', 'call limit', 'cancel']
results.forEach(({ status, reason }, i) => console.log(`${status === 'fulfilled' ? 'ok' : 'FAILED'} ${id} ${names[i]}`, reason ?? ''))
console.log('tools offered to the model:', [...observed.tools].sort().join(', '))
const unexpected = [...observed.tools].filter(name => !expectedTools[id].includes(name))
if (unexpected.length) {
  console.log('FAILED unexpected tools:', unexpected.join(', '))
  process.exitCode = 1
}
if (observed.rejected.size) console.log('other relay requests rejected:', [...observed.rejected].join(', '))
if (results.some(({ status }) => status === 'rejected')) process.exitCode = 1
