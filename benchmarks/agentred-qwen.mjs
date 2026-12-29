// Paid, live comparison on Boat. One model and upstream, the same tasks and hidden
// checks, and no outbound network while an agent works. Every model call passes through
// this process, which counts it the same way for each engine and keeps the key.
//   node benchmarks/agentred-qwen.mjs --live <repetitions> <output.json> [engines] [fixtures]
// Set BOAT_KEY_FILE and OPENROUTER_KEY_FILE to files that hold the keys.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { createFxAgent } from 'libfx'
import { local } from 'libfx/durable-local'
import { SandboxAgent } from 'sandbox-agent'
import { createExternalHarness, createSandboxConnector } from '../external/index.mjs'
import { broker } from '../host/native.mjs'
import { snapshot } from '../host/workspace.mjs'
import { createClient, createCloudHost, createProvider, createSandboxDriver } from '../index.mjs'
import { HARNESS_TOOLS } from '../providers/index.mjs'
import { SYSTEM_PROMPT } from '../providers/schema.mjs'
import { fixtures } from './fixtures.mjs'
import { SANDBOX_AGENT_INSTALL_SCRIPT } from './node_modules/sandbox-agent/dist/chunk-7BNDCDDU.js'

const [flag, repetitions, output, engineList = 'all', fixtureList = 'all'] = process.argv.slice(2)
if (flag !== '--live' || !/^[1-5]$/.test(repetitions) || !output) {
  console.error('This incurs real charges. Use node benchmarks/agentred-qwen.mjs --live <1-5> <output.json> [engines] [fixtures]')
  process.exit(2)
}
const secret = name => readFileSync(process.env[name], 'utf8').trim()
const key = secret('OPENROUTER_KEY_FILE')
const boatKey = secret('BOAT_KEY_FILE')
const model = process.env.MODEL ?? 'qwen/qwen4-35b-a3b'
const upstream = process.env.UPSTREAM ?? 'io-net/fp8'
const REASONING_EFFORT = 'medium'
const MAX_CALLS = 24
const MAX_OUTPUT = 8192
const DENY = { mode: 'deny', inbound: 'boat-only' }
const dir = mkdtempSync(join(tmpdir(), 'boat-agentred-qwen-'))
const clean = text => String(text).replaceAll(key, '[key]').replaceAll(boatKey, '[boat key]')
const clock = () => { const start = performance.now(); return () => Math.round(performance.now() - start) }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`

// Track every VM created by this process so we destroy all of ours without touching
// VMs belonging to other sessions on the same Boat account.
const createdVms = new Set()

const rawSandbox = createSandboxDriver({ id: 'boat', tier: 'small', credentials: { apiKey: boatKey }, readyTimeoutMs: 180_000 })
const sandbox = {
  ...rawSandbox,
  async create(params) {
    const startBy = Date.now() + 600_000
    for (;;) {
      try {
        const guest = await rawSandbox.create({
          ...params,
          onAllocated(id) {
            createdVms.add(id)
            params.onAllocated?.(id)
          }
        })
        createdVms.add(guest.id)
        const origClose = guest.close.bind(guest)
        return Object.freeze({
          ...guest,
          async close() {
            const res = await origClose()
            createdVms.delete(guest.id)
            return res
          }
        })
      } catch (err) {
        const msg = String(err?.message ?? '')
        if ((err?.status === 429 || /HTTP 429|rate_limited/i.test(msg)) && Date.now() < startBy) {
          console.error(`[boat] rate limited on sandbox.create, waiting 15s...`)
          await pause(15_000)
          continue
        }
        throw err
      }
    }
  }
}

// ---- One meter for every engine ----

function decodeBody(body) {
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array || ArrayBuffer.isView(body)) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  return String(body)
}

function stripContentLength(headers) {
  if (!headers) return headers
  if (headers instanceof Headers) {
    const next = new Headers(headers)
    next.delete('content-length')
    return next
  }
  if (Array.isArray(headers)) {
    return headers.filter(([k]) => k.toLowerCase() !== 'content-length')
  }
  const next = {}
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== 'content-length') next[k] = v
  }
  return next
}

function createMeter() {
  const total = {
    calls: 0,
    reasoningVerifiedCalls: 0,
    input: 0,
    cached: 0,
    output: 0,
    reasoningTokens: 0,
    costUSD: 0,
    upstreams: new Set(),
    errors: []
  }
  const pending = []
  async function record(body, streamed) {
    const text = await new Response(body).text()
    const events = streamed
      ? text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)))
      : [JSON.parse(text)]
    for (const event of events) {
      if (event?.provider) total.upstreams.add(event.provider)
    }
    const usage = events.map(event => event.usage ?? event.response?.usage).findLast(Boolean)
    if (!usage) return total.errors.push('no usage')
    total.input += usage.prompt_tokens ?? usage.input_tokens ?? 0
    total.output += usage.completion_tokens ?? usage.output_tokens ?? 0
    total.cached += (usage.prompt_tokens_details ?? usage.input_tokens_details)?.cached_tokens ?? 0
    total.reasoningTokens += (usage.completion_tokens_details ?? usage.output_tokens_details)?.reasoning_tokens ?? 0
    total.costUSD += usage.cost ?? 0
  }
  return {
    async fetch(url, init = {}) {
      total.calls++
      let nextInit = init
      if (init?.body !== undefined && init?.body !== null) {
        const parsed = JSON.parse(decodeBody(init.body))
        const patched = {
          ...parsed,
          reasoning: { effort: REASONING_EFFORT },
          provider: { only: [upstream], allow_fallbacks: false }
        }
        const serialized = JSON.stringify(patched)
        const checkParsed = JSON.parse(serialized)
        if (
          checkParsed.reasoning?.effort === REASONING_EFFORT &&
          checkParsed.provider?.only?.[0] === upstream &&
          checkParsed.provider?.allow_fallbacks === false
        ) {
          total.reasoningVerifiedCalls++
        }
        nextInit = { ...init, headers: stripContentLength(init.headers), body: serialized }
      }
      const response = await fetch(url, nextInit)
      if (!response.ok) {
        const text = await response.text()
        total.errors.push(clean(`HTTP ${response.status} ${text}`).slice(0, 200))
        return new Response(text, { status: response.status, headers: { 'content-type': 'application/json' } })
      }
      const [forCaller, forMeter] = response.body.tee()
      pending.push(record(forMeter, response.headers.get('content-type')?.includes('event-stream'))
        .catch(error => total.errors.push(clean(error.message).slice(0, 100))))
      return new Response(forCaller, { status: 200, headers: { 'content-type': response.headers.get('content-type') } })
    },
    async done() {
      await Promise.all(pending)
      return {
        calls: total.calls,
        reasoningVerifiedCalls: total.reasoningVerifiedCalls,
        input: total.input,
        cached: total.cached,
        output: total.output,
        reasoningTokens: total.reasoningTokens,
        costUSD: Number(total.costUSD.toFixed(6)),
        upstreams: [...total.upstreams],
        errors: total.errors.length ? total.errors : undefined
      }
    }
  }
}

// ---- Boat, for the engines that need a running process ----

async function boatApi(method, path, body, { headers, timeoutMs = 60_000, raw } = {}) {
  const response = await fetch('https://boat.dev/api/v1' + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs), body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${boatKey}`, 'content-type': 'application/json', ...headers }
  })
  if (raw && response.ok) return response
  const json = await response.json().catch(() => ({}))
  if (!response.ok) {
    const err = new Error(`Boat ${method} ${path.replace(/bx_\w+/, 'id')} ${response.status} ${json.code ?? json.error ?? ''}`)
    err.status = response.status
    err.code = json.code ?? json.error
    err.retryAfterMs = Number.isFinite(json.retryAfterSeconds) ? json.retryAfterSeconds * 1000 : 15_000
    throw err
  }
  return json
}

