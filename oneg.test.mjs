import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { oneg, parseModelString, parseSandboxString } from './oneg.mjs'
import { launch } from './host/launch.mjs'

function mockSandbox(id = 'boat') {
  let created = 0
  let closed = 0
  let readFileCalls = 0
  const events = []
  return {
    id,
    get stats() { return { created, closed, readFileCalls, events } },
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
          readFileCalls += 1
          if (!files.has(p)) throw new Error('ENOENT: ' + p)
          return files.get(p)
        },
        async deleteFile(p) {
          files.delete(p)
        },
        async run({ cmd, onStdout }) {
          events.push(`run:${cmd}`)
          onStdout?.('live-ok\n')
          return { exitCode: 0, stdout: 'live-ok\n', stderr: '' }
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
    model: 'tencent/hy4.1-flash'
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

test('oneg() skips verification VM when no test/verify is requested (0 VMs) and applies edits to disk', async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'oneg-fast-'))
  mkdirSync(path.join(tmpDir, 'src'), { recursive: true })
  mkdirSync(path.join(tmpDir, 'docs'), { recursive: true })
  writeFileSync(path.join(tmpDir, 'src/math.mjs'), 'export const add = (a, b) => a - b\n')
  writeFileSync(path.join(tmpDir, 'docs/notes.md'), 'ignore me\n')

  const sandbox = mockSandbox('boat')
  const toolEvents = []
  const provider = scriptedProvider([
    {
      model: 'tencent/hy4.1-flash',
      usage: { inputTokens: 80, outputTokens: 20 },
      fact: {
        kind: 'call',
        callId: 'c1',
        name: 'apply_patch',
        args: JSON.stringify({
          path: 'src/math.mjs',
          before: 'export const add = (a, b) => a - b\n',
          after: 'export const add = (a, b) => a + b\n'
        })
      }
    }
  ])

  try {
    const res = await oneg('Fix add()', {
      dir: tmpDir,
      include: ['src/**'],
      model: 'openrouter/tencent/hy4.1-flash',
      provider,
      sandbox,
      apply: true,
      onTool: evt => toolEvents.push(evt.kind)
    })
    assert.equal(res.ok, true)
    assert.equal(res.verified, false)
    assert.equal(res.verification.status, 'skipped')
    assert.equal(sandbox.stats.created, 0) // Zero wasted VMs!
    assert.deepEqual(res.changedFiles, ['src/math.mjs'])
    assert.equal(res.files['docs/notes.md'], undefined) // Filtered by include glob
    assert.equal(readFileSync(path.join(tmpDir, 'src/math.mjs'), 'utf8'), 'export const add = (a, b) => a + b\n')
    assert.ok(toolEvents.includes('tool.started') && toolEvents.includes('tool.finished'))
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('oneg() reuses prewarmed dev VM for fast verification (1 VM total, 0 readback calls) and streams exec output', async () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'oneg-reuse-'))
  writeFileSync(path.join(tmpDir, 'math.mjs'), 'export const double = x => x + x + 1\n')
  const sandbox = mockSandbox('boat')
  const execChunks = []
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
      verifyMode: 'reuse',
      budget: 0.05,
      prewarm: true,
      onExecOutput: e => execChunks.push(e.chunk)
    })
    assert.equal(res.ok, true)
    assert.equal(res.verified, true)
    assert.equal(res.cleanup, 'confirmed')
    assert.match(res.patch, /\+export const double = x => x \* 2/)
    assert.equal(typeof res.costUSD, 'number')
    assert.equal(sandbox.stats.created, 1) // 1 prewarmed VM reused for both exec & verify!
    assert.equal(sandbox.stats.closed, 1)
    assert.equal(sandbox.stats.readFileCalls, 0) // Skipped redundant N-file HTTP readback!
    assert.deepEqual(execChunks, ['live-ok\n'])
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('oneg() supports explicit verifyMode: fresh when strict isolated verification is requested', async () => {
  const sandbox = mockSandbox('boat')
  const provider = scriptedProvider([
    {
      model: 'tencent/hy4.1-flash',
      usage: { inputTokens: 80, outputTokens: 20 },
      fact: {
        kind: 'call',
        callId: 'c1',
        name: 'exec',
        args: JSON.stringify({ cmd: 'node', args: ['--version'] })
      }
    },
    {
      model: 'tencent/hy4.1-flash',
      usage: { inputTokens: 90, outputTokens: 15 },
      fact: { kind: 'done', callId: '', name: '', args: 'Checked.' }
    }
  ])
  const res = await oneg('Check version', {
    files: { 'a.mjs': 'export const a = 1\n' },
    model: 'openrouter/tencent/hy4.1-flash',
    provider,
    sandbox,
    test: 'node --version',
    verifyMode: 'fresh',
    prewarm: true
  })
  assert.equal(res.ok, true)
  assert.equal(res.verified, true)
  assert.equal(sandbox.stats.created, 2) // 1 dev VM + 1 fresh verification VM
  assert.equal(sandbox.stats.closed, 2)
})

