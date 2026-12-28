// Fixed local executables only. Tool and model output is data, never a command.
import { execFile, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

const bin = fileURLToPath(new URL('../bin/', import.meta.url))
const workerPath = new URL('./native-worker.mjs', import.meta.url)

const MAX_REQ_BYTES = 8 * 1024 * 1024
const MAX_RES_BYTES = 8 * 1024 * 1024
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
  const current = { worker, ctrl, reqBuf, resBuf, seq: 0 }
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

function invoke(binary, input) {
  const request = JSON.stringify(input)
  const byteLen = Buffer.byteLength(request, 'utf8')
  if (byteLen > MAX_REQ_BYTES) throw new Error('Offline input exceeds 8 MiB')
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
export const nextStep = (maxCalls, facts, externalTools) =>
  invoke('next-step', externalTools?.length ? { maxCalls, facts, externalTools } : { maxCalls, facts })
export const broker = (files, { name, args }) => invoke('broker', { files, name, args })

// Read-only calls run against the same snapshot, preserving caller order.
export async function readBatch(files, paths, signal) {
  if (process.env.BLOOD_NATIVE_MODE === 'oneshot') {
    return Promise.all(paths.map(async path => {
      const input = JSON.stringify({ files, name: 'read', args: JSON.stringify({ path }) })
      const stdout = await new Promise((resolve, reject) => {
        const child = execFile(bin + 'broker', [], {
          signal, timeout: TIMEOUT_MS, maxBuffer: MAX_RES_BYTES, env: { LANG: 'en_US.UTF-8' }
        }, (error, output) => error ? reject(error) : resolve(output))
        child.stdin.on('error', reject)
        child.stdin.end(input)
      })
      const result = JSON.parse(stdout)
      if (result.kind === 'reject') return { path, error: result.code }
      if (result.kind !== 'result') throw new Error('Invalid read response')
      return { path, ...JSON.parse(result.output) }
    }))
  }
  const out = []
  for (const path of paths) {
    signal?.throwIfAborted()
    const result = broker(files, { name: 'read', args: JSON.stringify({ path }) })
    if (result.kind === 'reject') out.push({ path, error: result.code })
    else if (result.kind === 'result') out.push({ path, ...JSON.parse(result.output) })
    else throw new Error('Invalid read response')
  }
  return out
}