async function boatVm(runId, network) {
  const startBy = Date.now() + 600_000
  let created
  while (!created) {
    try {
      created = await boatApi('POST', '/sandboxes', {
        type: 'small', ttlSeconds: 900, snapshots: false, noEnv: true, labels: { runId: runId.slice(0, 200) }, network
      })
    } catch (err) {
      if (err?.status === 429 && Date.now() < startBy) {
        const waitMs = Math.max(5_000, Math.min(60_000, err.retryAfterMs ?? 15_000))
        console.error(`[boat] rate limited on boatVm (${runId.slice(0, 24)}), waiting ${Math.round(waitMs / 1000)}s...`)
        await pause(waitMs)
        continue
      }
      throw err
    }
  }
  const { sandbox: { id } } = created
  createdVms.add(id)
  const vm = {
    id,
    async exec(command, { timeoutSeconds = 240, stdin } = {}) {
      return boatApi('POST', `/sandboxes/${id}/commands`, { command, timeoutSeconds, ...(stdin !== undefined && { stdin }) },
        { timeoutMs: (timeoutSeconds + 15) * 1000 })
    },
    async setNetwork(policy) {
      await boatApi('PUT', `/sandboxes/${id}/network`, policy)
      await vm.waitNetwork(policy)
    },
    async waitNetwork({ mode }) {
      for (let i = 0; i < 100; i++) {
        const { network: now } = await boatApi('GET', `/sandboxes/${id}/network`)
        if (now.mode === mode && (now.status === 'enforced' || mode === 'open')) return
        await pause(200)
      }
      throw new Error('Boat did not enforce the network policy')
    },
    destroy: async () => {
      try {
        await boatApi('DELETE', `/sandboxes/${id}`, undefined, { headers: { 'X-Ascii-Confirm-Delete': id } })
      } catch (err) {
        if (err?.status !== 404) throw err
      } finally {
        createdVms.delete(id)
      }
    }
  }
  try {
    for (let i = 0; ; i++) {
      const { sandbox: { state } } = await boatApi('GET', `/sandboxes/${id}`)
      if (['ready', 'idle', 'running'].includes(state)) break
      if (i > 150) throw new Error(`Boat VM is still ${state}`)
      await pause(300)
    }
    await vm.waitNetwork(network)
    return vm
  } catch (error) { await vm.destroy(); throw error }
}

