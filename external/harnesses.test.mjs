import test from 'node:test'
import assert from 'node:assert/strict'
import { aider, amp, claudeCode, critiqueCode, createCustomHarness, createExternalHarness, createSandboxConnector, goose } from './index.mjs'

const context = { prompt: '/run pwd', model: 'm', token: 'run-only', baseUrl: 'http://127.0.0.1:1234/v1',
  writable: ['file'], readOnly: ['notes'], shell: 'disabled', allowCreateDelete: false }

test('CLI adapters restrict tools, configuration and shell access', () => {
  const claude = claudeCode.buildInvocation(context)
  assert.ok(claude.args.includes('Edit(./file)'))
  assert.ok(!claude.args.join(' ').includes('Bash'))
  assert.equal(claude.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1234')
  assert.equal(claude.stdin, context.prompt)
  assert.throws(() => claudeCode.buildInvocation({ ...context, writable: ['*'] }), { code: 'invalid_input' })
  const invocation = aider.buildInvocation(context)
  for (const flag of ['--yes-always', '--no-auto-commits', '--no-git', '--read', '--message=Task: /run pwd']) {
    assert.ok(invocation.args.includes(flag))
  }
  assert.throws(() => aider.buildInvocation({ ...context, readOnly: ['.env'] }), { code: 'unsupported' })
  for (const adapter of [amp, critiqueCode, goose]) assert.throws(() => adapter.buildInvocation(context), { code: 'unsupported' })
  assert.throws(() => createSandboxConnector({ harness: 'amp', provider: 'groq', model: 'm' }), { code: 'unsupported' })
  assert.throws(() => createSandboxConnector({ harness: 'critique-code', provider: 'groq', model: 'm', sandbox: { binary: '/usr/local/bin/critique-code' } }), { code: 'unsupported' })
  assert.throws(() => createCustomHarness({ id: 'codex', buildInvocation() {}, parseOutput() {} }), { code: 'invalid_input' })
})

function fixture(id, output, options = {}, code = 0) {
  const events = []
  const connect = request => {
    const { runId, model, maxCalls, shell } = request
    const common = { sessionId: 's', runId, provider: 'test', maxCalls }
    let files
    return {
      id: 's',
      policy: { ...common, model, shell, harness: request.id, credentials: 'run-scoped',
        enforcement: 'broker', isolation: 'sandbox', network: 'broker-only' },
      workspace: { cwd: '/guest', async write(input) { files = input }, async snapshot() { return files } },
      transport: {
        relay: { token: context.token, baseUrl: context.baseUrl },
        async launch(invocation) { events.push(invocation); return code },
        async * outputStream() { yield * output },
        get output() { return this.outputStream() },
        async stop() { events.push('stop') }
      },
      receipt() {
        events.push('receipt')
        return { ...common, requestedModel: model, reportedModels: [model], modelCalls: 1,
          inputTokens: 2, outputTokens: 3, deniedCalls: 0, final: true }
      },
      async close() { events.push('close'); return { cleanup: 'confirmed' } }
    }
  }
  const harness = createExternalHarness({ id, connect, ...options })
  return { events, run: () => harness.run({ task: 'Fix', runId: 'run', model: 'm', provider: 'test',
    maxCalls: 2, files: { file: 'contents' }, writable: ['file'] }) }
}

test('Amp accepts only a successful terminal event and relies on its host broker', async () => {
  const { events, run } = fixture('amp', ['{"type":"result","subtype":"success","usage":999}'], { shell: 'enabled' })
  assert.deepEqual((await run()).usage, { modelCalls: 1, inputTokens: 2, outputTokens: 3 })
  assert.equal(events[0].env.AMP_API_KEY, context.token)
  assert.equal(events[0].env.AMP_URL, context.baseUrl)
  assert.deepEqual(events.slice(1), ['stop', 'receipt', 'close'])
})

test('CritiqueCode routes inference through the host relay and validates JSON envelopes', async () => {
  const { events, run } = fixture(
    'critique-code',
    ['{"schema_version":"critique.code-cli.v1","command":"chat","finalization":"complete"}\n'],
    { shell: 'enabled' }
  )
  assert.deepEqual((await run()).usage, { modelCalls: 1, inputTokens: 2, outputTokens: 3 })
  assert.equal(events[0].command, 'critique-code')
  assert.deepEqual(events[0].args.slice(0, 7), ['chat', '--new', '--json', '--cwd', '/guest', '--models', 'm'])
  assert.equal(events[0].args[7], '--intent')
  assert.equal(events[0].env.CRITIQUE_INFERENCE_BASE_URL, context.baseUrl)
  assert.equal(events[0].env.CRITIQUE_API_KEY, context.token)
  assert.equal(events[0].env.OPENROUTER_BASE_URL, context.baseUrl)
  assert.equal(events[0].env.OPENROUTER_API_KEY, context.token)
  assert.equal(events[0].env.CRITIQUE_CODE_TUI, 'plain')
  assert.deepEqual(events.slice(1), ['stop', 'receipt', 'close'])

  // Also accepts headless author artifact envelopes with termination: complete
  const headless = fixture(
    critiqueCode,
    ['{"schema_version":"critique.author-headless-result.v1","termination":"complete"}\n'],
    { shell: 'enabled' }
  )
  assert.equal((await headless.run()).model, 'm')

  // Rejects kernel_required, blocked, and incomplete envelopes cleanly
  for (const bad of [
    '{"schema_version":"critique.code-cli.v1","command":"chat","kind":"kernel_required"}\n',
    '{"schema_version":"critique.code-cli.v1","command":"chat","finalization":"blocked"}\n',
    '{"schema_version":"critique.author-headless-result.v1","termination":"incomplete"}\n',
  ]) {
    const failing = fixture('critique-code', [bad], { shell: 'enabled' })
    await assert.rejects(failing.run(), { code: 'agent_stopped', cleanup: 'confirmed' })
  }
})

test('custom CLI receives a scoped token and split UTF-8 output', async () => {
  const adapter = createCustomHarness({
    id: 'custom',
    buildInvocation: ({ prompt, token }) => ({ command: 'my-cli', args: [], stdin: prompt, env: { KEY: token } }),
    parseOutput: stdout => stdout === '✓'
  })
  const bytes = Buffer.from('✓')
  const { events, run } = fixture(adapter, [bytes.subarray(0, 1), bytes.subarray(1)])
  await run()
  assert.equal(events[0].env.KEY, context.token)
  assert.match(events[0].stdin, /Workspace rules/)
})

test('CLI errors, truncation and oversized output always stop and close the session', async () => {
  for (const [output, options, exit, code] of [
    [['{}'], {}, 1, 'agent_error'], [['{}'], {}, 0, 'agent_stopped'], [['{'], {}, 0, 'protocol_error'],
    [[Buffer.from([255])], {}, 0, 'protocol_error'], [['ab', 'c'], { maxLineBytes: 2 }, 0, 'protocol_error'],
    [['a\n', 'b'], { maxTotalBytes: 2 }, 0, 'protocol_error']
  ]) {
    const { events, run } = fixture('claude-code', output, options, exit)
    await assert.rejects(run(), { code, cleanup: 'confirmed' })
    assert.deepEqual(events.slice(1), ['stop', 'receipt', 'close'])
  }
})
