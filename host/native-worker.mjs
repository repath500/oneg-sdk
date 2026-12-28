// Persistent Blood binary bridge running on a worker thread so the main thread
// can issue synchronous framed RPCs inside SQLite transactions without spawning
// a fresh OS process per decision.
import { spawn } from 'node:child_process'
import { workerData } from 'node:worker_threads'

const { bin, sab, reqOffset, reqMax, resOffset, resMax } = workerData
// ctrl layout (Int32Array):
// [0] reqSeq (-1 = shutdown), [1] binIndex, [2] byteLen (in: reqLen, out: resLen),
// [3] resSeq, [4] status (1 = ok, 2 = error, 3 = child exited without answering),
// [5..7] PID of the live child for each binary, 0 when there is none
const ctrl = new Int32Array(sab, 0, 8)
const bytes = new Uint8Array(sab)
const NAMES = ['resolve', 'next-step', 'broker']
const FRAME_MAGIC = 0x1e
const PID_SLOT = 5

const procs = new Map()
let lastHandled = 0

function startProc(name) {
  const child = spawn(bin + name, [], {
    env: { LANG: 'en_US.UTF-8' },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  const slot = PID_SLOT + NAMES.indexOf(name)
  const pid = child.pid ?? 0
  Atomics.store(ctrl, slot, pid)
  // The main thread writes the shutdown mark before it reads the PIDs. If it
  // missed this one, the mark is already visible here.
  if (Atomics.load(ctrl, 0) === -1) child.kill('SIGKILL')
  const state = { child, chunks: [], size: 0, pending: null, dead: false }
  child.stdout.on('data', chunk => {
    state.chunks.push(chunk)
    state.size += chunk.length
    pump(state)
  })
  const retire = () => {
    state.dead = true
    if (procs.get(name) === state) procs.delete(name)
  }
  const fail = () => {
    retire()
    if (!state.pending) return
    const { reject } = state.pending
    state.pending = null
    reject(Object.assign(new Error('Blood process exited unexpectedly'), { exited: true }))
  }
  child.on('error', fail)
  child.on('exit', () => {
    Atomics.compareExchange(ctrl, slot, pid, 0)
    retire()
  })
  // A child may answer and then exit. Its last output arrives before 'close'.
  child.on('close', fail)
  child.stdin.on('error', retire)
  procs.set(name, state)
  return state
}

function pump(state) {
  const req = state.pending
  if (!req || state.size < 4) return
  // The length is almost always in the first chunk. Join the rest only once.
  if (state.chunks[0].length < 4) state.chunks = [Buffer.concat(state.chunks)]
  const len = state.chunks[0].readUInt32LE(0)
  if (len > resMax) {
    state.pending = null
    try { state.child.kill() } catch {}
    req.reject(new Error('Response exceeds 8 MiB'))
    return
  }
  if (state.size < 4 + len) return
  const joined = state.chunks.length === 1 ? state.chunks[0] : Buffer.concat(state.chunks)
  const payload = joined.subarray(4, 4 + len)
  state.size -= 4 + len
  state.chunks = state.size ? [joined.subarray(4 + len)] : []
  state.pending = null
  req.resolve(payload)
}

function send(name, payload) {
  let state = procs.get(name)
  if (!state || state.dead) state = startProc(name)
  const header = Buffer.allocUnsafe(5)
  header[0] = FRAME_MAGIC
  header.writeUInt32LE(payload.byteLength, 1)
  return new Promise((resolve, reject) => {
    state.pending = { resolve, reject }
    state.child.stdin.write(header)
    state.child.stdin.write(payload)
  })
}

async function handleRequest(seq) {
  const name = NAMES[ctrl[1]]
  const reqLen = ctrl[2]
  if (!name || reqLen < 0 || reqLen > reqMax) {
    ctrl[2] = 0
    ctrl[4] = 2
    Atomics.store(ctrl, 3, seq)
    Atomics.notify(ctrl, 3)
    return
  }
  const payload = Buffer.from(bytes.subarray(reqOffset, reqOffset + reqLen))
  try {
    const response = await send(name, payload)
    bytes.set(response, resOffset)
    ctrl[2] = response.byteLength
    ctrl[4] = 1
  } catch (error) {
    ctrl[2] = 0
    ctrl[4] = error?.exited ? 3 : 2
  }
  Atomics.store(ctrl, 3, seq)
  Atomics.notify(ctrl, 3)
}

function waitLoop() {
  for (;;) {
    const cur = Atomics.load(ctrl, 0)
    if (cur === -1) {
      for (const proc of procs.values()) {
        try { proc.child.stdin.end() } catch {}
        try { proc.child.kill() } catch {}
      }
      return
    }
    if (cur > lastHandled) {
      lastHandled = cur
      handleRequest(cur).then(waitLoop)
      return
    }
    Atomics.wait(ctrl, 0, lastHandled)
  }
}

waitLoop()
