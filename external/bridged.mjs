// Turns a sandbox driver from ../sandboxes into a connector guest. Those drivers
// only run one command at a time, so the long-running bridge is started in the
// background and its stdin and stdout are moved through files. Every command sent
// here is safe to repeat, so one that the provider drops is simply sent again.
import { randomUUID } from 'node:crypto'
import { createBoatSandboxDriver } from '../sandboxes/boat.mjs'
import { createDaytonaSandboxDriver } from '../sandboxes/daytona.mjs'
import { createDockerSandboxDriver, nodeHost } from '#oneg-runtime'
import { createFlySandboxDriver } from '../sandboxes/fly.mjs'
import { createModalSandboxDriver } from '../sandboxes/modal.mjs'

export const BRIDGED_DRIVERS = {
  boat: createBoatSandboxDriver,
  daytona: createDaytonaSandboxDriver,
  ...(nodeHost && { docker: createDockerSandboxDriver }),
  fly: createFlySandboxDriver,
  modal: createModalSandboxDriver
}

// Sizes before base64. A command line holds 64 KiB and a command returns 256 KiB.
const SEND = 32 << 10
const RECEIVE = 128 << 10
const ATTEMPTS = 4
// Enough for the 8 MiB workspace after base64 and JSON path overhead.
const MAX_EXEC_BYTES = 24 << 20

// Fly policies require at least one allowed port. Keep the bridge and all
// descendants in a separate loopback-only network namespace there.
const FLY_PREFIX = [
  'unshare', '--user', '--map-current-user', '--net', '--',
  'sh', '-ec', 'ip link set lo up; exec "$@"', 'oneg'
]

// Runs one command and keeps its output in a file, however long it is.
const RUN = `
const { spawnSync } = require('node:child_process')
const { closeSync, openSync, statSync } = require('node:fs')
const [out, cmd, ...args] = process.argv.slice(1)
const fd = openSync(out, 'w', 0o600)
const { status } = spawnSync(cmd, args, { stdio: ['ignore', fd, 'ignore'] })
closeSync(fd)
process.stdout.write(JSON.stringify({ exitCode: status ?? 1, size: statSync(out).size }))
`

const SLICE = `
const { openSync, readSync } = require('node:fs')
const [path, at, length] = process.argv.slice(1)
const data = Buffer.alloc(Number(length))
process.stdout.write(data.subarray(0, readSync(openSync(path), data, 0, data.length, Number(at))).toString('base64'))
`

// Writing at a fixed position gives the same file when it is repeated.
const PUT = `
const { closeSync, mkdirSync, openSync, writeSync } = require('node:fs')
const [path, at, data] = process.argv.slice(1)
mkdirSync(require('node:path').dirname(path), { recursive: true })
const fd = openSync(path, at === '0' ? 'w' : 'r+', 0o600)
const bytes = Buffer.from(data, 'base64')
for (let offset = 0; offset < bytes.length;) {
  const count = writeSync(fd, bytes, offset, bytes.length - offset, Number(at) + offset)
  if (!count) process.exit(1)
  offset += count
}
closeSync(fd)
`

// Feeds numbered input files to the command in order and collects its output.
const SUPERVISE = `
const { spawn } = require('node:child_process')
const { appendFileSync, readFileSync, unlinkSync, writeFileSync } = require('node:fs')
const [dir, cmd, ...args] = process.argv.slice(1)
writeFileSync(dir + '/pid', String(process.pid))
const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'ignore'] })
child.stdin.on('error', () => {})
child.stdout.on('data', data => appendFileSync(dir + '/out', data))
let next = 0
const feed = setInterval(() => {
  for (;;) {
    let data
    try { data = readFileSync(dir + '/in-' + next) } catch { return }
    child.stdin.write(data)
    unlinkSync(dir + '/in-' + next++)
  }
}, 20)
const exit = () => { clearInterval(feed); writeFileSync(dir + '/exit', '') }
child.on('error', exit)
child.on('close', exit)
`

// Making the directory fails the second time, so the command starts once.
const START = `
const { spawn } = require('node:child_process')
const { mkdirSync, writeFileSync } = require('node:fs')
const [dir, supervise, env, ...command] = process.argv.slice(1)
try { mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (error.code === 'EEXIST') process.exit(0); throw error }
writeFileSync(dir + '/out', '')
spawn(process.execPath, ['-e', supervise, dir, ...command], {
  detached: true, stdio: 'ignore', env: { ...process.env, ...JSON.parse(env) }
}).unref()
`

const SEND_INPUT = `
const { renameSync, writeFileSync } = require('node:fs')
const [dir, name, data] = process.argv.slice(1)
writeFileSync(dir + '/' + name + '.tmp', Buffer.from(data, 'base64'))
renameSync(dir + '/' + name + '.tmp', dir + '/' + name)
`

