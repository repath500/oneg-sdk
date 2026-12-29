import { noRedirect } from '../client/redirect.mjs'
// A production `connect` for createExternalHarness. The agent CLI runs in a
// sandbox with no network. A small bridge inside the guest starts
// the CLI and serves its model endpoint on loopback. Every request crosses the
// command's own stdio to this process, which checks it, counts it, adds the
// provider key and calls the provider. The key and the ledger never enter the guest.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { posix } from 'node:path'
import { loadVercelSdk, nodeHost } from '#oneg-runtime'
import { createVercelSandboxDriver } from '../sandboxes/vercel.mjs'
import { loadE2BSandboxClass } from '../sandboxes/e2b.mjs'
import { resolveCli } from './adapters.mjs'
import { BRIDGED_DRIVERS, bridgedDriver } from './bridged.mjs'
import { PROVIDER_PRESETS, validateBaseUrl } from '../providers/index.mjs'
import { guestConfig, TESTED_VERSIONS } from './guest.mjs'
import { ExternalHarnessError, fail } from './rpc.mjs'

const REGISTRY = 'registry.npmjs.org'
const PACKAGES = { opencode: 'opencode-ai', codex: '@openai/codex' }
const RELAY_PORT = 43117
const ALL_TRAFFIC = '0.0.0.0/0'
const MAX_REQUEST_BYTES = 8 << 20
const MAX_RESPONSE_BYTES = 8 << 20
const MAX_FRAME_BYTES = 24 << 20
const STDIN_CHUNK = 256 << 10
const BASE_URLS = {
  anthropic: 'https://api.anthropic.com/v1',
  'openai-direct': 'https://api.openai.com/v1', 'openai-responses': 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1', 'vercel-gateway': 'https://ai-gateway.vercel.sh/v1'
}
// Tools the guest runs itself. Hosted tools would give the agent network access.
const LOCAL_TOOLS = new Set(['function', 'custom', 'namespace', 'tool_search'])
const CHAT_FIELDS = new Set([
  'model', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'stream', 'temperature', 'top_p',
  'stop', 'presence_penalty', 'frequency_penalty', 'seed', 'response_format', 'reasoning',
  'reasoning_effort', 'verbosity', 'metadata', 'user', 'prompt_cache_key', 'prompt_cache_retention'
])
const RESPONSES_FIELDS = new Set([
  'model', 'instructions', 'input', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning', 'text',
  'include', 'stream', 'temperature', 'top_p', 'truncation', 'metadata', 'prompt_cache_key',
  'prompt_cache_retention', 'safety_identifier', 'user', 'max_tool_calls'
])
const MESSAGES_FIELDS = new Set([
  'model', 'messages', 'system', 'tools', 'tool_choice', 'stream', 'temperature', 'top_p', 'top_k',
  'stop_sequences', 'thinking', 'metadata', 'output_config', 'cache_control'
])

const text = value => typeof value === 'string' && value.trim() !== ''
const count = value => Number.isSafeInteger(value) && value >= 0

// ---- Scripts that run inside the guest ----

const PREPARE = `
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
const root = realpathSync(mkdtempSync(join(homedir(), 'agent-')))
for (const name of ['work', 'home', 'tmp', 'bridge', 'cli']) mkdirSync(join(root, name))
process.stdout.write(JSON.stringify({ root }))
`

// npm runs without install scripts, so find the binary opencode's would have linked.
const LOCATE = `
import { existsSync, readFileSync } from 'node:fs'
const [id, cli] = process.argv.slice(1)
let paths = [cli + '/node_modules/.bin/codex']
if (id === 'opencode') {
  let avx2 = process.arch !== 'x64'
  try { avx2 ||= /\\bavx2\\b/.test(readFileSync('/proc/cpuinfo', 'utf8')) } catch {}
  const base = cli + '/node_modules/opencode-' + process.platform + '-' + process.arch
  paths = (avx2 ? ['', '-musl'] : ['-baseline', '-baseline-musl']).map(kind => base + kind + '/bin/opencode')
}
const found = paths.find(path => existsSync(path))
if (!found) process.exit(1)
process.stdout.write(found)
`

// Exits 0 only if the network is unreachable.
const PROBE = `
fetch('https://${REGISTRY}/', { signal: AbortSignal.timeout(3000) }).then(() => process.exit(1), () => process.exit(0))
`

