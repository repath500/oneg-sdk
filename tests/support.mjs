// Shared by the tests: a sandbox made of a real folder and real processes, and a
// model that follows a script. The folder is not isolated, so only trusted code may
// run in it.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const temps = new Set()
process.on('exit', () => { for (const folder of temps) rmSync(folder, { recursive: true, force: true }) })
export function tempDir(name = 'oneg-test-') {
  const folder = mkdtempSync(path.join(tmpdir(), name))
  temps.add(folder)
  return folder
}

export function writeTree(root, files) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
  return root
}

/** A PATH that holds only node, to see what happens in an image without git. */
export function nodeOnlyPath() {
  const folder = tempDir('oneg-bin-')
  symlinkSync(process.execPath, path.join(folder, 'node'))
  return folder
}

/**
 * @param {{ PATH?: string, onRun?: (input: any, root: string) => any }} [options]
 */
export function folderSandbox({ PATH = process.env.PATH, onRun } = {}) {
  const stats = { created: 0, closed: 0, written: [], runs: [], roots: [] }
  return {
    id: 'docker', stats,
    async create({ onAllocated }) {
      const root = tempDir('oneg-guest-')
      const id = `folder-${++stats.created}`
      stats.roots.push(root)
      onAllocated?.(id)
      return {
        id,
        async writeFiles(files) {
          stats.written.push(Object.keys(files))
          writeTree(root, files)
        },
        async readFile(file) { return readFileSync(path.join(root, file), 'utf8') },
        async deleteFile(file) { rmSync(path.join(root, file), { force: true }) },
        async listFiles() {
          return readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
            .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)))
        },
        async run({ cmd, args, onStdout, signal }) {
          stats.runs.push([cmd, ...args])
          const own = await onRun?.({ cmd, args }, root)
          if (own) return own
          return new Promise((resolve, reject) => {
            const child = spawn(cmd, args, { cwd: root, env: { PATH, HOME: root }, signal })
            const out = { stdout: '', stderr: '' }
            child.stdout.on('data', part => { out.stdout += part; onStdout?.(String(part)) })
            child.stderr.on('data', part => { out.stderr += part })
            child.on('error', reject)
            child.on('close', exitCode => resolve({ exitCode, ...out }))
          })
        },
        async close() {
          stats.closed++
          if (existsSync(root)) rmSync(root, { recursive: true })
        }
      }
    }
  }
}

/** Records each request. A step is a list of [tool, args] calls, a text, or a function of the request. */
export function scriptedModel(steps, { id = 'openrouter', prefix = 't', usage = { inputTokens: 100, outputTokens: 10 } } = {}) {
  const requests = []
  let turn = 0
  return {
    id, upstream: 'test', requests,
    async complete(input) {
      requests.push({ ...input, facts: structuredClone(input.facts) })
      let step = steps[turn++] ?? 'Done.'
      if (typeof step === 'function') step = await step(input)
      if (typeof step === 'string') return { model: input.model, usage, fact: { kind: 'done', callId: '', name: '', args: step } }
      const facts = step.map(([name, args], i) => ({ kind: 'call', callId: `${prefix}${turn}c${i}`, name, args: JSON.stringify(args) }))
      return { model: input.model, usage, fact: facts[0], ...(facts.length > 1 && { facts }) }
    }
  }
}

/** The parsed results of the tools so far, by call ID. */
export const resultsOf = facts => Object.fromEntries(facts.filter(({ kind }) => kind === 'result')
  .map(({ callId, args }) => [callId, JSON.parse(args)]))