// Waits in the guest for output, so a quiet command costs few round trips.
const RECEIVE_OUTPUT = `
const { existsSync, openSync, readFileSync, readSync, statSync } = require('node:fs')
const [dir, at, length] = process.argv.slice(1)
const start = Date.now()
const alive = () => {
  let pid
  try { pid = Number(readFileSync(dir + '/pid', 'utf8')) } catch { return Date.now() - start < 3000 }
  try { process.kill(pid, 0) } catch { return false }
  try { return !/\\) Z /.test(readFileSync('/proc/' + pid + '/stat', 'utf8')) } catch { return true }
}
const poll = () => {
  const ended = existsSync(dir + '/exit') || !alive()
  const size = statSync(dir + '/out').size
  if (size <= Number(at) && !ended && Date.now() - start < 5000) return setTimeout(poll, 20)
  const data = Buffer.alloc(Math.min(Math.max(0, size - Number(at)), Number(length)))
  if (data.length && readSync(openSync(dir + '/out'), data, 0, data.length, Number(at)) !== data.length) process.exit(1)
  process.stdout.write(JSON.stringify({ data: data.toString('base64'), done: ended && Number(at) + data.length >= size }))
}
poll()
`

/** `driver` is any object with `create({ runId, timeoutMs, signal })` that returns `{ id, run, close }`. */
export function bridgedDriver(driver) {
  return {
    async create({ runId, timeoutMs, signal, onAllocated }) {
      const sandbox = await driver.create({ runId, timeoutMs, signal, onAllocated })
      const lifetime = new AbortController()
      const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal

      async function call(source, args, commandTimeoutMs = 60_000, commandSignal = active) {
        for (let attempt = 1; ; attempt++) {
          commandSignal.throwIfAborted()
          try {
            const result = await sandbox.run({
              signal: commandSignal,
              cmd: 'node', args: ['-e', source, '--', ...args.map(String)], timeoutMs: commandTimeoutMs
            })
            if (result.exitCode !== 0) throw Object.assign(new Error('Guest command failed'), { final: true })
            return result.stdout
          } catch (error) {
            const transient = error?.retryable !== false || error.statusCode === 409
            if (error?.final || !transient || commandSignal.aborted || attempt === ATTEMPTS) throw error
            await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt))
          }
        }
      }

      async function put(path, content) {
        const bytes = Buffer.from(content)
        let at = 0
        do {
          await call(PUT, [path, at, bytes.subarray(at, at + SEND).toString('base64')])
          at += SEND
        } while (at < bytes.length)
      }

      return {
        id: sandbox.id,
        async exec({ cmd, args, cleanup = false }) {
          // Cancellation must interrupt uploads and polls without blocking STOP.
          const commandSignal = cleanup ? lifetime.signal : active
          const out = `/tmp/oneg-out-${randomUUID()}`
          const { exitCode, size } = JSON.parse(await call(RUN, [out, cmd, ...args], 180_000, commandSignal))
          if (!Number.isInteger(exitCode) || !Number.isSafeInteger(size) || size < 0 || size > MAX_EXEC_BYTES) {
            throw new Error('Invalid or oversized guest output')
          }
          const chunks = []
          for (let at = 0; at < size; at += RECEIVE) {
            const length = Math.min(RECEIVE, size - at)
            const chunk = Buffer.from(await call(SLICE, [out, at, length], 60_000, commandSignal), 'base64')
            if (chunk.length !== length) throw new Error('Incomplete guest output')
            chunks.push(chunk)
          }
          return { exitCode, stdout: Buffer.concat(chunks).toString('utf8') }
        },
        async spawn({ cmd, args, env }) {
          const dir = `/tmp/oneg-pipe-${randomUUID()}`
          const prefix = driver.id === 'fly' ? FLY_PREFIX : []
          await call(START, [dir, SUPERVISE, JSON.stringify(env ?? {}), ...prefix, cmd, ...args])
          let sent = 0
          return {
            async write(data) {
              const bytes = Buffer.from(data)
              for (let at = 0; at < bytes.length; at += SEND) {
                await call(SEND_INPUT, [dir, `in-${sent++}`, bytes.subarray(at, at + SEND).toString('base64')])
              }
            },
            output: (async function * () {
              let at = 0
              while (!active.aborted) {
                let frame
                try { frame = JSON.parse(await call(RECEIVE_OUTPUT, [dir, at, RECEIVE])) } catch (error) {
                  if (active.aborted) return
                  throw error
                }
                const data = Buffer.from(frame.data, 'base64')
                at += data.length
                if (data.length) yield data
                if (frame.done) return
              }
            })()
          }
        },
        async writeFiles(files) {
          for (const [path, content] of Object.entries(files)) await put(path, content)
        },
        // A missing user namespace or ip utility must fail before any workspace upload.
        async lockNetwork() {
          if (driver.id !== 'fly') return true
          const [cmd, ...args] = FLY_PREFIX
          return (await this.exec({ cmd, args: [...args, 'true'] })).exitCode === 0
        },
        async destroy() {
          lifetime.abort()
          await sandbox.close()
        }
      }
    }
  }
}