const BRIDGE = `
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
const { command, args, cwd, home, env, port, deferred } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\\n')
const waiting = new Map()
let next = 0
let child
const server = createServer((request, response) => {
  const chunks = []
  let size = 0
  request.on('data', chunk => {
    size += chunk.length
    if (size > ${MAX_REQUEST_BYTES}) request.destroy()
    else chunks.push(chunk)
  })
  request.on('end', () => {
    const id = ++next
    waiting.set(id, response)
    response.on('close', () => waiting.delete(id))
    emit({
      type: 'request', id, method: request.method, path: request.url,
      authorization: request.headers.authorization ?? '', body: Buffer.concat(chunks).toString('base64')
    })
  })
})
server.requestTimeout = 0
server.on('error', error => { emit({ type: 'exit', reason: error.code }); process.exit(1) })
// Config files go in the home folder. So does the Git data, so the workspace gains only a .git pointer.
function prepare({ files, repository }) {
  for (const [path, content] of Object.entries(files ?? {})) {
    mkdirSync(dirname(join(home, path)), { recursive: true })
    writeFileSync(join(home, path), content, { mode: 0o600 })
  }
  if (!repository) return
  if (existsSync(join(cwd, '.git'))) throw new Error('Workspace has a .git entry')
  const git = (...argv) => execFileSync('git', argv, {
    cwd, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' }
  })
  git('-c', 'init.defaultBranch=main', 'init', '-q', '--separate-git-dir', join(home, 'repository.git'))
  git('add', '--all', '--force')
  git('-c', 'user.name=run', '-c', 'user.email=run@localhost', 'commit', '-q', '-m', 'Start of the run')
}
function launch(argv, extra, stdin, setup = {}) {
  try { prepare(setup) } catch { return emit({ type: 'exit', reason: 'setup' }) }
  child = spawn(command, argv, {
    cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH, LANG: 'C.UTF-8', ...extra, ...env }
  })
  child.stdin.on('error', () => {})
  child.stdout.on('data', chunk => emit({ type: 'output', data: chunk.toString('base64') }))
  child.on('error', error => emit({ type: 'exit', reason: error.code }))
  child.on('close', code => {
    if (setup.repository) rmSync(join(cwd, '.git'), { recursive: true, force: true })
    emit({ type: 'exit', code })
  })
  child.on('spawn', () => emit({ type: 'ready', pids: [child.pid, process.pid] }))
  if (deferred) child.stdin.end(stdin)
}
server.listen(port, '127.0.0.1', () => {
  if (deferred) emit({ type: 'ready', pids: [process.pid] })
  else launch(args)
})
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line)
  if (frame.type === 'launch' && deferred && !child) return launch(frame.args, frame.env, frame.stdin, frame)
  if (frame.type === 'input') return child?.stdin.write(Buffer.from(frame.data, 'base64'))
  const response = waiting.get(frame.id)
  response?.writeHead(frame.status, { 'content-type': frame.contentType })
  response?.end(Buffer.from(frame.body, 'base64'))
})
`

// Kill until nothing from this run is left. Matching on the inherited marker and
// the working directory also finds children that left the process group.
const STOP = `
import { readFileSync, readdirSync, readlinkSync } from 'node:fs'
const [marker, root, ...pids] = process.argv.slice(1)
function survivors() {
  let entries
  try { entries = readdirSync('/proc').filter(name => /^\\d+$/.test(name) && Number(name) !== process.pid) } catch {
    // Without /proc, fall back to the known processes and their groups.
    return pids.flatMap(pid => [Number(pid), -pid]).filter(pid => {
      try { process.kill(pid, 0); return true } catch { return false }
    })
  }
  return entries.filter(pid => {
    let stat
    try { stat = readFileSync('/proc/' + pid + '/stat', 'utf8') } catch { return false }
    // The name can contain spaces and parentheses. State, parent and group follow it.
    const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (state === 'Z') return false
    if (pids.includes(pid) || pids.includes(group)) return true
    try { if (readFileSync('/proc/' + pid + '/environ', 'utf8').includes(marker)) return true } catch {}
    try { return (readlinkSync('/proc/' + pid + '/cwd') + '/').startsWith(root + '/') } catch { return false }
  }).map(Number)
}
const deadline = Date.now() + 10000
let quiet = 0
while (quiet < 2) {
  const found = survivors()
  if (Date.now() > deadline) process.exit(1)
  quiet = found.length ? 0 : quiet + 1
  for (const pid of found) try { process.kill(pid, 'SIGKILL') } catch {}
  await new Promise(done => setTimeout(done, 50))
}
`

const SNAPSHOT = `
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
const [cwd, emptyDirectories] = process.argv.slice(1)
const files = Object.create(null)
let entries = 0
let bytes = 0
function walk(directory, prefix) {
  const names = readdirSync(directory)
  if (!names.length && prefix && emptyDirectories === 'report') files[prefix.slice(0, -1)] = null
  for (const name of names) {
    if (++entries > 5000) process.exit(3)
    const path = join(directory, name)
    const stat = lstatSync(path)
    if (stat.isDirectory()) { walk(path, prefix + name + '/'); continue }
    if (stat.isFile() && (bytes += stat.size) > ${8 << 20}) process.exit(3)
    files[prefix + name] = stat.isFile() ? readFileSync(path).toString('base64') : null
  }
}
walk(cwd, '')
process.stdout.write(JSON.stringify(files))
`

