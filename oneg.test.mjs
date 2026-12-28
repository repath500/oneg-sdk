import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { oneg, parseModelString, parseSandboxString } from './oneg.mjs'
import { launch } from './host/launch.mjs'

function mockSandbox(id = 'boat') {
  let created = 0
  let closed = 0
  const events = []
  return {
    id,
    get stats() { return { created, closed, events } },
    async create({ runId, onAllocated }) {
      created += 1
      const vmId = `${id}_vm_${created}`
      events.push(`create:${runId}`)
      onAllocated?.(vmId)
      const files = new Map()
      return {
        id: vmId,
        async writeFiles(map) {
          for (const [k, v] of Object.entries(map)) files.set(k, v)
        },
        async readFile(p) {
          if (!files.has(p)) throw new Error('ENOENT: ' + p)
          return files.get(p)
        },
        async run({ cmd }) {
          events.push(`run:${cmd}`)
          return { exitCode: 0, stdout: 'ok\n', stderr: '' }
        },
        async close() {
          closed += 1
          events.push(`close:${runId}`)
        }
      }
    }
  }
}

function scriptedProvider(steps, { id = 'openrouter', upstream = 'tencent' } = {}) {
  let i = 0
  return {
    id,
    upstream,
    async complete(input) {
      const s = steps[i++]
      if (!s) {
        return {
          model: input.model,
          usage: { inputTokens: 80, outputTokens: 15 },
          fact: { kind: 'done', callId: '', name: '', args: 'Done.' }
        }
      }
      return typeof s === 'function' ? s(input) : s
    }
  }
}

test('parseModelString and parseSandboxString parse compact shorthands cleanly', () => {
  assert.deepEqual(parseModelString('openrouter/tencent/hy4.1-flash'), {
    providerId: 'openrouter',
    model: 'tencent/hy4.1-flash',
    upstream: 'tencent'
  })
  assert.deepEqual(parseModelString('anthropic/claude-sonnet-4-6'), {
    providerId: 'anthropic',
    model: 'claude-sonnet-4-6'
  })
  assert.deepEqual(parseModelString('openai/gpt-4.1-mini'), {
    providerId: 'openai-responses',
    model: 'gpt-4.1-mini'
  })
  assert.deepEqual(parseModelString('groq/llama-3.3-70b-versatile'), {
    providerId: 'groq',
    model: 'llama-3.3-70b-versatile'
  })
  assert.deepEqual(parseModelString('ollama/qwen2.5-coder:32b'), {
    providerId: 'ollama',
    model: 'qwen2.5-coder:32b'
  })
  assert.deepEqual(parseSandboxString('boat:small'), { id: 'boat', tier: 'small' })
  assert.deepEqual(parseSandboxString('daytona:large'), { id: 'daytona', tier: 'large' })
  assert.deepEqual(parseSandboxString('docker'), { id: 'docker' })
})

test('oneg() runs cleanly from dir, prewarms dev sandbox, verifies, and cleans up all VMs', async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'oneg-dx-'))
  writeFileSync(path.join(tmpDir, 'math.mjs'), 'export const double = x => x + x + 1\n')
  const sandbox = mockSandbox('boat')
  const provider = scriptedProvider([
    {
      model: 'tencent/hy4.1-flash',
      usage: { inputTokens: 90, outputTokens: 25 },
      fact: {
        kind: 'call',
        callId: 'c1',
        name: 'apply_patch',
        args: JSON.stringify({
          path: 'math.mjs',
          before: 'export const double = x => x + x + 1\n',
          after: 'export const double = x => x * 2\n'
        })
      }
    },
    {
      model: 'tencent/hy4.1-flash',
      usage: { inputTokens: 110, outputTokens: 20 },
      fact: {
        kind: 'call',
        callId: 'c2',
        name: 'exec',
        args: JSON.stringify({ cmd: 'node', args: ['-e', 'console.log(1)'] })
      }
    },
    {
      model: 'tencent/hy4.1-flash',
      usage: { inputTokens: 120, outputTokens: 15 },
      fact: { kind: 'done', callId: '', name: '', args: 'Fixed double().' }
    }
  ])

  try {
    const res = await oneg('Fix double() in math.mjs', {
      dir: tmpDir,
      model: 'openrouter/tencent/hy4.1-flash',
      provider,
      sandbox,
      test: 'node --version',
      budget: 0.05,
      prewarm: true
    })
    assert.equal(res.ok, true)
    assert.equal(res.verified, true)
    assert.equal(res.cleanup, 'confirmed')
    assert.match(res.patch, /\+export const double = x => x \* 2/)
    assert.equal(typeof res.costUSD, 'number')
    assert.equal(sandbox.stats.created, sandbox.stats.closed)
    assert.equal(sandbox.stats.created, 2) // 1 prewarmed dev VM + 1 fresh verification VM
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('oneg.agent() and oneg.parallel() run multiple isolated agents concurrently', async () => {
  const makeAgent = () => oneg.agent({
    model: 'openrouter/tencent/hy4.1-flash',
    prewarm: false
  })
  const coder = makeAgent()

  const results = await coder.parallel([
    {
      task: 'Fix a.mjs',
      files: { 'a.mjs': 'export const a = 0\n' },
      provider: scriptedProvider([
        {
          model: 'tencent/hy4.1-flash',
          usage: { inputTokens: 50, outputTokens: 15 },
          fact: {
            kind: 'call',
            callId: 'a1',
            name: 'apply_patch',
            args: JSON.stringify({ path: 'a.mjs', before: 'export const a = 0\n', after: 'export const a = 1\n' })
          }
        }
      ]),
      sandbox: mockSandbox('boat')
    },
    {
      task: 'Fix b.mjs',
      files: { 'b.mjs': 'export const b = 0\n' },
      provider: scriptedProvider([
        {
          model: 'tencent/hy4.1-flash',
          usage: { inputTokens: 50, outputTokens: 15 },
          fact: {
            kind: 'call',
            callId: 'b1',
            name: 'apply_patch',
            args: JSON.stringify({ path: 'b.mjs', before: 'export const b = 0\n', after: 'export const b = 2\n' })
          }
        }
      ]),
      sandbox: mockSandbox('boat')
    }
  ], { concurrency: 2 })

  assert.equal(results.length, 2)
  assert.equal(results[0].ok, true)
  assert.equal(results[1].ok, true)
  assert.match(results[0].patch, /\+export const a = 1/)
  assert.match(results[1].patch, /\+export const b = 2/)
})

test('launch() supports Symbol.asyncDispose for automatic cleanup', async () => {
  const sandbox = mockSandbox('boat')
  const job = await launch({
    files: { 'x.mjs': 'export const x = 1\n' },
    task: 'No-op check',
    model: 'tencent/hy4.1-flash',
    provider: scriptedProvider([]),
    sandbox
  })
  assert.equal(typeof job[Symbol.asyncDispose], 'function')
  const res = await job.wait()
  assert.equal(res.outcome, 'succeeded')
  await job[Symbol.asyncDispose]()
  assert.equal(sandbox.stats.created, sandbox.stats.closed)
})
