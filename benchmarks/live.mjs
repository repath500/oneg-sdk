// Paid, live comparison. The same model, upstream, tasks and hidden checks run
// through three SDKs. A run ends once its check has finished and its VM is gone.
//   node benchmarks/live.mjs --live <repetitions> <output.json> [fixture] [engine]
// Set AGENT_MODEL_KEY, VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID.
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Sandbox } from '@vercel/sandbox'
import { createFxAgent } from 'libfx'
import { local } from 'libfx/durable-local'
import { SandboxAgent } from 'sandbox-agent'
import { createClient, createCloudHost, createProvider, createSandboxDriver } from '../index.mjs'
import { broker } from '../host/native.mjs'
import { snapshot } from '../host/workspace.mjs'
import { HARNESS_TOOLS } from '../providers/index.mjs'
import { SYSTEM_PROMPT } from '../providers/schema.mjs'
import { SANDBOX_AGENT_INSTALL_SCRIPT } from './node_modules/sandbox-agent/dist/chunk-7BNDCDDU.js'
import { fixtures } from './fixtures.mjs'

const [flag, repetitions, output, only, onlyEngine = 'all'] = process.argv.slice(2)
if (flag !== '--live' || !/^[1-5]$/.test(repetitions) || !output ||
    !['all', 'blood', 'boat', 'rivet', 'libfx'].includes(onlyEngine)) {
  console.error('This incurs real charges. Use node benchmarks/live.mjs --live <1-5> <output.json> [fixture] [blood|boat|rivet|libfx|all]')
  process.exit(2)
}
const { AGENT_MODEL_KEY: key, VERCEL_TOKEN: token, VERCEL_TEAM_ID: teamId, VERCEL_PROJECT_ID: projectId, BOAT_API_KEY: boatKey } = process.env
const model = 'tencent/hy4.1-flash'
const upstream = 'tencent'
// Undiscounted US dollars per million tokens. Cache discounts are ignored.
const price = { input: 0.07, output: 0.281 }
const vercel = { token, teamId, projectId }
const dir = mkdtempSync(join(tmpdir(), 'sdk-live-'))
const clock = () => { const start = performance.now(); return () => Math.round(performance.now() - start) }
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'"
const sandbox = createSandboxDriver({ id: 'vercel', tier: 'small', credentials: vercel })
const boatSandbox = boatKey ? createSandboxDriver({ id: 'boat', tier: 'small', credentials: { apiKey: boatKey } }) : null

async function runAgentRed(fixture, driver, revision) {
  const host = createCloudHost({ database: join(dir, randomUUID() + '.sqlite'), routes: [{
    revision, repository: 'benchmarks/' + fixture.id, files: fixture.files, writable: fixture.writable,
    task: fixture.task, recipe: fixture.recipe, model, sandbox: driver, stream: true, finalOnly: true,
    parallelReads: true, writeFile: true, glob: true, lineReads: true, optionalPatchDigest: true,
    multiTool: true, recoverableErrors: true, maxRepairRounds: 1, exec: { allow: ['node'] },
    provider: createProvider({ id: 'openrouter', upstream, apiKey: key, timeoutMs: 120000 }),
    modelCalls: 24, maxOutputTokens: 8192, wallSeconds: 300, rateLimitRetries: 3
  }] })
  try {
    const elapsed = clock()
    const client = createClient({ baseUrl: 'https://embedded.invalid/v1', fetch: host.fetch })
    const run = await client.run(host.specs[0], { idempotencyKey: randomUUID() })
    await host.drain(run.id)
    const totalMs = elapsed()
    const result = await run.result()
    const events = await Array.fromAsync(run.events())
    const at = kind => Date.parse(events.findLast(event => event.kind === kind)?.recordedAt)
    const tools = events.filter(event => event.kind === 'tool.finished').map(event => event.data.name)
    const rejectedTools = events.filter(event => event.kind === 'tool.rejected').map(event => ({ code: event.data.code, callId: event.data.callId }))
    const verifyEndIdx = events.findLastIndex(event => event.kind === 'verification.finished')
    const verifyStartIdx = verifyEndIdx >= 0
      ? events.findLastIndex((event, index) => index < verifyEndIdx && event.kind === 'operation.started')
      : -1
    const verifyMs = verifyStartIdx >= 0
      ? Date.parse(events[verifyEndIdx].recordedAt) - Date.parse(events[verifyStartIdx].recordedAt)
      : undefined
    return {
      passed: result.outcome === 'succeeded', totalMs, agentMs: at('model.completed') - at('attempt.started'), verifyMs,
      calls: result.usage.modelCalls, input: result.usage.inputTokens,
      cachedInput: result.usage.cachedInputTokens ?? 0, output: result.usage.outputTokens,
      tools, rejectedTools, cleanup: result.cleanup,
      note: result.outcome === 'succeeded' ? undefined : result.outcome + ' ' + result.reason
    }
  } finally { host.close() }
}

