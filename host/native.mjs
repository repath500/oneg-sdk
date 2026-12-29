// Fixed local executables only. Tool and model output is data, never a command.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

const bin = fileURLToPath(new URL('../bin/', import.meta.url))
const workerPath = new URL('./native-worker.mjs', import.meta.url)

const MIB = 1024 * 1024
const MAX_REQ_BYTES = 16 * MIB
const MAX_RES_BYTES = 16 * MIB
/** The limit nextStep() has always had. The host's own replay uses the full 16 MiB. */
const MAX_DIRECT_BYTES = 8 * MIB
const TIMEOUT_MS = 5000
const REQ_OFFSET = 64
const RES_OFFSET = REQ_OFFSET + MAX_REQ_BYTES
// Shared with native-worker.mjs: response statuses, and the first of one PID slot per binary.
const STATUS_OK = 1
const STATUS_EXITED = 3
const PID_SLOT = 5
const BIN_INDEX = { resolve: 0, 'next-step': 1, broker: 2 }

const encoder = new TextEncoder()
const decoder = new TextDecoder()

let bridge = null

function getBridge() {
  if (bridge) return bridge
  const sab = new SharedArrayBuffer(RES_OFFSET + MAX_RES_BYTES)
  const ctrl = new Int32Array(sab, 0, 8)
  const reqBuf = Buffer.from(sab, REQ_OFFSET, MAX_REQ_BYTES)
  const resBuf = Buffer.from(sab, RES_OFFSET, MAX_RES_BYTES)
  const worker = new Worker(workerPath, {
    execArgv: [],
    workerData: { bin, sab, reqOffset: REQ_OFFSET, reqMax: MAX_REQ_BYTES, resOffset: RES_OFFSET, resMax: MAX_RES_BYTES }
  })
  worker.unref()
  const current = { worker, ctrl, reqBuf, resBuf, seq: 0, held: new Map() }
  worker.on('exit', () => {
    if (bridge === current) bridge = null
  })
  bridge = current
  return current
}

// Terminating a worker does not stop its child processes, and a hung one never
// sees its stdin close. Kill them first. The worker clears a slot when its
// child exits, so a live slot cannot name a reused PID.
function resetBridge() {
  if (!bridge) return Promise.resolve()
  const { ctrl, worker } = bridge
  bridge = null
  Atomics.store(ctrl, 0, -1)
  Atomics.notify(ctrl, 0)
  for (const index of Object.values(BIN_INDEX)) {
    const pid = Atomics.exchange(ctrl, PID_SLOT + index, 0)
    if (pid > 0) try { process.kill(pid, 'SIGKILL') } catch {}
  }
  return worker.terminate().then(() => {}, () => {})
}

// Stop the worker and its Blood processes. A later call starts a new bridge.
export const closeNativeBridge = () => resetBridge()

function invokeOneShot(binary, request) {
  const output = execFileSync(bin + binary, [], {
    input: request, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: MAX_RES_BYTES,
    env: { LANG: 'en_US.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe']
  })
  return JSON.parse(output)
}

function invoke(binary, input, limit = MAX_REQ_BYTES) {
  const request = JSON.stringify(input)
  const byteLen = Buffer.byteLength(request, 'utf8')
  if (byteLen > limit) throw new Error(`Offline input exceeds ${limit / MIB} MiB`)
  if (process.env.BLOOD_NATIVE_MODE === 'oneshot') return invokeOneShot(binary, request)
  const index = BIN_INDEX[binary]
  if (index === undefined) throw new Error('Unknown native binary')
  let status = exchange(binary, index, request, byteLen)
  // Every call is a pure function of its input, so a child that died, most often
  // while idle, is safe to replace and ask once more.
  if (status === STATUS_EXITED) status = exchange(binary, index, request, byteLen)
  if (status !== STATUS_OK) {
    resetBridge()
    throw new Error(`Native ${binary} failed`)
  }
  const { ctrl, resBuf } = bridge
  return JSON.parse(resBuf.toString('utf8', 0, ctrl[2]))
}

// One request and its response through shared memory. Returns the status.
function exchange(binary, index, request, byteLen) {
  if (bridge?.seq >= 0x7fffffff) resetBridge()
  const state = getBridge()
  const { ctrl, reqBuf } = state
  const prev = state.seq
  const next = ++state.seq
  reqBuf.utf8Write(request, 0, byteLen)
  ctrl[1] = index
  ctrl[2] = byteLen
  Atomics.store(ctrl, 0, next)
  Atomics.notify(ctrl, 0)
  const waited = Atomics.wait(ctrl, 3, prev, TIMEOUT_MS)
  if (waited === 'timed-out') {
    resetBridge()
    throw new Error(`Native ${binary} timed out`)
  }
  return ctrl[4]
}