// The guest contract of createSandboxConnector. A FIFO is the open stdin that Boat's
// command API lacks, and a streamed command is the stdout.
const boatGuests = (marks, { install, binary } = {}) => ({
  ...(binary && { binary }),
  async create({ runId }) {
    const elapsed = clock()
    const vm = await boatVm(runId, { mode: 'allow', allow: ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'], inbound: 'boat-only' })
    marks.bootMs = elapsed()
    const line = (cmd, args) => [cmd, ...args].map(quote).join(' ')
    if (install) {
      const done = await vm.exec(install)
      if (done.exitCode !== 0) { await vm.destroy(); throw new Error('Install failed: ' + done.stderr.slice(-200)) }
    }
    return {
      id: vm.id,
      async exec({ cmd, args }) {
        const { exitCode, stdout, stdoutTruncated } = await vm.exec(line(cmd, args))
        if (stdoutTruncated) throw new Error('Truncated output')
        return { exitCode, stdout }
      },
      async spawn({ cmd, args, env }) {
        marks.setupMs = elapsed()
        const fifo = `/tmp/in-${randomUUID()}`
        const response = await boatApi('POST', `/sandboxes/${vm.id}/commands`, {
          command: `mkfifo -m 600 ${fifo} && exec 3<>${fifo} && exec ${line(cmd, args)} <&3`, env, stream: true, timeoutSeconds: 600
        }, { raw: true, timeoutMs: 610_000 })
        return {
          write: data => vm.exec(`cat > ${fifo}`, { stdin: Buffer.from(data).toString(), timeoutSeconds: 30 }).then(done => {
            if (done.exitCode !== 0) throw new Error('Could not write to the guest')
          }),
          output: (async function * () {
            let buffer = ''
            const decoder = new TextDecoder()
            for await (const chunk of response.body) {
              buffer += decoder.decode(chunk, { stream: true })
              const lines = buffer.split('\n')
              buffer = lines.pop()
              for (const text of lines) {
                if (!text) continue
                const frame = JSON.parse(text)
                if (frame.type === 'stdout') yield frame.data
                if (frame.type === 'exit' || frame.type === 'error') return
              }
            }
          })()
        }
      },
      writeFiles: files => Promise.all(Object.entries(files).map(async ([path, content]) => {
        const done = await vm.exec(`mkdir -p "$(dirname ${quote(path)})" && cat > ${quote(path)}`, { stdin: content })
        if (done.exitCode !== 0) throw new Error('Could not write a file')
      })),
      async lockNetwork() { await vm.setNetwork(DENY); return true },
      destroy: () => vm.destroy()
    }
  }
})

// ---- ONeg, with its own harness or an external one ----

async function oneg(fixture, meter, external) {
  // The host's resolver has no row for these on Boat with OpenRouter, so they run without it.
  if (external) {
    const marks = {}
    const connect = createSandboxConnector({
      sandbox: boatGuests(marks, external), harness: external.id, provider: 'openrouter', upstream, apiKey: key, model,
      maxOutputTokens: MAX_OUTPUT, fetch: meter.fetch
    })
    const harness = createExternalHarness({ id: external.id, connect, wallMs: 290_000 })
    const elapsed = clock()
    try {
      const { files } = await harness.run({
        runId: randomUUID(), task: fixture.task, model, provider: { id: 'openrouter', upstream }, files: fixture.files,
        writable: fixture.writable, maxCalls: MAX_CALLS
      })
      marks.agentDoneMs = elapsed()
      const checkClock = clock()
      const passed = await check(fixture, files)
      marks.checkMs = checkClock()
      return { passed, totalMs: elapsed(), ...marks }
    } catch (error) { return { passed: false, totalMs: elapsed(), ...marks, note: clean(`${error.code}: ${error.message}`) } }
  }
  let bootMs = 0
  let vmsCreated = 0
  const meteredSandbox = {
    ...sandbox,
    async create(params) {
      const t = clock()
      const guest = await sandbox.create(params)
      bootMs += t()
      vmsCreated++
      return guest
    }
  }
  const host = createCloudHost({ database: join(dir, randomUUID() + '.sqlite'), routes: [{
    revision: 'boat-agentred', repository: 'benchmarks/' + fixture.id, files: fixture.files,
    writable: fixture.writable, task: fixture.task, recipe: fixture.recipe, model, sandbox: meteredSandbox,
    provider: createProvider({ id: 'openrouter', upstream, apiKey: key, timeoutMs: 120000, fetch: meter.fetch }),
    modelCalls: MAX_CALLS, maxOutputTokens: MAX_OUTPUT, wallSeconds: 300,
    stream: true, finalOnly: true, parallelReads: true, writeFile: true, glob: true, lineReads: true,
    optionalPatchDigest: true, multiTool: true, recoverableErrors: true, maxRepairRounds: 1,
    exec: { allow: ['node'] }, rateLimitRetries: 3
  }] })
  try {
    const elapsed = clock()
    const client = createClient({ baseUrl: 'https://embedded.invalid/v1', fetch: host.fetch })
    const run = await client.run(host.specs[0], { idempotencyKey: randomUUID() })
    await host.drain(run.id)
    const totalMs = elapsed()
    const result = await run.result()
    const events = await Array.fromAsync(run.events())
    const verifications = events.filter(event => event.kind === 'verification.finished').length
    return {
      passed: result.outcome === 'succeeded',
      totalMs,
      bootMs,
      vmsCreated,
      repairRounds: Math.max(0, verifications - 1),
      cleanup: result.cleanup,
      tools: events.filter(event => event.kind === 'tool.finished').length || undefined,
      note: result.outcome === 'succeeded' ? undefined : `${result.outcome} ${result.reason}`
    }
  } finally { host.close() }
}

// ---- Vercel libfx: its loop runs here, with our tools and prompt ----

async function check(fixture, files) {
  const guest = await sandbox.create({ runId: 'check_' + randomUUID(), timeoutMs: 120000 })
  try {
    await guest.writeFiles(files)
    return (await guest.run({ ...fixture.recipe, timeoutMs: 60000 })).exitCode === 0
  } finally { await guest.close() }
}

async function libfx(fixture, meter) {
  const files = { ...fixture.files }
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
    provider: { name: 'router', baseUrl: 'https://openrouter.ai/api/v1', models: { [model]: { contextWindow: 262144, maxOutputTokens: MAX_OUTPUT, supportsToolUse: true } } },
    credentials: async () => ({ apiKey: key }),
    fetch(url, init) {
      const body = JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body))
      return meter.fetch(url, { ...init, body: JSON.stringify({ ...body, provider: { only: [upstream], allow_fallbacks: false } }) })
    }
  })
  let turn
  try { turn = await agent.session().prompt(fixture.task, { signal: AbortSignal.timeout(280_000) }).result } finally { await agent.close() }
  const agentDoneMs = elapsed()
  const checkClock = clock()
  const passed = await check(fixture, files)
  const checkMs = checkClock()
  return {
    passed,
    totalMs: elapsed(),
    bootMs: 0,
    setupMs: 0,
    agentDoneMs,
    checkMs,
    note: turn.stopReason === 'end_turn' ? undefined : clean(`${turn.stopReason} ${turn.error?.message ?? ''}`)
  }
}

