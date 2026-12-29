// Host overhead on a larger workspace, offline: 300 files, 2.4 MB, a file database,
// and a scripted model that reads, edits and runs a command. No network, no sandbox.
//
//   node examples/bench-workspace.mjs [path to the host/launch.mjs of an older checkout]
//
// SYNCHRONOUS=FULL measures with the stricter SQLite setting, the only one before v0.4.0.
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , other] = process.argv
const { launch } = await import(other ? pathToFileURL(path.resolve(other)).href : '../host/launch.mjs')
const TURNS = 45
const RUNS = 9
const name = i => `src/file${String(i).padStart(3, '0')}.mjs`
const files = Object.fromEntries(Array.from({ length: 300 }, (_, i) =>
  [name(i), `export const value${i} = 0\n` + `// line of file ${i} with some ordinary text in it\n`.repeat(160)]))

const uploaded = { files: 0, bytes: 0 }
const sandbox = {
  id: 'docker',
  async create({ onAllocated }) {
    onAllocated?.('memory')
    return {
      id: 'memory', readFile: async () => '', deleteFile: async () => {}, close: async () => {},
      async writeFiles(map) {
        for (const text of Object.values(map)) { uploaded.files++; uploaded.bytes += text.length }
      },
      run: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' })
    }
  }
}
function model() {
  let turn = 0
  return {
    id: 'openai-direct',
    async complete({ model }) {
      const i = turn++
      // Read 15 files, then ten rounds of edit, command, read another file.
      const round = Math.floor((i - 15) / 3)
      const [tool, args] = i < 15 ? ['read', { path: name(i) }] : [
        ['apply_patch', { path: name(round), before: `value${round} = 0`, after: `value${round} = 1` }],
        ['exec', { cmd: 'node', args: [String(i)] }],
        ['read', { path: name(round + 15) }]
      ][(i - 15) % 3]
      const usage = { inputTokens: 1, outputTokens: 1 }
      if (i === TURNS) return { model, usage, fact: { kind: 'done', callId: '', name: '', args: 'Done' } }
      return { model, usage, fact: { kind: 'call', callId: `c${i}`, name: tool, args: JSON.stringify(args) } }
    }
  }
}

const temp = mkdtempSync(path.join(tmpdir(), 'oneg-bench-'))
const times = []
let databaseBytes = 0
try {
  for (let i = 0; i < RUNS; i++) {
    const database = path.join(temp, `${i}.db`)
    Object.assign(uploaded, { files: 0, bytes: 0 })
    const started = performance.now()
    const job = await launch({
      files, task: 'Edit', model: 'm', provider: model(), sandbox, database, exec: { allow: ['node'] },
      verifyMode: 'none', modelCalls: 60, multiTool: true, ...(!other && { enhancedTools: true, syncMode: 'delta', synchronous: process.env.SYNCHRONOUS })
    })
    const { outcome, reason, usage, patch } = await job.wait()
    if (outcome !== 'succeeded') throw new Error(`${outcome}: ${reason} after ${usage.modelCalls} calls`)
    for (let k = 0; k < 10; k++) if (!patch.includes(`+export const value${k} = 1`)) throw new Error(`edit ${k} was not saved`)
    await job.close()
    // The first run also starts the native processes.
    if (i > 0) times.push(performance.now() - started)
    databaseBytes = statSync(database).size
  }
} finally { rmSync(temp, { recursive: true, force: true }) }
times.sort((a, b) => a - b)
console.log(JSON.stringify({
  files: 300, workspaceBytes: Object.values(files).reduce((sum, text) => sum + text.length, 0), modelCalls: TURNS + 1, samples: times.length,
  medianMs: Number(times[times.length >> 1].toFixed(1)), maxMs: Number(times.at(-1).toFixed(1)),
  uploadedFiles: uploaded.files, uploadedBytes: uploaded.bytes, databaseBytes
}, null, 2))
