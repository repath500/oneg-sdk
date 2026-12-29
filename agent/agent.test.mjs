import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  AGENT_TOOL_DEFINITIONS,
  createAgentToolset,
  detectEnvironment,
  getCapabilities
} from './index.mjs'
import { startMcpServer } from './mcp-server.mjs'
import { launch } from '../host/launch.mjs'
import { connectMcpServer } from '../tools/index.mjs'
import { createSandboxDriver } from '../sandboxes/index.mjs'

const MCP_SERVER_PATH = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))

function mockSandboxDriver(id = 'boat', verifyExitCode = 0) {
  let created = 0
  let closed = 0
  return {
    id,
    get stats() {
      return { created, closed }
    },
    async create({ runId, onAllocated }) {
      created += 1
      const vmId = `${id}_mock_${created}`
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
        async run() {
          return { exitCode: verifyExitCode, stdout: 'ok\n', stderr: '' }
        },
        async close() {
          closed += 1
        }
      }
    }
  }
}

function scriptedProvider(steps, { id = 'openrouter', upstream = 'tencent' } = {}) {
  let callIndex = 0
  const observedInputs = []
  return {
    id,
    upstream,
    observedInputs,
    async complete(input) {
      observedInputs.push(input)
      const step = steps[callIndex++]
      if (!step) {
        return {
          model: input.model,
          usage: { inputTokens: 100, outputTokens: 20 },
          fact: { kind: 'done', callId: '', name: '', args: 'Done.' }
        }
      }
      return typeof step === 'function' ? step(input) : step
    }
  }
}

test('getCapabilities and detectEnvironment expose tiers and boolean env status without leaking secrets', () => {
  const fakeEnv = {
    OPENROUTER_API_KEY: 'sk-or-v1-supersecretkey123456',
    BOAT_API_KEY: 'boat_supersecretkey987654',
    GITHUB_TOKEN: 'ghp_supersecretgithubtoken1234'
  }
  const envStatus = detectEnvironment(fakeEnv)
  assert.equal(envStatus.providers.openrouter, true)
  assert.equal(envStatus.providers.anthropic, false)
  assert.equal(envStatus.sandboxes.boat, true)
  assert.equal(envStatus.integrations.github, true)

  const caps = getCapabilities({ env: fakeEnv })
  const serialized = JSON.stringify(caps)
  assert.equal(serialized.includes('supersecret'), false)
  assert.ok(caps.sandboxTiers.small)
  assert.ok(caps.sandboxTiers.xlarge)
  assert.ok(caps.sandboxes.some(s => s.id === 'boat' && s.spec))
  assert.ok(caps.harnesses.some(h => h.id === 'blood'))
  assert.equal(caps.externalTools.mcp, true)
  assert.equal(caps.externalTools.github, true)
})

test('createSandboxDriver accepts portable tier and spec directly across providers', () => {
  const boat = createSandboxDriver({
    id: 'boat',
    tier: 'large',
    credentials: { apiKey: 'boat_test_key_123456' }
  })
  assert.equal(boat.id, 'boat')

  const docker = createSandboxDriver({
    id: 'docker',
    spec: { tier: 'medium', pidsLimit: 512 }
  })
  assert.equal(docker.id, 'docker')

  assert.throws(
    () =>
      createSandboxDriver({
        id: 'boat',
        spec: { vcpus: 2, gpu: true },
        credentials: { apiKey: 'boat_test_key_123456' }
      }),
    err => err.code === 'UNSUPPORTED_TIER_SPEC'
  )
})