const blood = fixture => runAgentRed(fixture, sandbox, 'oneg-vercel-v2')
const boat = fixture => {
  if (!boatSandbox) throw new Error('BOAT_API_KEY is required for boat engine')
  return runAgentRed(fixture, boatSandbox, 'oneg-boat-v2')
}

async function libfx(fixture) {
  const files = { ...fixture.files }
  let calls = 0
  // Same schemas and the same tool code as our harness, so only the loop differs.
  const tools = HARNESS_TOOLS.filter(tool => tool.function.name !== 'run_recipe').map(({ function: tool }) => ({
    name: tool.name, description: tool.description, inputSchema: tool.parameters, idempotent: tool.name !== 'apply_patch',
    async execute(args) {
      const result = broker(snapshot(files, fixture.writable), { name: tool.name, args: JSON.stringify(args) })
      if (result.kind === 'edit') { files[result.path] = result.text; return { path: result.path } }
      return result.kind === 'result' ? result.output : JSON.stringify({ error: result.code, message: result.message })
    }
  }))
  const elapsed = clock()
  const agent = createFxAgent({
    model, tools, instructions: SYSTEM_PROMPT, durability: local({ dir: join(dir, randomUUID()) }),
    provider: { name: 'router', baseUrl: 'https://openrouter.ai/api/v1', models: { [model]: { contextWindow: 262144, maxOutputTokens: 8192, supportsToolUse: true } } },
    credentials: async () => ({ apiKey: key }),
    fetch(url, init) {
      calls++
      const body = JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body))
      return fetch(url, { ...init, body: JSON.stringify({ ...body, provider: { only: [upstream], allow_fallbacks: false } }) })
    }
  })
  let turn
  try { turn = await agent.session().prompt(fixture.task).result } finally { await agent.close() }
  const agentMs = elapsed()
  const guest = await sandbox.create({ runId: 'libfx_' + randomUUID(), timeoutMs: 120000 })
  let exitCode
  try {
    await guest.writeFiles(files)
    exitCode = (await guest.run({ ...fixture.recipe, timeoutMs: 60000 })).exitCode
  } finally { await guest.close() }
  return {
    passed: exitCode === 0, totalMs: elapsed(), agentMs, calls, usage: turn.usage,
    input: turn.usage?.inputTokens, output: turn.usage?.outputTokens,
    note: turn.stopReason === 'end_turn' ? undefined : turn.stopReason + ' ' + (turn.error?.message ?? '')
  }
}

const config = {
  autoupdate: false, share: 'disabled', enabled_providers: ['openrouter'],
  model: 'openrouter/' + model, small_model: 'openrouter/' + model, permission: 'allow',
  agent: { title: { disable: true } },
  provider: { openrouter: { options: { apiKey: 'added-by-proxy' }, models: { [model]: {
    name: model, tool_call: true, limit: { context: 262144, output: 8192 },
    options: { provider: { only: [upstream], allow_fallbacks: false } }
  } } } }
}