// ---- Sandbox drivers ----
// A guest has: id, exec({ cmd, args }), spawn({ cmd, args, env }), writeFiles(files),
// lockNetwork() and destroy(). See README.md for the contract.

const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`

function outputQueue() {
  const items = []
  let ended = false
  let wake = () => {}
  return {
    push(item) { items.push(item); wake() },
    end() { ended = true; wake() },
    async * [Symbol.asyncIterator]() {
      while (true) {
        while (items.length) yield items.shift()
        if (ended) return
        await new Promise(resolve => { wake = resolve })
      }
    }
  }
}

function vercelDriver({ credentials, Sandbox, image, region }) {
  if (![credentials?.token, credentials?.teamId, credentials?.projectId].every(text)) {
    fail('invalid_input', 'Vercel Sandbox needs credentials { token, teamId, projectId }')
  }
  return {
    async create({ runId, timeoutMs, resources, install, signal }) {
      const SandboxClass = Sandbox ?? (await loadVercelSdk()).Sandbox
      const sandbox = await SandboxClass.create({
        token: credentials.token, teamId: credentials.teamId, projectId: credentials.projectId, timeout: timeoutMs, persistent: false, ports: [], env: {}, tags: { runId }, signal,
        networkPolicy: install ? { allow: [REGISTRY] } : 'deny-all',
        resources: resources ?? { vcpus: 2 }, ...(image && { image }), ...(region && { region })
      })
      return {
        id: sandbox.name,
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
        writeFiles: files => sandbox.writeFiles(
          Object.entries(files).map(([path, content]) => ({ path, content: Buffer.from(content) }))),
        async lockNetwork() {
          if (install) await sandbox.update({ networkPolicy: 'deny-all' })
          return (sandbox.networkPolicy ?? sandbox.session?.networkPolicy) === 'deny-all'
        },
        destroy: () => sandbox.delete({ deleteOrphanSnapshots: true })
      }
    }
  }
}

function e2bDriver({ credentials, Sandbox, template }) {
  if (!text(credentials?.apiKey)) fail('invalid_input', 'E2B needs credentials { apiKey }')
  return {
    async create({ runId, timeoutMs, resources, install, signal }) {
      const SandboxClass = Sandbox ?? await loadE2BSandboxClass()
      const sandbox = await SandboxClass.create({
        apiKey: credentials.apiKey, ...(credentials.domain && { domain: credentials.domain }),
        timeoutMs, envs: {}, metadata: { runId }, signal, ...resources, ...(template && { template }),
        ...(!install && { allowInternetAccess: false }),
        network: { denyOut: [ALL_TRAFFIC], allowPublicTraffic: false, ...(install && { allowOut: [REGISTRY] }) },
        lifecycle: { onTimeout: 'kill', autoResume: false }
      })
      const line = (cmd, args) => [cmd, ...args].map(quote).join(' ')
      return {
        id: sandbox.sandboxId,
        async exec({ cmd, args }) {
          try {
            const { exitCode, stdout } = await sandbox.commands.run(line(cmd, args), { timeoutMs: 180_000 })
            return { exitCode, stdout }
          } catch (error) {
            // The SDK throws on a nonzero exit.
            if (Number.isInteger(error?.exitCode)) return { exitCode: error.exitCode, stdout: error.stdout ?? '' }
            throw error
          }
        },
        async spawn({ cmd, args, env }) {
          const output = outputQueue()
          const handle = await sandbox.commands.run(`exec ${line(cmd, args)}`, {
            background: true, stdin: true, timeoutMs: 0, envs: env, retainOutput: false, onStdout: data => output.push(data)
          })
          handle.wait().catch(() => {}).finally(output.end)
          return { output, write: data => handle.sendStdin(data) }
        },
        writeFiles: files => sandbox.files.write(Object.entries(files).map(([path, data]) => ({ path, data }))),
        async lockNetwork() {
          if (install) await sandbox.updateNetwork({ denyOut: [ALL_TRAFFIC], allowOut: [], allowInternetAccess: false })
          return true
        },
        // False means it no longer exists, which is just as good.
        destroy: () => sandbox.kill()
      }
    }
  }
}

// ---- Host side of the relay ----

function parseUsage(body, contentType, responses, messages) {
  const events = contentType.includes('text/event-stream')
    ? body.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim())
      .filter(data => data && data !== '[DONE]').map(data => JSON.parse(data))
    : [JSON.parse(body)]
  let usage
  let model
  for (const event of events) {
    if (messages && event.type === 'message_start') {
      model = event.message?.model
      usage = event.message?.usage
      continue
    }
    const source = responses && event.response ? event.response : event
    if (text(source.model)) model = source.model
    if (source.usage) usage = messages ? { ...usage, ...source.usage } : source.usage
  }
  if (messages && contentType.includes('text/event-stream') && events.at(-1)?.type !== 'message_stop') {
    throw new Error('Incomplete Anthropic stream')
  }
  let inputTokens = responses || messages ? usage?.input_tokens : usage?.prompt_tokens
  if (messages) inputTokens += (usage?.cache_creation_input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0)
  const outputTokens = responses || messages ? usage?.output_tokens : usage?.completion_tokens
  return { model, inputTokens, outputTokens, known: count(inputTokens) && count(outputTokens) }
}

const hostedTools = tools => Array.isArray(tools) && tools.some(tool =>
  !LOCAL_TOOLS.has(tool?.type) || (tool.type === 'namespace' && hostedTools(tool.tools)))

const isInlineDataUrl = value => typeof value === 'string' && /^data:/i.test(value)

function validToolChoice(choice, { messages, responses }) {
  if (choice === undefined || choice === null) return true
  if (messages) {
    if (typeof choice !== 'object' || Array.isArray(choice)) return false
    if (choice.type === 'auto' || choice.type === 'any' || choice.type === 'none') return true
    return choice.type === 'tool' && text(choice.name)
  }
  if (typeof choice === 'string') return choice === 'none' || choice === 'auto' || choice === 'required'
  if (typeof choice !== 'object' || Array.isArray(choice)) return false
  if (choice.type === 'function') return true
  if (responses && choice.type === 'custom') return true
  if (choice.type === 'allowed_tools') {
    const tools = Array.isArray(choice.tools) ? choice.tools : choice.allowed_tools?.tools
    return Array.isArray(tools) && !hostedTools(tools)
  }
  return false
}

// The keys that can hold an address, an upload or the bytes themselves, whatever the part is called.
const CONTENT_KEYS = ['image_url', 'video_url', 'audio_url', 'file_url', 'url']
const looksRemote = value => typeof value === 'string' && /^\s*[a-z][a-z0-9+.-]*:\/\//i.test(value)

function hasRemoteContent(node, depth = 0) {
  if (depth > 32) return true
  if (node === null || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some(item => hasRemoteContent(item, depth + 1))
  if (node.type === 'item_reference') return true
  if (node.file_id != null || looksRemote(node.file_data)) return true
  for (const key of CONTENT_KEYS) {
    if (node[key] == null) continue
    if (!isInlineDataUrl(typeof node[key] === 'string' ? node[key] : node[key].url)) return true
  }
  const { source } = node
  if (source !== null && typeof source === 'object') {
    if (source.type === 'url' || source.type === 'file' || looksRemote(source.data)) return true
    if (hasRemoteContent(source, depth + 1)) return true
  }
  // Only the containers of content, never the input of a tool call or the schema of a tool.
  return [node.file, node.input_audio, node.content, node.output, node.parts]
    .some(part => hasRemoteContent(part, depth + 1))
}

function hasRemoteMessageContent(body, { messages, responses }) {
  if (responses) {
    if (!Array.isArray(body.input)) return false
    return body.input.some(item => {
      if (!item || typeof item !== 'object') return false
      if (item.type === 'function_call' || item.type === 'custom_tool_call' || item.type === 'additional_tools') return false
      return hasRemoteContent(item)
    })
  }
  if (messages && body.system !== undefined && typeof body.system === 'object' && hasRemoteContent(body.system)) return true
  if (!Array.isArray(body.messages)) return false
  return body.messages.some(message => {
    if (!message || typeof message !== 'object') return false
    if (message.content !== undefined && typeof message.content === 'object' && hasRemoteContent(message.content)) return true
    if (Array.isArray(message.attachments) && hasRemoteContent(message.attachments)) return true
    return false
  })
}

function createRelay({ route, apiKey, model, upstream, harness, maxCalls, maxOutputTokens, fetchImpl, token }) {
  const responses = harness === 'codex'
  const messages = harness === 'claude-code'
  const path = messages ? '/messages' : responses ? '/responses' : '/chat/completions'
  const ledger = { modelCalls: 0, deniedCalls: 0, inputTokens: 0, outputTokens: 0 }
  const models = new Set()
  const controller = new AbortController()
  const digest = value => createHash('sha256').update(value).digest()
  const expected = digest(`Bearer ${token}`)
  let revoked = false
  let uncertain = false
  let tail = Promise.resolve()

  const refuse = (status, message) => ({
    status, contentType: 'application/json', body: Buffer.from(JSON.stringify({ error: { message } }))
  })

  function prepare(raw) {
    const body = JSON.parse(raw)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return
    if (body.model !== model || body.background || body.mcp_servers || body.container) return
    if (body.previous_response_id != null || body.conversation != null || body.prompt != null || body.preset != null) return
    if (messages) {
      if (body.tools !== undefined && (!Array.isArray(body.tools) ||
          body.tools.some(tool => !text(tool?.name) || (tool.type !== undefined && tool.type !== 'custom')))) return
    } else if (body.tools !== undefined && (!Array.isArray(body.tools) || hostedTools(body.tools))) return
    // Newer Codex models list their tools as an input item.
    if (Array.isArray(body.input) && body.input.some(item => item?.type === 'additional_tools' &&
        (!Array.isArray(item.tools) || hostedTools(item.tools)))) return
    if (!validToolChoice(body.tool_choice, { messages, responses })) return
    if (hasRemoteMessageContent(body, { messages, responses })) return
    const allowed = messages ? MESSAGES_FIELDS : responses ? RESPONSES_FIELDS : CHAT_FIELDS
    const out = {}
    for (const key of Object.keys(body)) {
      if (allowed.has(key)) out[key] = body[key]
    }
    const field = responses ? 'max_output_tokens'
      : ['openai-direct', 'openrouter'].includes(route.id) ? 'max_completion_tokens' : 'max_tokens'
    const asked = [body.max_output_tokens, body.max_completion_tokens, body.max_tokens].filter(count)
    out[field] = Math.min(maxOutputTokens, ...asked)
    if (responses) out.store = false
    if (!messages && !responses && out.stream) out.stream_options = { include_usage: true }
    if (route.id === 'openrouter') out.provider = { only: [upstream], allow_fallbacks: false }
    return out
  }

  async function forward(body) {
    let response
    let received
    try {
      response = await fetchImpl(route.baseUrl + path, {
        method: 'POST', redirect: noRedirect(), signal: controller.signal, body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...(messages
          ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
          : apiKey && { authorization: `Bearer ${apiKey}` }) }
      })
      if (response.status !== 200) {
        await response.body?.cancel()
        // A client error was refused, so it used nothing. Anything else may have run.
        if (response.status < 400 || response.status >= 500) uncertain = true
        return refuse(response.status >= 400 ? response.status : 502, 'The model provider returned an error')
      }
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.byteLength
        if (size > MAX_RESPONSE_BYTES) throw new Error('Response too large')
        chunks.push(chunk)
      }
      received = Buffer.concat(chunks)
      const contentType = response.headers.get('content-type') ?? 'application/json'
      const usage = parseUsage(received.toString(), contentType, responses, messages)
      if (!usage.known) throw new Error('Missing usage')
      ledger.inputTokens += usage.inputTokens
      ledger.outputTokens += usage.outputTokens
      if (usage.model) models.add(usage.model)
      return { status: 200, contentType, body: received }
    } catch {
      uncertain = true
      return refuse(502, 'The model provider could not be reached')
    }
  }

  async function handle({ method, path: requested, authorization, body: raw }) {
    if (revoked || typeof authorization !== 'string' || !timingSafeEqual(digest(authorization), expected) ||
        method !== 'POST' || (requested !== `/v1${path}` && !(messages && requested === '/v1/messages?beta=true'))) return refuse(403, 'Not allowed')
    let body
    try { body = prepare(Buffer.from(raw, 'base64').toString()) } catch {}
    if (!body) return refuse(403, 'Request not allowed')
    if (ledger.modelCalls >= maxCalls) {
      ledger.deniedCalls++
      return refuse(403, 'Model call limit reached')
    }
    ledger.modelCalls++
    return forward(body)
  }

  return {
    // One at a time, which also bounds concurrency.
    handle(request) {
      const answer = tail.then(() => handle(request))
      tail = answer.catch(() => {})
      return answer
    },
    revoke() { revoked = true },
    abort() { revoked = true; controller.abort() },
    async receipt() {
      await tail
      if (uncertain) fail('attestation_unavailable', 'A model call ended without a usage count')
      return { ...ledger, reportedModels: [...models] }
    }
  }
}

// ---- Connector ----

/** Builds the `connect` option of createExternalHarness. See README.md. */
export function createSandboxConnector({
  sandbox, harness: selection, provider, apiKey, model, upstream, shell = 'disabled', allowCreateDelete = false, resources,
  maxOutputTokens = 8192, contextTokens = 128_000, fetch: fetchImpl = globalThis.fetch, onAllocated
} = {}) {
  const adapter = resolveCli(selection)
  const harness = adapter?.id ?? selection
  const drivers = { vercel: vercelDriver, e2b: e2bDriver }
  const { id: providerId, baseUrl } = typeof provider === 'string' ? { id: provider } : provider ?? {}
  if ((!adapter && !Object.hasOwn(PACKAGES, harness ?? '')) || !text(model) || !['enabled', 'disabled'].includes(shell) ||
      typeof allowCreateDelete !== 'boolean' || typeof fetchImpl !== 'function' ||
      ![maxOutputTokens, contextTokens].every(value => Number.isSafeInteger(value) && value > 0) ||
      (onAllocated !== undefined && typeof onAllocated !== 'function')) {
    fail('invalid_input', 'Invalid sandbox connector options')
  }
  if (harness === 'goose' && shell !== 'enabled') fail('unsupported', 'Goose developer tools require shell access')
  if (harness === 'critique-code' && shell !== 'enabled') fail('unsupported', 'CritiqueCode requires shell access')
  if (harness === 'amp') fail('unsupported', 'Amp requires a custom Amp service broker')
  if (adapter && !sandbox?.binary) fail('invalid_input', 'CLI harnesses require a preinstalled sandbox.binary')
  if ((providerId === 'anthropic') !== (harness === 'claude-code')) fail('invalid_input', 'Claude Code requires Anthropic Messages')
  const preset = Object.hasOwn(PROVIDER_PRESETS, providerId ?? '') ? PROVIDER_PRESETS[providerId] : undefined
  const compatible = providerId === 'openai-compatible' || !!preset
  if (!compatible && !Object.hasOwn(BASE_URLS, providerId ?? '')) {
    fail('invalid_input', 'This provider has no endpoint the agent CLIs can use')
  }
  if (providerId === 'openai-responses' && harness !== 'codex') fail('invalid_input', 'OpenCode needs Chat Completions')
  if (compatible && !preset?.requiresApiKey ? apiKey !== undefined && !text(apiKey) : !text(apiKey)) fail('invalid_input', 'Missing provider API key')
  if ((providerId === 'openrouter') !== text(upstream)) fail('invalid_input', 'OpenRouter, and only OpenRouter, needs an upstream')
  const route = { id: providerId }
  try { route.baseUrl = compatible ? validateBaseUrl(baseUrl === undefined ? preset?.baseUrl : baseUrl) : BASE_URLS[providerId] } catch (error) {
    fail('invalid_input', error.message)
  }
  const custom = typeof sandbox?.create === 'function'
  if (!custom && resources !== undefined && ['e2b', 'vercel'].includes(sandbox?.id)) {
    const allowed = sandbox.id === 'e2b' ? ['cpuCount', 'memoryMB'] : ['vcpus']
    if (!resources || typeof resources !== 'object' || Array.isArray(resources) ||
        !Object.entries(resources).every(([key, value]) => allowed.includes(key) && Number.isSafeInteger(value) && value > 0)) {
      fail('invalid_input', 'Invalid sandbox resources')
    }
  }
  if (!nodeHost && !custom && sandbox?.id === 'docker') {
    fail('unsupported', 'Docker requires a Node host. Use createClient() or a Workers-compatible sandbox')
  }
  const fetchVercel = sandbox?.id === 'vercel' && ((!nodeHost && !sandbox.Sandbox) || sandbox.snapshotId !== undefined)
  const bridged = !custom && (fetchVercel || Object.hasOwn(BRIDGED_DRIVERS, sandbox?.id ?? ''))
  if (!custom && !bridged && !Object.hasOwn(drivers, sandbox?.id ?? '')) fail('invalid_input', 'Unknown sandbox')
  if (bridged && (sandbox.enforceNetworkPolicy === false || (sandbox.id === 'boat' && sandbox.ci === true))) {
    fail('invalid_input', 'External harnesses require an isolated sandbox with network enforcement')
  }
  if (bridged && !sandbox.binary) {
    fail('invalid_input', `The ${sandbox.id} sandbox has no network, so it needs a preinstalled sandbox.binary`)
  }
  if (bridged && !fetchVercel && resources !== undefined) fail('invalid_input', `Set the size in the ${sandbox.id} sandbox options`)
  let driver = sandbox
  if (bridged) {
    const { id, binary: installed, timeoutMs: lifetime, ...options } = sandbox
    driver = bridgedDriver(fetchVercel
      ? createVercelSandboxDriver({ ...options, resources: resources ?? options.resources })
      : BRIDGED_DRIVERS[id](options))
  } else if (!custom) driver = drivers[sandbox.id](sandbox)
  const { binary, timeoutMs = 600_000 } = sandbox
  if ((binary !== undefined && (!text(binary) || !posix.isAbsolute(binary) || binary.includes('\0'))) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    fail('invalid_input', 'Invalid sandbox options')
  }

  return async function connect(request) {
    const { signal, runId, maxCalls } = request
    if (request.id !== harness || request.model !== model || request.provider?.id !== providerId ||
        request.provider.upstream !== upstream) {
      fail('policy_unavailable', 'This connector was built for a different harness, model or provider')
    }
    if (!Number.isSafeInteger(maxCalls) || maxCalls < 1) fail('invalid_input', 'A positive model call limit is required')
    const token = randomBytes(24).toString('hex')
    const marker = `agent-${randomUUID()}`
    const relay = createRelay({
      route, apiKey, model, upstream, harness, maxCalls, maxOutputTokens, fetchImpl, token
    })
    let guest
    let step = 'create'

    async function destroy() {
      relay.abort()
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await guest.destroy(); return true } catch {}
        await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt))
      }
      return false
    }
    const script = (source, ...args) => guest.exec({
      cmd: 'node', args: ['--input-type=module', '-e', source, '--', ...args.map(String)],
      ...(source === STOP && { cleanup: true })
    })
    async function output(promise) {
      const { exitCode, stdout } = await promise
      if (exitCode !== 0) throw new Error('Guest command failed')
      return stdout
    }

    try {
      signal?.throwIfAborted()
      guest = await driver.create({ runId, timeoutMs, resources, install: !binary, signal, ...(bridged && { onAllocated }) })
      if (!text(guest?.id)) throw new Error('Missing sandbox ID')
      if (!bridged) onAllocated?.(guest.id)
      signal?.throwIfAborted()
      step = 'prepare'
      const { root } = JSON.parse(await output(script(PREPARE)))
      if (!posix.isAbsolute(root ?? '')) throw new Error('Invalid guest path')
      const [cwd, home, temporary, bridge, cli] = ['work', 'home', 'tmp', 'bridge', 'cli'].map(name => posix.join(root, name))
      let command = binary
      if (!binary) {
        step = 'install'
        await output(guest.exec({ cmd: 'npm', args: [
          'install', '--prefix', cli, '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', '--loglevel=error',
          `${PACKAGES[harness]}@${TESTED_VERSIONS[harness]}`
        ] }))
        command = (await output(script(LOCATE, harness, cli))).trim()
      }
      signal?.throwIfAborted()
      // From here on the guest can reach nothing but this process.
      step = 'network'
      if (await guest.lockNetwork() !== true) throw new Error('Network policy not applied')
      await output(script(PROBE))

      step = 'start'
      const baseUrl = `http://127.0.0.1:${RELAY_PORT}/v1`
      const config = adapter ? { env: { HOME: home }, files: {} } : guestConfig({
        id: harness, model, writable: request.writable, baseUrl, home, cwd,
        contextTokens, maxOutputTokens, shell, allowCreateDelete
      })
      await guest.writeFiles({
        ...config.files,
        [`${bridge}/bridge.mjs`]: BRIDGE,
        [`${bridge}/config.json`]: JSON.stringify({
          command, args: config.args, deferred: !!adapter, cwd, home, port: RELAY_PORT,
          env: { TMPDIR: temporary, ...config.env, MODEL_RELAY_TOKEN: token, CLOUD_AGENT_RUN: marker }
        })
      })
      signal?.throwIfAborted()
      const child = await guest.spawn({
        cmd: 'node', args: [`${bridge}/bridge.mjs`, `${bridge}/config.json`], env: { CLOUD_AGENT_RUN: marker }
      })

      const agentOutput = outputQueue()
      function disconnected(error) {
        relay.revoke()
        exit.resolve(null)
        ready.reject(error)
        agentOutput.end()
      }
      let writes = Promise.resolve()
      const send = frame => {
        const line = Buffer.from(JSON.stringify(frame) + '\n')
        // Chunks of two frames must never interleave.
        const sent = writes.then(async () => {
          for (let at = 0; at < line.length; at += STDIN_CHUNK) await child.write(line.subarray(at, at + STDIN_CHUNK))
        })
        writes = sent.catch(() => {})
        return sent
      }
      let pids
      const exit = Promise.withResolvers()
      exit.promise.catch(() => {})
      let launched = false
      let outputBytes = 0
      const ready = Promise.withResolvers()
      ready.promise.catch(() => {})

      function receive(frame) {
        if (frame.type === 'ready') {
          if (!Array.isArray(frame.pids) || !frame.pids.length || frame.pids.length > 2 ||
              !frame.pids.every(pid => Number.isSafeInteger(pid) && pid > 0)) throw new Error('Invalid guest process IDs')
          pids = frame.pids
          ready.resolve()
        } else if (frame.type === 'output') {
          const chunk = Buffer.from(frame.data, 'base64')
          outputBytes += chunk.length
          if (adapter && (!launched || outputBytes > request.maxTotalBytes)) {
            throw new Error('Unexpected or oversized CLI output')
          }
          if (chunk.length) agentOutput.push(chunk)
        } else if (frame.type === 'request') {
          relay.handle(frame).then(({ status, contentType, body }) => send({
            type: 'response', id: frame.id, status, contentType, body: body.toString('base64')
          })).catch(disconnected)
        } else if (frame.type === 'exit') {
          if (!adapter || !launched) throw new Error('Agent exited')
          if (frame.reason === 'setup') {
            exit.reject(new ExternalHarnessError('unsupported', 'The guest could not prepare the CLI. A repository needs Git and no .git entry'))
          }
          exit.resolve(frame.code)
          agentOutput.end()
        }
      }
      async function pump() {
        const decoder = new TextDecoder()
        let buffer = ''
        for await (const chunk of child.output) {
          buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop()
          if (buffer.length > MAX_FRAME_BYTES) throw new Error('Guest frame too large')
          for (const line of lines) {
            if (line.length > MAX_FRAME_BYTES) throw new Error('Guest frame too large')
            if (line) receive(JSON.parse(line))
          }
        }
        throw new Error('Bridge exited')
      }
      pump().catch(disconnected)
      const aborted = () => ready.reject(new Error('Aborted'))
      signal?.addEventListener('abort', aborted, { once: true })
      if (signal?.aborted) aborted()
      try { await ready.promise } finally { signal?.removeEventListener('abort', aborted) }

      let stopping
      let closing
      const sessionId = guest.id
      return {
        id: sessionId,
        policy: {
          runId, sessionId, harness, model, provider: providerId, upstream, maxCalls, enforcement: 'broker',
          isolation: 'sandbox', network: 'broker-only', credentials: 'run-scoped', shell, allowCreateDelete
        },
        transport: {
          output: agentOutput,
          ...(adapter && {
            relay: { baseUrl, token, home, contextTokens, maxOutputTokens },
            async launch({ args, env, stdin, files, repository }) {
              if (launched || stopping || closing) fail('policy_unavailable', 'CLI session already used')
              launched = true
              await send({ type: 'launch', args, env, stdin, files, repository })
              return exit.promise
            }
          }),
          write: data => send({ type: 'input', data: Buffer.from(data).toString('base64') }),
          stop() {
            relay.revoke()
            stopping ??= output(script(STOP, marker, root, ...pids)).then(() => agentOutput.end())
            return stopping
          }
        },
        workspace: {
          cwd,
          write: files => guest.writeFiles(
            Object.fromEntries(Object.entries(files).map(([path, value]) => [posix.join(cwd, path), value]))),
          async snapshot() {
            // Deleting the last file in a directory leaves the directory behind.
            const raw = JSON.parse(await output(script(SNAPSHOT, cwd, allowCreateDelete ? 'ignore' : 'report')))
            return Object.fromEntries(Object.entries(raw).map(([path, value]) => {
              if (value === null) return [path, null]
              try { return [path, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(value, 'base64'))] } catch {
                return [path, null]
              }
            }))
          }
        },
        async receipt() {
          relay.revoke()
          return {
            ...await relay.receipt(), final: true, runId, sessionId, provider: providerId, upstream,
            requestedModel: model, maxCalls
          }
        },
        close() {
          closing ??= destroy().then(done => ({ cleanup: done ? 'confirmed' : 'unconfirmed' }))
          return closing
        }
      }
    } catch (error) {
      const removed = guest ? await destroy() : !error?.details?.cleanupFailed
      if (signal?.aborted && signal.reason instanceof ExternalHarnessError) throw signal.reason
      // SDK errors can quote request headers, so report only the step, a status number and a code made of words.
      const http = error?.statusCode ?? error?.status
      const status = Number.isInteger(http) && http >= 400 && http < 600 ? `HTTP ${http}` : ''
      const code = [error?.apiCode, error?.code].find(value => typeof value === 'string' && /^[A-Za-z_]{1,40}$/.test(value))
      const reason = [status, code].filter(Boolean).join(' ')
      const allocatedId = guest?.id ?? error?.details?.sandboxId
      const label = typeof allocatedId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(allocatedId) ? ' ' + allocatedId : ''
      fail('connect_failed', `Sandbox setup failed at step "${step}"${reason && ` (${reason})`}${removed ? '' : `. Sandbox${label} may still be running`}`)
    }
  }
}