test('launch() executes external/MCP tools through the Blood reducer and closes registry cleanly', async () => {
  let externalCalled = 0
  const sandbox = mockSandboxDriver('boat', 0)
  const provider = scriptedProvider([
    input => {
      assert.ok(Array.isArray(input.externalTools))
      assert.equal(input.externalTools[0].function.name, 'lookup_constant')
      return {
        model: input.model,
        usage: { inputTokens: 120, outputTokens: 30 },
        fact: {
          kind: 'call',
          callId: 'ext_1',
          name: 'lookup_constant',
          args: JSON.stringify({ key: 'SECONDS_PER_HOUR' })
        }
      }
    },
    input => {
      const lastResult = input.facts.at(-1)
      assert.equal(lastResult.kind, 'result')
      assert.equal(lastResult.name, 'lookup_constant')
      assert.match(lastResult.args, /3600/)
      return {
        model: input.model,
        usage: { inputTokens: 150, outputTokens: 40 },
        fact: {
          kind: 'call',
          callId: 'patch_1',
          name: 'apply_patch',
          args: JSON.stringify({
            path: 'units.mjs',
            before: 'export const SECONDS_PER_HOUR = 360\n',
            after: 'export const SECONDS_PER_HOUR = 3600\n'
          })
        }
      }
    },
    input => ({
      model: input.model,
      usage: { inputTokens: 160, outputTokens: 20 },
      fact: { kind: 'done', callId: '', name: '', args: 'Updated SECONDS_PER_HOUR to 3600 using lookup_constant.' }
    })
  ])

  const job = await launch({
    files: { 'units.mjs': 'export const SECONDS_PER_HOUR = 360\n' },
    task: 'Use lookup_constant to verify SECONDS_PER_HOUR and fix units.mjs.',
    model: 'tencent/hy4.1-flash',
    provider,
    sandbox,
    verify: ['node', '--version'],
    tools: [
      {
        name: 'lookup_constant',
        description: 'Look up a verified physical or time constant by key.',
        parameters: {
          type: 'object',
          properties: { key: { type: 'string' } },
          required: ['key'],
          additionalProperties: false
        },
        async execute({ key }) {
          externalCalled += 1
          return { key, value: 3600 }
        }
      }
    ]
  })

  try {
    const res = await job.wait()
    assert.equal(res.outcome, 'succeeded', `expected succeeded, got ${res.outcome} (${res.reason})`)
    assert.equal(externalCalled, 1)
    assert.match(res.patch, /\+export const SECONDS_PER_HOUR = 3600/)
    assert.equal(sandbox.stats.created, 1)
    assert.equal(sandbox.stats.closed, 1)
  } finally {
    await job.close()
  }
})

test('createAgentToolset supports capabilities, sandbox selection, launch, status, events, result, and idempotency', async () => {
  const sandbox = mockSandboxDriver('boat', 0)
  const provider = scriptedProvider([
    {
      model: 'tencent/hy4.1-flash',
      usage: { inputTokens: 80, outputTokens: 25 },
      fact: {
        kind: 'call',
        callId: 'p1',
        name: 'apply_patch',
        args: JSON.stringify({
          path: 'math.mjs',
          before: 'export const add = (a, b) => a - b\n',
          after: 'export const add = (a, b) => a + b\n'
        })
      }
    },
    {
      model: 'tencent/hy4.1-flash',
      usage: { inputTokens: 100, outputTokens: 15 },
      fact: { kind: 'done', callId: '', name: '', args: 'Fixed add().' }
    }
  ])

  const toolset = createAgentToolset({
    env: { BOAT_API_KEY: 'boat_secret_fake_123456', OPENROUTER_API_KEY: 'sk-or-secret-123456' },
    defaults: {
      model: 'tencent/hy4.1-flash',
      provider,
      sandbox
    }
  })

  try {
    assert.ok(AGENT_TOOL_DEFINITIONS.length >= 7)

    const selection = await toolset.execute('cloud_agent_select_sandbox', { tier: 'medium' })
    assert.equal(typeof selection.selected, 'string')
    assert.equal(selection.ranked[0].effective.vcpus, 2)
    assert.equal(selection.ranked[0].effective.memoryMB, 4096)

    const launched = await toolset.execute('cloud_agent_launch', {
      task: 'Fix add() in math.mjs',
      files: { 'math.mjs': 'export const add = (a, b) => a - b\n' },
      idempotencyKey: 'agent-test-key-1',
      wait: true
    })
    assert.equal(launched.status, 'finished')
    assert.equal(launched.result.outcome, 'succeeded')
    assert.match(launched.result.patch, /\+export const add = \(a, b\) => a \+ b/)
    assert.deepEqual(launched.result.changedFiles, ['math.mjs'])
    assert.equal(launched.result.estimatedCostUSD, null)

    // Deduplicated idempotent retry returns same runId
    const dedup = await toolset.execute('cloud_agent_launch', {
      task: 'Fix add() in math.mjs',
      files: { 'math.mjs': 'export const add = (a, b) => a - b\n' },
      idempotencyKey: 'agent-test-key-1',
      wait: false
    })
    assert.equal(dedup.deduplicated, true)
    assert.equal(dedup.runId, launched.runId)

    const listed = await toolset.execute('cloud_agent_list', {})
    assert.equal(listed.runs.length, 1)
    assert.equal(listed.runs[0].runId, launched.runId)

    const status = await toolset.execute('cloud_agent_status', { runId: launched.runId })
    assert.equal(status.phase, 'finished')

    const events = await toolset.execute('cloud_agent_events', { runId: launched.runId, after: 0, limit: 20 })
    assert.ok(events.count > 0)
    assert.ok(events.events.some(e => e.kind === 'run.finished'))

    const fetchedResult = await toolset.execute('cloud_agent_result', { runId: launched.runId })
    assert.equal(fetchedResult.ready, true)
    assert.equal(fetchedResult.result.outcome, 'succeeded')
  } finally {
    await toolset.close()
  }
})

