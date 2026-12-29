// Paid, live. ONeg vs two sandbox SDKs, with the sandbox, agent CLI, model and upstream held fixed.
//   BOAT_KEY_FILE=… OPENROUTER_KEY_FILE=… node bench.mjs <hermes-vercel|fx-boat> <reps> <out.json> [arms] [fixtures]
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createCustomHarness, createExternalHarness, createSandboxConnector, hermes } from '../../external/index.mjs'
import { fixtures } from '../fixtures.mjs'

const [setName, reps, output, armList = 'oneg,computesdk,sandbox-sdk', fixtureList = 'all'] = process.argv.slice(2)
const read = path => readFileSync(path, 'utf8').trim()
const key = read(process.env.OPENROUTER_KEY_FILE)
const boatKey = read(process.env.BOAT_KEY_FILE)
const EFFORT = 'medium'
const MAX_CALLS = 24
const MAX_OUTPUT = 8192
const WALL = 290_000
const PORT = 43117
const clean = text => String(text).replaceAll(key, '[key]').replaceAll(boatKey, '[boat key]')
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`
const clock = () => { const start = performance.now(); return () => Math.round(performance.now() - start) }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

// ---- Harnesses: identical install and identical invocation in every arm ----

const fx = createCustomHarness({
  id: 'fx',
  buildInvocation: ({ prompt, model, baseUrl, token }) => ({
    command: 'fx',
    args: ['ask', '--json', '--full-access', '--no-save', '--', prompt],
    env: { RELAY_TOKEN: token, FX_AUTO_UPGRADE: '0' },
    files: { '.fx/settings.json': JSON.stringify({
      provider: 'relay', models: { relay: model }, session_titles: false, auto_upgrade: false,
      providers: { relay: { protocol: 'openai-chat-completions', base_url: baseUrl, auth: { type: 'bearer', env: 'RELAY_TOKEN' } } }
    }) }
  }),
  parseOutput: stdout => !!stdout.trim()
})

const SETS = {
  'hermes-vercel': {
    cloud: 'vercel', harness: hermes, shell: 'disabled', model: 'thinkingmachines/inkling-2-mini',
    upstream: process.env.UPSTREAM ?? 'deepinfra/fp4', binary: '/tmp/tools/bin/hermes',
    install: 'set -e; mkdir -p /tmp/tools/bin; curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/tmp/tools/bin INSTALLER_NO_MODIFY_PATH=1 sh >/dev/null 2>&1; ' +
      'env UV_TOOL_DIR=/tmp/tools/t UV_TOOL_BIN_DIR=/tmp/tools/bin UV_PYTHON_INSTALL_DIR=/tmp/tools/py /tmp/tools/bin/uv tool install -q --python 3.12 hermes-agent==0.19.0'
  },
  'fx-boat': {
    cloud: 'boat', harness: fx, shell: 'enabled', model: 'meta/muse-ember-1.1',
    upstream: process.env.UPSTREAM ?? 'meta', binary: '/tmp/tools/bin/fx',
    install: 'set -e; mkdir -p /tmp/tools/bin; curl -fsSL https://releases.fx.sh/v0.0.21/fx-linux-x86_64.tar.gz | tar -xz -C /tmp/tools/bin fx; chmod +x /tmp/tools/bin/fx'
  }
}
const set = SETS[setName]
if (!set || !/^[1-5]$/.test(reps) || !output) throw new Error('Usage: bench.mjs <set> <1-5> <out.json> [arms] [fixtures]')

const shape = body => ({
  ...body, reasoning: { effort: EFFORT }, reasoning_effort: undefined, usage: { include: true },
  provider: { only: [set.upstream], allow_fallbacks: false }
})

function usageOf(text) {
  const events = text.startsWith('{') ? [JSON.parse(text)]
    : text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)))
  const usage = events.map(event => event.usage).findLast(Boolean)
  return usage && {
    input: usage.prompt_tokens, output: usage.completion_tokens,
    cached: usage.prompt_tokens_details?.cached_tokens ?? 0, costUSD: usage.cost ?? 0
  }
}
const totals = (calls, errors) => ({
  calls: calls.length,
  ...Object.fromEntries(['input', 'cached', 'output', 'costUSD'].map(k => [k, Number(calls.reduce((n, c) => n + (c?.[k] ?? 0), 0).toFixed(6))])),
  ...(errors.length && { errors: errors.slice(0, 5) })
})

// The prompt createExternalHarness builds, so every arm sends the same words.
function prompt(fixture) {
  const list = paths => paths.map(path => JSON.stringify(path)).join(', ')
  const shell = set.shell === 'enabled'
    ? 'You may run shell commands. There is no network. Commands must not leave new files behind.'
    : 'There is no shell and no network.'
  return `${fixture.task}\n\nWorkspace rules: edit only these existing files: ${list(fixture.writable)}. Do not create, rename or delete files.` +
    ` ${shell} Finish once the edits are saved.`
}

// The hidden check, on the host, with file writes and child processes denied.
function check(fixture, files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sdkbench-')))
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
    execFileSync(process.execPath, ['--experimental-permission', `--allow-fs-read=${dir}/*`, ...fixture.recipe.args], { cwd: dir, stdio: 'pipe', timeout: 20_000, env: {} })
    return true
  } catch { return false } finally { rmSync(dir, { recursive: true, force: true }) }
}

// ---- Credentials ----

const vercelCredentials = () => {
  const project = JSON.parse(readFileSync(new URL('../../../.vercel/project.json', import.meta.url)))
  return {
    token: JSON.parse(readFileSync(join(homedir(), 'Library/Application Support/com.vercel.cli/auth.json'))).token,
    teamId: project.orgId, projectId: project.projectId
  }
}

// ---- ONeg arm: its broker connector, with a guest driver for this sandbox ----

let limited = 0
let limitMessage = ''
let flaky = 0
async function boatApi(method, path, body, options = {}, attempt = 0) {
  const { headers, timeoutMs = 60_000, raw } = options
  const response = await fetch('https://boat.dev/api/v1' + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs), body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${boatKey}`, 'content-type': 'application/json', ...headers }
  })
  if (raw && response.ok) return response
  const json = await response.json().catch(() => ({}))
  // Boat sometimes drops a single command with this code. Send it again, and count it.
  if (json.code === 'sandbox_direct_failed') {
    flaky++
    if (attempt < 4) { await pause(500 * 2 ** attempt); return boatApi(method, path, body, options, attempt + 1) }
  }
  if (response.status === 429) {
    limited++
    limitMessage = String(json.error?.message ?? json.message ?? JSON.stringify(json))
    if (/sandbox starts/.test(limitMessage)) throw new Error('429 ' + limitMessage)
    if (attempt < 4) { await pause(3000 * 2 ** attempt); return boatApi(method, path, body, options, attempt + 1) }
  }
  if (!response.ok) throw new Error(`Boat ${method} ${response.status} ${json.code ?? ''}`)
  return json
}

async function boatGuest(runId) {
  const { sandbox: { id } } = await boatApi('POST', '/sandboxes', {
    type: 'small', ttlSeconds: 900, snapshots: false, noEnv: true, labels: { purpose: 'sdk-compare' }
  })
  const destroy = () => boatApi('DELETE', `/sandboxes/${id}`, undefined, { headers: { 'X-Ascii-Confirm-Delete': id } })
  const exec = (command, { timeoutSeconds = 240, stdin } = {}) => boatApi('POST', `/sandboxes/${id}/commands`,
    { command, timeoutSeconds, ...(stdin !== undefined && { stdin }) }, { timeoutMs: (timeoutSeconds + 15) * 1000 })
  try {
    for (let i = 0; ; i++) {
      const { sandbox: { state } } = await boatApi('GET', `/sandboxes/${id}`)
      if (['ready', 'idle', 'running'].includes(state)) break
      if (i > 300) throw new Error(`Boat VM is still ${state}`)
      await pause(300)
    }
  } catch (error) { await destroy(); throw error }
  const line = (cmd, args) => [cmd, ...args].map(quote).join(' ')
  return {
    id, destroy,
    shell: command => exec(command),
    async exec({ cmd, args }) { const { exitCode, stdout } = await exec(line(cmd, args)); return { exitCode, stdout } },
    async spawn({ cmd, args, env }) {
      const fifo = `/tmp/in-${randomUUID()}`
      const response = await boatApi('POST', `/sandboxes/${id}/commands`, {
        command: `mkfifo -m 600 ${fifo} && exec 3<>${fifo} && exec ${line(cmd, args)} <&3`, env, stream: true, timeoutSeconds: 600
      }, { raw: true, timeoutMs: 610_000 })
      return {
        write: data => exec(`cat > ${fifo}`, { stdin: Buffer.from(data).toString(), timeoutSeconds: 30 }).then(done => {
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
      const done = await exec(`mkdir -p "$(dirname ${quote(path)})" && cat > ${quote(path)}`, { stdin: content })
      if (done.exitCode !== 0) throw new Error('Could not write a file')
    })),
    async lockNetwork() {
      await boatApi('PUT', `/sandboxes/${id}/network`, { mode: 'deny', inbound: 'boat-only' })
      for (let i = 0; i < 100; i++) {
        const { network } = await boatApi('GET', `/sandboxes/${id}/network`)
        if (network.mode === 'deny' && network.status === 'enforced') return true
        await pause(200)
      }
      return false
    }
  }
}

async function vercelGuest(runId) {
  const { Sandbox } = await import('@vercel/sandbox')
  const sandbox = await Sandbox.create({
    ...vercelCredentials(), runtime: 'node24', timeout: 600_000, persistent: false, ports: [], tags: { runId: runId.slice(0, 60) },
    resources: { vcpus: 2 }
  })
  return {
    id: sandbox.name,
    async shell(command) {
      const result = await sandbox.runCommand({ cmd: 'sh', args: ['-c', command] })
      return { exitCode: result.exitCode, stderr: await result.stderr() }
    },
    async exec({ cmd, args }) {
      const result = await sandbox.runCommand({ cmd, args })
      return { exitCode: result.exitCode, stdout: await result.stdout() }
    },
    async spawn({ cmd, args, env }) {
      const command = await sandbox.runCommand({ cmd, args, env, detached: true, stdin: true })
      return {
        write: data => command.writeStdin(data),
        output: (async function * () {
          for await (const { stream, data } of command.logs()) if (stream === 'stdout') yield data
        })()
      }
    },
    writeFiles: files => sandbox.writeFiles(Object.entries(files).map(([path, content]) => ({ path, content: Buffer.from(content) }))),
    async lockNetwork() { await sandbox.update({ networkPolicy: 'deny-all' }); return true },
    destroy: () => sandbox.delete({ deleteOrphanSnapshots: true })
  }
}

async function oneg(fixture) {
  const calls = []
  const errors = []
  const pending = []
  const marks = {}
  const elapsed = clock()
  const meter = async (url, init) => {
    const response = await fetch(url, { ...init, body: JSON.stringify(shape(JSON.parse(init.body))) })
    if (!response.ok) {
      errors.push(clean(`HTTP ${response.status} ${await response.clone().text()}`).slice(0, 200))
      calls.push(undefined)
    } else pending.push(response.clone().text().then(text => calls.push(usageOf(text))))
    return response
  }
  const sandbox = {
    binary: set.binary,
    async create({ runId }) {
      const guest = await (set.cloud === 'boat' ? boatGuest : vercelGuest)(runId)
      marks.createMs = elapsed()
      const done = await guest.shell(set.install)
      if (done.exitCode !== 0) { await guest.destroy(); errors.push('install: ' + String(done.stderr).slice(-300)); throw new Error('install') }
      marks.installMs = elapsed() - marks.createMs
      return {
        ...guest,
        async spawn(options) { marks.readyMs = elapsed(); return guest.spawn(options) },
        async destroy() { marks.agentEndMs ??= elapsed(); await guest.destroy() }
      }
    }
  }
  const connect = createSandboxConnector({
    sandbox, harness: set.harness, provider: 'openrouter', upstream: set.upstream, apiKey: key, model: set.model,
    maxOutputTokens: MAX_OUTPUT, shell: set.shell, fetch: meter
  })
  const harness = createExternalHarness({ id: set.harness, connect, wallMs: WALL + 120_000, shell: set.shell, cleanupTimeoutMs: 30_000 })
  let files
  let note
  try {
    ;({ files } = await harness.run({
      runId: randomUUID(), task: fixture.task, model: set.model, provider: { id: 'openrouter', upstream: set.upstream },
      files: fixture.files, writable: fixture.writable, maxCalls: MAX_CALLS
    }))
  } catch (error) { note = clean(`${error.code}: ${error.message}`) }
  const totalMs = elapsed()
  await Promise.all(pending)
  return { passed: !!files && check(fixture, files), totalMs, ...marks, note, ...totals(calls, errors) }
}

// ---- Competitor arms: the SDK makes the VM and runs one command ----

// Runs in the guest: a loopback model proxy that pins and meters, then the same CLI invocation.
const RUNNER = `
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
const c = JSON.parse(readFileSync('/tmp/bench/run.json', 'utf8'))
const usageOf = ${usageOf}
const calls = [], errors = []
let count = 0
const server = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions' || count >= c.maxCalls) { response.writeHead(403).end(); return }
  count++
  try {
    const body = JSON.parse(Buffer.concat(chunks))
    for (const k of ['max_tokens', 'max_completion_tokens']) delete body[k]
    const answer = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer ' + c.key, 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, max_completion_tokens: c.maxOutput, reasoning: { effort: c.effort }, reasoning_effort: undefined,
        usage: { include: true }, ...(body.stream && { stream_options: { include_usage: true } }), provider: { only: [c.upstream], allow_fallbacks: false } })
    })
    response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') })
    const out = []
    for await (const chunk of answer.body) { out.push(chunk); response.write(chunk) }
    const text = Buffer.concat(out).toString()
    if (answer.ok) calls.push(usageOf(text)); else errors.push(('HTTP ' + answer.status + ' ' + text).slice(0, 200))
    response.end()
  } catch (error) { errors.push(String(error.message).slice(0, 200)); response.destroy() }
})
for (const [root, files] of [[c.home, c.homeFiles], [c.cwd, c.files]]) for (const [path, text] of Object.entries(files)) {
  mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text)
}
await new Promise(done => server.listen(c.port, '127.0.0.1', done))
const child = spawn(c.command, c.args, { cwd: c.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: c.home, ...c.env } })
let stdout = '', stderr = ''
child.stdout.on('data', d => { stdout = (stdout + d).slice(-2000) })
child.stderr.on('data', d => { stderr = (stderr + d).slice(-2000) })
const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, c.wall)
const code = await new Promise(done => { child.on('close', done); child.on('error', () => done(-1)) })
clearTimeout(timer)
const files = Object.fromEntries(Object.keys(c.files).map(path => { try { return [path, readFileSync(join(c.cwd, path), 'utf8')] } catch { return [path, ''] } }))
process.stdout.write('\\n@@RESULT@@' + JSON.stringify({ code, stdout: stdout.slice(-300), stderr: stderr.slice(-300), files, calls, errors }))
process.exit(0)
`

async function competitor(fixture, open) {
  const marks = {}
  const elapsed = clock()
  let box
  let row
  try {
    box = await open()
    marks.createMs = elapsed()
    const installed = await box.run(set.install)
    if (installed.exitCode !== 0) throw new Error('install: ' + String(installed.stderr).slice(-300))
    marks.installMs = elapsed() - marks.createMs
    const invocation = set.harness.buildInvocation({
      prompt: prompt(fixture), cwd: '/tmp/bench/work', model: set.model, baseUrl: `http://127.0.0.1:${PORT}/v1`,
      token: randomUUID(), shell: set.shell, contextTokens: 128_000, home: '/tmp/bench/home'
    })
    await box.run('mkdir -p /tmp/bench')
    await box.write('/tmp/bench/runner.mjs', RUNNER)
    await box.write('/tmp/bench/run.json', JSON.stringify({
      key, command: set.binary, args: invocation.args, env: invocation.env, homeFiles: invocation.files, files: fixture.files,
      home: '/tmp/bench/home', cwd: '/tmp/bench/work', port: PORT, maxCalls: MAX_CALLS, maxOutput: MAX_OUTPUT,
      effort: EFFORT, upstream: set.upstream, wall: WALL
    }))
    marks.readyMs = elapsed()
    const done = await box.run('node /tmp/bench/runner.mjs')
    marks.agentEndMs = elapsed()
    const mark = done.stdout.lastIndexOf('@@RESULT@@')
    if (mark < 0) throw new Error('runner: ' + String(done.stderr || done.stdout).slice(-300))
    const result = JSON.parse(done.stdout.slice(mark + 10))
    const readOnly = Object.keys(fixture.files).filter(p => !fixture.writable.includes(p) && result.files[p] !== fixture.files[p])
    row = {
      passed: result.code === 0 && !readOnly.length && check(fixture, result.files),
      note: result.code === 0 ? (readOnly.length ? 'changed ' + readOnly : undefined) : clean(`exit ${result.code} ${result.stderr || result.stdout}`),
      ...totals(result.calls, result.errors.map(clean))
    }
  } catch (error) { row = { passed: false, note: clean(error.message).slice(0, 400), calls: 0 } } finally {
    await box?.close().catch(error => { marks.cleanupError = clean(error.message).slice(0, 100) })
  }
  return { ...row, totalMs: elapsed(), ...marks }
}

async function computeSdk() {
  const provider = set.cloud === 'boat'
    ? (await import('@computesdk/boat')).boat({ apiKey: boatKey, createOptions: { type: 'small', noEnv: true, labels: { purpose: 'sdk-compare' } }, timeout: 900_000 })
    : (await import('@computesdk/vercel')).vercel({ ...vercelCredentials(), runtime: 'node24' })
  const sandbox = await provider.sandbox.create({ timeout: set.cloud === 'boat' ? 900_000 : 600_000 })
  return {
    run: command => sandbox.runCommand(command, { timeout: 420_000 }),
    write: (path, text) => sandbox.filesystem.writeFile(path, text),
    close: () => sandbox.destroy()
  }
}

async function sandboxSdk() {
  const { createSandbox } = await import('@opencoredev/sandbox-sdk')
  const provider = set.cloud === 'boat'
    ? (await import('@opencoredev/sandbox-sdk/boat')).boat({ apiKey: boatKey, machine: 'small', ttlSeconds: 900, snapshots: false })
    : (await import('@opencoredev/sandbox-sdk/vercel')).vercel({ ...vercelCredentials(), runtime: 'node24', persistent: false })
  const box = await createSandbox(provider)
  return {
    run: async command => await box.run(command, { timeoutMs: 420_000, cwd: '/tmp' }),
    write: (path, text) => box.files.write(path, text),
    close: () => box.destroy()
  }
}

const ARMS = { oneg, computesdk: f => competitor(f, computeSdk), 'sandbox-sdk': f => competitor(f, sandboxSdk) }
const arms = armList === 'all' ? Object.keys(ARMS) : armList.split(',')
const tasks = fixtures.filter(({ id }) => fixtureList === 'all' || fixtureList.split(',').includes(id))
const trials = []
const save = () => writeFileSync(output, JSON.stringify({
  date: new Date().toISOString(), set: setName, cloud: set.cloud, harness: set.harness.id, model: set.model, upstream: set.upstream,
  effort: EFFORT, install: set.install, node: process.version, trials
}, null, 2) + '\n')

for (let rep = 1; rep <= Number(reps); rep++) {
  for (const [t, fixture] of tasks.entries()) {
    // Rotate the order so no arm always goes first.
    for (let i = 0; i < arms.length; i++) {
      const arm = arms[(i + rep + t) % arms.length]
      // A rate limit on a shared account says nothing about an SDK: wait and run the whole trial again.
      let row
      let infraRetries = 0
      for (;;) {
        const before = limited
        const dropped = flaky
        try { row = await Promise.race([ARMS[arm](fixture), new Promise((_, reject) => setTimeout(() => reject(new Error("trial hung for 8 minutes")), 480_000).unref())]) } catch (error) { row = { passed: false, note: clean(error.message).slice(0, 400) } }
        if (flaky > dropped) row.commandRetries = flaky - dropped
        const hit = limited > before || /429|rate.?limit|too many|limit.?(reached|exceeded)/i.test(row.note ?? '')
        if (!hit || (row.passed && limited === before) || infraRetries >= 8) break
        console.log(JSON.stringify({ retry: arm, fixture: fixture.id, note: row.note }))
        // The hourly start quota names its own reset time. Waiting for it is not a retry of the SDK.
        const reset = `${row.note} ${limited > before ? limitMessage : ''}`.match(/start again at (\d\d):(\d\d) UTC/)
        if (reset) {
          const at = new Date(); at.setUTCHours(+reset[1], +reset[2], 45, 0)
          if (at < Date.now()) at.setUTCHours(at.getUTCHours() + 1)
          await pause(Math.min(at - Date.now(), 3_600_000))
        } else { infraRetries++; await pause(45_000) }
      }
      trials.push({ arm, fixture: fixture.id, rep, ...row, ...(infraRetries && { infraRetries }) })
      save()
      console.log(JSON.stringify(trials.at(-1)))
    }
  }
}
process.exit(0)