// ---- Rivet Sandbox Agent with OpenCode ----
// It has no Boat adapter. SSH carries its API to this process and its model calls to a
// proxy here, so the VM needs neither the key nor a network, as for the other engines.

async function modelProxy(meter) {
  const server = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks))
      if (request.method !== 'POST' || !request.url.endsWith('/chat/completions') || body.model !== model) {
        response.writeHead(403).end()
        return
      }
      const answer = await meter.fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, max_tokens: MAX_OUTPUT, provider: { only: [upstream], allow_fallbacks: false } })
      })
      response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') })
      Readable.fromWeb(answer.body).pipe(response)
    } catch { response.destroy() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, close: () => { server.closeAllConnections(); server.close() } }
}

async function freePort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function rivet(fixture, meter) {
  const elapsed = clock()
  const access = randomBytes(24).toString('hex')
  const id = randomUUID()
  const cwd = '/home/user/work'
  const proxy = await modelProxy(meter)
  const port = await freePort()
  const config = {
    autoupdate: false, share: 'disabled', enabled_providers: ['openrouter'], permission: 'allow',
    model: 'openrouter/' + model, small_model: 'openrouter/' + model, agent: { title: { disable: true } },
    provider: { openrouter: { options: { apiKey: 'added-by-proxy', baseURL: 'http://127.0.0.1:43118/api/v1' }, models: { [model]: {
      name: model, tool_call: true, limit: { context: 262144, output: MAX_OUTPUT }
    } } } }
  }
  let vm
  let ssh
  let bootMs
  const run = async (command, options) => {
    const done = await vm.exec(command, options)
    if (done.exitCode !== 0) throw new Error(`Guest command failed: ${(done.stderr || done.stdout).slice(-200)}`)
    return done.stdout
  }
  const provider = {
    name: 'boat', defaultCwd: cwd,
    async create() {
      const bootClock = clock()
      vm = await boatVm('rivet_' + id, { mode: 'open', inbound: 'open' })
      bootMs = bootClock()
      await Promise.all([
        run(`curl -fsSL ${SANDBOX_AGENT_INSTALL_SCRIPT} | sh && sandbox-agent install-agent opencode`),
        ...Object.entries(fixture.files).map(([path, text]) => run(`mkdir -p ${cwd} && cat > ${quote(cwd + '/' + path)}`, { stdin: text }))
      ])
      const identity = join(dir, 'ssh-' + id)
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'bench', '-f', identity])
      const { hostKey, machineIp, sshEndpoint } = await boatApi('POST', `/sandboxes/${vm.id}/sshkey`, { key: readFileSync(identity + '.pub', 'utf8').trim() })
      writeFileSync(identity + '.hosts', `${vm.id} ${hostKey}\n`)
      await vm.setNetwork({ mode: 'deny', inbound: 'open' })
      const at = sshEndpoint?.lastIndexOf(':')
      const [host, sshPort] = sshEndpoint ? [sshEndpoint.slice(0, at), sshEndpoint.slice(at + 1)] : [machineIp, '22']
      ssh = spawn('ssh', ['-N', '-i', identity, '-p', sshPort, '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', `UserKnownHostsFile=${identity}.hosts`, '-o', `HostKeyAlias=${vm.id}`, '-o', 'ExitOnForwardFailure=yes', '-F', '/dev/null',
        '-L', `127.0.0.1:${port}:127.0.0.1:3000`, '-R', `127.0.0.1:43118:127.0.0.1:${proxy.port}`, `user@${host}`], { stdio: ['ignore', 'ignore', 'pipe'] })
      ssh.stderr.on('data', data => { ssh.log = (ssh.log ?? '') + data })
      await boatApi('POST', `/sandboxes/${vm.id}/commands`, {
        command: `cd ${cwd} && exec sandbox-agent server --token ${access} --host 127.0.0.1 --port 3000`, detached: true,
        env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1' }
      })
      for (let i = 0; ; i++) {
        if (await fetch(`http://127.0.0.1:${port}/v1/health`, { headers: { authorization: `Bearer ${access}` } }).then(r => r.ok, () => false)) break
        if (i > 60 || ssh.exitCode !== null) throw new Error('Tunnel failed ' + (ssh.log ?? '').slice(-200))
        await pause(250)
      }
      return vm.id
    },
    async destroy() {},
    async getUrl() { return `http://127.0.0.1:${port}` }
  }
  try {
    const signal = AbortSignal.timeout(280_000)
    const client = await SandboxAgent.start({ sandbox: provider, token: access, signal })
    const setupMs = elapsed()
    const session = await client.createSession({ agent: 'opencode', cwd })
    session.onPermissionRequest(request => session.respondPermission(request.id, 'always'))
    const { stopReason } = await Promise.race([
      session.prompt([{ type: 'text', text: fixture.task }]),
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('Run deadline exceeded'))))
    ])
    const agentDoneMs = elapsed()
    const files = Object.fromEntries(await Promise.all(Object.keys(fixture.files).map(async path => [path, await run(`cat ${quote(cwd + '/' + path)}`)])))
    const changed = Object.keys(files).filter(path => !fixture.writable.includes(path) && files[path] !== fixture.files[path])
    await client.dispose().catch(() => {})
    await vm.destroy()
    vm = undefined
    const checkClock = clock()
    const passed = await check(fixture, files) && !changed.length
    const checkMs = checkClock()
    const row = {
      passed,
      bootMs,
      setupMs,
      agentDoneMs,
      checkMs,
      note: changed.length ? 'changed ' + changed : stopReason === 'end_turn' ? undefined : stopReason
    }
    return { ...row, totalMs: elapsed() }
  } finally {
    ssh?.kill()
    proxy.close()
    await vm?.destroy()
  }
}