test('turnkeep-mcp stdio server speaks real MCP 2025-03-26 with connectMcpServer', async () => {
  const client = await connectMcpServer({
    name: 'turnkeep',
    transport: 'stdio',
    command: process.execPath,
    args: [MCP_SERVER_PATH],
    env: {
      BOAT_API_KEY: 'boat_never_expose_me_123456',
      OPENROUTER_API_KEY: 'sk-or-never_expose_me_123456'
    }
  })

  try {
    const names = client.tools.map(t => t.name)
    assert.ok(names.includes('mcp__turnkeep__cloud_agent_capabilities'))
    assert.ok(names.includes('mcp__turnkeep__cloud_agent_select_sandbox'))
    assert.ok(names.includes('mcp__turnkeep__cloud_agent_launch'))

    const capsRes = await client.callTool('cloud_agent_capabilities', {})
    assert.equal(capsRes.isError, false)
    const caps = JSON.parse(capsRes.text)
    assert.equal(caps.sdk.name, 'turnkeep')
    assert.equal(caps.environment.sandboxes.boat, true)
    assert.equal(caps.environment.providers.openrouter, true)
    assert.equal(capsRes.text.includes('never_expose_me'), false)

    const pickRes = await client.callTool('cloud_agent_select_sandbox', {
      tier: 'large',
      provider: 'boat'
    })
    assert.equal(pickRes.isError, false)
    const pick = JSON.parse(pickRes.text)
    assert.equal(pick.provider, 'boat')
    assert.equal(pick.driverOptions.size, 'default')
    assert.equal(pick.effective.vcpus, 4)
    assert.equal(pick.effective.memoryMB, 8192)
  } finally {
    await client.close()
  }
})

test('a bin symlink, as npm installs it, starts the MCP server', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oneg-bin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = join(dir, 'oneg-mcp')
  symlinkSync(MCP_SERVER_PATH, bin)
  const client = await connectMcpServer({ name: 'oneg', transport: 'stdio', command: process.execPath, args: [bin] })
  try {
    assert.equal(client.tools.length, AGENT_TOOL_DEFINITIONS.length)
  } finally {
    await client.close()
  }
})

test('a waiting MCP launch does not block a later cancel', { timeout: 10_000 }, async () => {
  const input = new PassThrough()
  const output = new PassThrough({ encoding: 'utf8' })
  let release
  const started = []
  const toolset = {
    definitions: [],
    async execute(name) {
      started.push(name)
      if (name === 'cloud_agent_launch') await new Promise(resolve => { release = resolve })
      else release()
      return { name }
    },
    async close() {}
  }
  const server = startMcpServer({ input, output, toolset, env: {} })
  const send = (id, name) => input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name } }) + '\n')
  send(1, 'cloud_agent_launch')
  send(2, 'cloud_agent_cancel')
  let text = ''
  while (text.split('\n').length < 3) text += (await once(output, 'data'))[0]
  assert.deepEqual(started, ['cloud_agent_launch', 'cloud_agent_cancel'])
  assert.deepEqual(text.trim().split('\n').map(line => JSON.parse(line).id).sort(), [1, 2])
  await server.stop()
})

test('launches with one idempotency key that arrive together start one run', async () => {
  let launches = 0
  const toolset = createAgentToolset({
    env: {},
    defaults: { model: 'm', provider: scriptedProvider([]), sandbox: mockSandboxDriver() },
    launchFn: async options => {
      launches++
      await new Promise(resolve => setImmediate(resolve))
      if (launches === 1) throw new Error('first attempt fails before a run exists')
      return launch(options)
    }
  })
  try {
    const args = { task: 'Check a.mjs', files: { 'a.mjs': 'export {}\n' }, idempotencyKey: 'same' }
    const results = await Promise.allSettled([1, 2, 3].map(() => toolset.execute('cloud_agent_launch', args)))
    assert.equal(launches, 2)
    assert.deepEqual(results.map(r => r.status), ['rejected', 'fulfilled', 'fulfilled'])
    assert.equal(results[1].value.runId, results[2].value.runId)
  } finally {
    await toolset.close()
  }
})