test('oneg.stream() streams live events and yields final oneg.result', async () => {
  const sandbox = mockSandbox('boat')
  const provider = scriptedProvider([
    {
      model: 'tencent/hy4.1-flash',
      usage: { inputTokens: 50, outputTokens: 15 },
      fact: {
        kind: 'call',
        callId: 's1',
        name: 'apply_patch',
        args: JSON.stringify({ path: 'a.mjs', before: 'export const a = 0\n', after: 'export const a = 42\n' })
      }
    }
  ])

  const kinds = []
  let finalResult = null
  for await (const evt of oneg.stream('Set a = 42', {
    files: { 'a.mjs': 'export const a = 0\n' },
    model: 'openrouter/tencent/hy4.1-flash',
    provider,
    sandbox
  })) {
    kinds.push(evt.kind)
    if (evt.kind === 'oneg.result') finalResult = evt.result
  }
  assert.ok(kinds.includes('run.accepted'))
  assert.ok(kinds.includes('journal.committed'))
  assert.equal(kinds.at(-1), 'oneg.result')
  assert.equal(finalResult.ok, true)
  assert.deepEqual(finalResult.changedFiles, ['a.mjs'])
})

test('parallel external tool calls in a single multi-tool turn execute concurrently', async () => {
  let inFlight = 0
  let maxConcurrent = 0
  let releaseBarrier
  const bothEntered = new Promise(resolve => { releaseBarrier = resolve })

  const makeTool = name => ({
    name,
    description: `Parallel tool ${name}`,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      inFlight += 1
      maxConcurrent = Math.max(maxConcurrent, inFlight)
      if (inFlight === 2) releaseBarrier()
      await Promise.race([bothEntered, new Promise(r => setTimeout(r, 500))])
      inFlight -= 1
      return { tool: name, ok: true }
    }
  })

  const provider = scriptedProvider([
    {
      model: 'tencent/hy4.1-flash',
      usage: { inputTokens: 100, outputTokens: 30 },
      fact: { kind: 'call', callId: 'e1', name: 'ext_one', args: '{}' },
      facts: [
        { kind: 'call', callId: 'e1', name: 'ext_one', args: '{}' },
        { kind: 'call', callId: 'e2', name: 'ext_two', args: '{}' }
      ]
    },
    input => {
      const results = input.facts.filter(f => f.kind === 'result')
      assert.equal(results.length, 2)
      return {
        model: input.model,
        usage: { inputTokens: 120, outputTokens: 15 },
        fact: { kind: 'done', callId: '', name: '', args: 'Got both.' }
      }
    }
  ])

  const res = await oneg('Call both external tools', {
    files: { 'a.mjs': 'export const a = 1\n' },
    model: 'openrouter/tencent/hy4.1-flash',
    provider,
    sandbox: mockSandbox('boat'),
    tools: [makeTool('ext_one'), makeTool('ext_two')]
  })
  assert.equal(res.ok, true)
  assert.equal(maxConcurrent, 2, 'expected both external tools to execute concurrently')
})

test('oneg.agent() and oneg.parallel() run multiple isolated agents concurrently', async () => {
  const coder = oneg.agent({
    model: 'openrouter/tencent/hy4.1-flash',
    prewarm: false
  })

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

test('oneg() runs an OpenRouter model whose author is not a host, and pins only on request', async () => {
  const bodies = []
  const fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    const chunk = { model: 'deepseek/test', usage: { prompt_tokens: 3, completion_tokens: 1 }, choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  }
  for (const upstream of [undefined, 'azure']) {
    const res = await oneg('Look', {
      files: { 'a.txt': 'a\n' }, model: 'openrouter/deepseek/test', sandbox: mockSandbox('boat'),
      provider: { id: 'openrouter', apiKey: 'sk-test', fetch, upstream }
    })
    assert.equal(res.ok, true)
  }
  assert.equal('provider' in bodies[0], false)
  assert.deepEqual(bodies.at(-1).provider, { only: ['azure'], allow_fallbacks: false })
})