// Not here: Codex refuses a model outside its catalog, and CritiqueCode needs tests it
// can run, while these tasks keep their check hidden.
const npmCli = (id, name, version) => (fixture, meter) => oneg(fixture, meter, {
  id, binary: `/home/user/cli/node_modules/.bin/${id}`,
  install: `npm install --prefix /home/user/cli --ignore-scripts --no-audit --no-fund --loglevel=error ${name}@${version}`
})
const engines = {
  agentred: (fixture, meter) => oneg(fixture, meter),
  opencode: (fixture, meter) => oneg(fixture, meter, { id: 'opencode' }),
  aider: (fixture, meter) => oneg(fixture, meter, {
    id: 'aider', binary: '/home/user/aider/bin/aider',
    install: 'python3 -m venv /home/user/aider && /home/user/aider/bin/pip -q install aider-chat==0.86.2'
  }),
  pi: npmCli('pi', '@earendil-works/pi-coding-agent', '1.12.0'),
  openclaw: npmCli('openclaw', 'openclaw', '2026.12.23'),
  libfx, rivet
}
const chosen = engineList === 'all' ? Object.keys(engines) : engineList.split(',')
const tasks = fixtures.filter(({ id }) => fixtureList === 'all' || fixtureList.split(',').includes(id))
const trials = []
const save = () => {
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(output, JSON.stringify({
    date: new Date().toISOString(),
    model,
    upstream,
    reasoningEffort: REASONING_EFFORT,
    sandbox: 'boat small (2 vCPU, 4 GB)',
    node: process.version,
    trials
  }, null, 2) + '\n')
}