// The published adapter reads sandbox.sandboxId, which the current Vercel SDK
// does not have. This does the same steps, adds a server token, and keeps the
// model key out of the guest. Network access is limited to the model endpoint.
async function rivet(fixture) {
  const elapsed = clock()
  const access = randomBytes(24).toString('hex')
  const cwd = '/vercel/work'
  let vm
  const run = async (command, env = {}) => {
    const done = await vm.runCommand({ cmd: 'sh', args: ['-c', command], cwd: '/vercel', env })
    return { exitCode: done.exitCode, stdout: await done.stdout(), stderr: await done.stderr() }
  }
  const provider = {
    name: 'vercel', defaultCwd: cwd,
    async create() {
      vm = await Sandbox.create({ ...vercel, timeout: 280000, persistent: false, ports: [3000], resources: { vcpus: 2 } })
      const install = run(`curl -fsSL ${SANDBOX_AGENT_INSTALL_SCRIPT} | sh && sandbox-agent install-agent opencode`)
      const write = vm.writeFiles(Object.entries(fixture.files).map(([path, text]) => ({ path: cwd + '/' + path, content: Buffer.from(text) })))
      const [installed] = await Promise.all([install, write])
      if (installed.exitCode !== 0) throw new Error('install failed ' + installed.stderr.slice(-300))
      await vm.update({ networkPolicy: { allow: { 'openrouter.ai': [
        { match: { path: { exact: '/api/v1/chat/completions' }, method: ['POST'] }, transform: [{ headers: { authorization: 'Bearer ' + key } }] },
        { response: { statusCode: 403 } }
      ] } } })
      await vm.runCommand({
        cmd: 'sandbox-agent', args: ['server', '--token', access, '--host', '0.0.0.0', '--port', '3000'], cwd, detached: true,
        env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1' }
      })
      return vm.name
    },
    async destroy() { await vm.delete({ deleteOrphanSnapshots: true }) },
    async getUrl() { return vm.domain(3000) }
  }
  let result
  try {
    const client = await SandboxAgent.start({ sandbox: provider, token: access, signal: AbortSignal.timeout(240000) })
    const setupMs = elapsed()
    const session = await client.createSession({ agent: 'opencode', cwd })
    session.onPermissionRequest(request => session.respondPermission(request.id, 'always'))
    const { stopReason } = await session.prompt([{ type: 'text', text: fixture.task }])
    const agentMs = elapsed() - setupMs
    const names = Object.keys(fixture.files)
    const checked = await vm.runCommand({ ...fixture.recipe, cwd })
    result = { passed: checked.exitCode === 0, setupMs, agentMs, note: stopReason === 'end_turn' ? undefined : stopReason }
    // Bookkeeping below is outside the measured time.
    result.totalMs = elapsed()
    for (const path of names) {
      const text = (await vm.readFileToBuffer({ path: cwd + '/' + path }))?.toString()
      if (!fixture.writable.includes(path) && text !== fixture.files[path]) { result.passed = false; result.note = 'changed ' + path }
    }
    const exported = await run(`cd ${cwd} && opencode export ${quote(session.agentSessionId)} 2>/dev/null`)
    const messages = JSON.parse(exported.stdout).messages.map(({ info, parts }) => ({ info, parts })).filter(m => m.info.role === 'assistant')
    result.calls = messages.length
    result.input = messages.reduce((n, { info: { tokens: t } }) => n + t.input + t.cache.read + t.cache.write, 0)
    result.output = messages.reduce((n, { info: { tokens: t } }) => n + t.output + t.reasoning, 0)
    result.tools = messages.flatMap(m => m.parts.filter(p => p.type === 'tool').map(p => p.tool))
    result.reported = messages[0]?.info.modelID
    await client.dispose()
  } finally {
    if (vm) {
      const closing = clock()
      await vm.delete({ deleteOrphanSnapshots: true })
      if (result) result.totalMs += closing()
    }
  }
  return result
}

const engines = boatSandbox ? { blood, boat, libfx, rivet } : { blood, libfx, rivet }
const trials = []
async function trial(name, fixture, repetition) {
  let row
  try { row = await engines[name](fixture) } catch (error) {
    let msg = 'error ' + (error?.message ?? error)
    if (key) msg = msg.replaceAll(key, '[key]')
    if (boatKey) msg = msg.replaceAll(boatKey, '[boat_key]')
    row = { passed: false, note: msg.slice(0, 300) }
  }
  if (row.input !== undefined) row.costUSD = Number(((row.input * price.input + row.output * price.output) / 1e6).toFixed(6))
  trials.push({ engine: name, fixture: fixture.id, repetition, ...row })
  console.log(name.padEnd(6), fixture.id.padEnd(6), repetition, JSON.stringify(row))
}
try {
  // Engines start together within a block, so they share model conditions.
  for (let repetition = 1; repetition <= Number(repetitions); repetition++) {
    for (const fixture of fixtures) {
      if (only && fixture.id !== only) continue
      const selectedEngines = onlyEngine === 'all' ? Object.keys(engines) : [onlyEngine]
      await Promise.all(selectedEngines.map(name => trial(name, fixture, repetition)))
    }
  }
} finally {
  writeFileSync(output, JSON.stringify({ date: new Date().toISOString(), model, upstream, price, node: process.version, trials }, null, 2) + '\n')
  rmSync(dir, { recursive: true, force: true })
}