export const resolveChoice = choice => invoke('resolve', choice)
const step = (limit, maxCalls, facts, externalTools) =>
  invoke('next-step', externalTools?.length ? { maxCalls, facts, externalTools } : { maxCalls, facts }, limit)
export const nextStep = (...input) => step(MAX_DIRECT_BYTES, ...input)

// The reducer compares results with each other and looks at how they begin. A
// digest answers both, so a long history does not resend every file it read.
const SLIM_ABOVE = 512
const MAX_RESULT_BYTES = 4 * MIB
const slimFacts = new WeakMap()
function slim(fact) {
  if (fact.kind !== 'result' || fact.args.length <= SLIM_ABOVE) return fact
  let small = slimFacts.get(fact)
  if (!small) {
    // An oversized result must still reach the reducer, which stops the run.
    const oversized = Buffer.byteLength(fact.args) > MAX_RESULT_BYTES
    const start = fact.args.startsWith('{"error":') ? '{"error":' : ''
    small = oversized ? fact : { ...fact, args: start + 'sha256:' + createHash('sha256').update(fact.args).digest('hex') }
    slimFacts.set(fact, small)
  }
  return small
}
/** nextStep() for a committed history. Facts must not change after they are passed in. */
export const replayStep = (maxCalls, facts, externalTools) =>
  step(MAX_REQ_BYTES, maxCalls, facts.map(slim), externalTools)

export const broker = (files, { name, args }) => invoke('broker', { files, name, args })

// ---- Workspace session ----
//
// The broker process keeps the last two workspaces, so a tool call sends its
// arguments and not every file. Each entries array gets a number that is never
// reused, and the number is the generation the broker checks. An array that
// came from another one by a known edit sends only that edit.

const MAX_HELD = 2
const MAX_BATCH_READS = 12
/** Below this, sending the files costs less than a second round trip. */
const INLINE_BYTES = 8192
const versions = new WeakMap()
let lastVersion = 0

function versionOf(entries) {
  let version = versions.get(entries)
  if (!version) {
    let bytes = 0
    for (const { text } of entries) bytes += text.length
    version = { id: ++lastVersion, bytes }
    versions.set(entries, version)
  }
  return version
}

/** Records that `next` is `base` with `changed` written and `removed` deleted. */
export function deriveEntries(base, next, changed, removed = []) {
  versionOf(next).delta = { base: versionOf(base).id, changed, removed }
  return next
}

function session(workspaceId, entries, request) {
  const { id: generation, bytes, delta } = versionOf(entries)
  const full = () => invoke('broker', { ...request, workspaceId, generation, files: entries })
  if (process.env.BLOOD_NATIVE_MODE === 'oneshot') return full()
  const { held } = getBridge()
  const remember = () => {
    held.delete(workspaceId)
    held.set(workspaceId, generation)
    if (held.size > MAX_HELD) held.delete(held.keys().next().value)
  }
  let known = held.get(workspaceId) === generation
  if (!known && delta && bytes > INLINE_BYTES && held.get(workspaceId) === delta.base) {
    const patched = invoke('broker', {
      op: 'patch', workspaceId, generation, base: delta.base, files: delta.changed, removed: delta.removed
    })
    known = patched.kind === 'loaded'
  }
  let reply = known ? invoke('broker', { ...request, workspaceId, generation }) : full()
  // The broker may have restarted or dropped the workspace. Send it again once.
  if (reply.kind === 'cache_miss') reply = full()
  if (reply.kind === 'cache_miss') throw new Error('Broker lost the workspace')
  if (bridge) remember()
  return reply
}

/** broker() for a workspace that will be asked again. `entries` must not change. */
export const callTool = (workspaceId, entries, { name, args }, { lenient = false } = {}) =>
  // Neither tool looks at a file.
  name === 'exec' || name === 'run_recipe'
    ? broker([], { name, args })
    : session(workspaceId, entries, { op: 'call', name, args, ...(lenient && { lenient }) })

/** Reads files in caller order. A file that cannot be read becomes `{ path, error }`. */
export async function readBatch(files, paths, signal, workspaceId = 'batch') {
  const out = []
  for (let i = 0; i < paths.length; i += MAX_BATCH_READS) {
    signal?.throwIfAborted()
    const reply = session(workspaceId, files, { op: 'batch_read', paths: paths.slice(i, i + MAX_BATCH_READS) })
    if (reply.kind !== 'batch') throw new Error('Invalid read response')
    for (const { path, text, digest, error } of reply.results) out.push(error ? { path, error } : { path, text, digest })
  }
  return out
}