// Every engine starts at most two VMs. Without room for a whole block, the plan's start
// limit would fail some engines and not others.
async function waitForStarts() {
  const needed = chosen.length * 2
  for (;;) {
    const { starts } = await boatApi('GET', '/limits')
    if (starts.unlimited || (starts.minute.remaining >= needed && starts.hour.remaining >= needed)) return
    if (starts.day.remaining < needed) throw new Error(`No Boat starts left today (remaining=${starts.day.remaining}, needed=${needed})`)
    console.error(`[boat] waiting for starts (needed=${needed}, min=${starts.minute.remaining}, hr=${starts.hour.remaining}, day=${starts.day.remaining})`)
    await pause(20_000)
  }
}

async function trial(name, fixture, repetition) {
  const meter = createMeter()
  const elapsed = clock()
  let row
  try { row = await engines[name](fixture, meter) } catch (error) {
    row = { passed: false, totalMs: elapsed(), note: clean(`error ${error?.message ?? error}`).slice(0, 300) }
  }
  row = { engine: name, fixture: fixture.id, repetition, ...row, ...await meter.done() }
  trials.push(row)
  console.log(JSON.stringify(row))
}

try {
  // Engines start together within a block, so they share model conditions.
  for (let repetition = 1; repetition <= Number(repetitions); repetition++) {
    for (const fixture of tasks) {
      await waitForStarts()
      await Promise.all(chosen.map(name => trial(name, fixture, repetition)))
      save()
    }
  }
} finally {
  save()
  // Clean up any VMs created by this process that were not already destroyed.
  for (const id of [...createdVms]) {
    try {
      await boatApi('DELETE', `/sandboxes/${id}`, undefined, { headers: { 'X-Ascii-Confirm-Delete': id } })
      createdVms.delete(id)
    } catch (err) {
      if (err?.status === 404) createdVms.delete(id)
      else console.error(`[boat] failed to clean up VM ${id}: ${err?.message ?? err}`)
    }
  }
  rmSync(dir, { recursive: true, force: true })
  console.log('uncleaned own VMs:', [...createdVms])
  console.log('active VMs', JSON.stringify(await sandbox.listActive()))
}
