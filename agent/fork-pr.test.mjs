import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { AGENT_TOOL_DEFINITIONS, SDK_VERSION, createAgentToolset, detectEnvironment, settingFrom } from './index.mjs'
import { createMcpServerHandler, startMcpServer } from './mcp-server.mjs'
import { readFileSync } from 'node:fs'
import { folderSandbox, scriptedModel, tempDir } from '../tests/support.mjs'

const files = { 'a.txt': 'alpha\n' }
const write = (path, text) => [['write_file', { path, text }]]

test('the server calls itself oneg, at the version of the package', async () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(SDK_VERSION, version)
  const { result } = await createMcpServerHandler({ definitions: [], execute: async () => ({}) })({ jsonrpc: '2.0', id: 1, method: 'initialize' })
  assert.deepEqual(result.serverInfo, { name: 'oneg', version })
  assert.deepEqual(AGENT_TOOL_DEFINITIONS.map(({ name }) => name).filter(name => /fork|pr$/.test(name)), ['cloud_agent_fork', 'cloud_agent_pr'])
})

test('ONEG_ settings win over TURNKEEP_ ones, which still work', () => {
  assert.equal(settingFrom({ ONEG_MODEL: 'new', TURNKEEP_MODEL: 'old' }, 'MODEL'), 'new')
  assert.equal(settingFrom({ TURNKEEP_MODEL: 'old' }, 'MODEL'), 'old')
  assert.equal(settingFrom({ ONEG_MODEL: ' ' }, 'MODEL'), undefined)
  assert.equal(detectEnvironment({ ONEG_URL: 'https://x' }).integrations.remoteServer, true)
  assert.equal(detectEnvironment({ TURNKEEP_URL: 'https://x' }).integrations.remoteServer, true)
})

test('the MCP server reads its defaults from the environment', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  let launched
  const server = startMcpServer({
    input, output, env: { ONEG_MODEL: 'openrouter/tencent/hy4.1-flash', OPENROUTER_API_KEY: 'sk-or-test-123456', ONEG_SANDBOX: 'boat:small', BOAT_API_KEY: 'boat_test_123456' }
  })
  const toolset = createAgentToolset({
    env: { OPENROUTER_API_KEY: 'sk-or-test-123456', BOAT_API_KEY: 'boat_test_123456' }, defaults: { model: 'openrouter/tencent/hy4.1-flash', sandboxId: 'boat' },
    launchFn: async options => { launched = options; throw new Error('stop here') }
  })
  await assert.rejects(toolset.execute('cloud_agent_launch', { task: 't', files }), /stop here/)
  assert.deepEqual([launched.model, launched.provider.id, launched.provider.upstream], ['tencent/hy4.1-flash', 'openrouter', 'tencent'])
  await assert.rejects(toolset.execute('cloud_agent_launch', { task: 't', files, provider: 'openrouter', model: 'anthropic/claude-sonnet-5-6' }), /stop here/)
  assert.deepEqual([launched.model, launched.provider.upstream], ['anthropic/claude-sonnet-5-6', 'anthropic'])
  await server.stop()
})

test('cloud_agent_launch passes repo, readOnly and schema, and answers with data', async () => {
  const provider = scriptedModel([[['submit_result', { n: 1 }]]])
  const toolset = createAgentToolset({ env: {}, defaults: { model: 'm', provider, sandbox: folderSandbox() } })
  const schema = { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }
  const { result } = await toolset.execute('cloud_agent_launch', { task: 'Count', files, readOnly: true, schema, wait: true })
  assert.deepEqual([result.outcome, result.data], ['succeeded', { n: 1 }])
  await assert.rejects(toolset.execute('cloud_agent_launch', { task: 'x', files, repo: 'a/b' }), /not more than one/)
  await assert.rejects(toolset.execute('cloud_agent_launch', { task: 'x', files, readOnly: true, verify: ['true'] }), /readOnly/)
  await toolset.close()
})

test('cloud_agent_fork continues a run, on another model only with a database', async () => {
  const provider = scriptedModel([write('b.txt', 'b\n'), 'First.', write('c.txt', 'c\n'), 'Second.'])
  const toolset = createAgentToolset({ env: {}, defaults: { model: 'm', provider, sandbox: folderSandbox() } })
  const { runId } = await toolset.execute('cloud_agent_launch', { task: 'Add', files, wait: true })
  const forked = await toolset.execute('cloud_agent_fork', { runId, atStep: 1, hint: 'Also c.', wait: true, idempotencyKey: 'k' })
  assert.deepEqual([forked.result.changedFiles, forked.result.summary, forked.result.forkedFrom.runId], [['b.txt', 'c.txt'], 'Second.', runId])
  assert.equal((await toolset.execute('cloud_agent_fork', { runId, atStep: 1, idempotencyKey: 'k' })).deduplicated, true)
  assert.equal((await toolset.execute('cloud_agent_status', { runId: forked.runId })).phase, 'finished')
  await assert.rejects(toolset.execute('cloud_agent_fork', { runId, model: 'other' }), /ONEG_DATABASE/)
  await assert.rejects(toolset.execute('cloud_agent_fork', { runId: 'run_x' }), /Unknown runId/)
  await toolset.close()

  const second = scriptedModel([write('b.txt', 'b\n'), 'First.', 'Third.'])
  const stored = createAgentToolset({ env: {}, defaults: { model: 'm', provider: second, sandbox: folderSandbox(), database: path.join(tempDir(), 'runs.db') } })
  const original = await stored.execute('cloud_agent_launch', { task: 'Add', files, wait: true })
  const other = await stored.execute('cloud_agent_fork', { runId: original.runId, model: 'other', atStep: 1, wait: true })
  assert.deepEqual([other.model, other.result.summary, other.result.changedFiles], ['other', 'Third.', ['b.txt']])
  assert.equal(second.requests.at(-1).model, 'other')
  await stored.close()
})

test('cloud_agent_pr answers with the pull request, for allowed repositories only', async () => {
  let asked
  const toolset = createAgentToolset({
    env: { GITHUB_TOKEN: 'ghp_secret_0123456789' }, defaults: { model: 'm', provider: scriptedModel([]), sandbox: folderSandbox(), allowedPrRepos: ['Acme/App'] },
    prFn: async (task, options) => { asked = { task, ...options }; return { ok: true, raw: {}, files: {}, pr: { number: 1 } } }
  })
  assert.deepEqual(await toolset.execute('cloud_agent_pr', { task: 'Fix', repo: 'acme/app', test: ['npm', 'test'], draft: false }), { ok: true, pr: { number: 1 } })
  assert.deepEqual([asked.task, asked.repo, asked.test, asked.draft], ['Fix', 'acme/app', ['npm', 'test'], false])
  await assert.rejects(toolset.execute('cloud_agent_pr', { task: 'Fix', repo: 'acme/other' }), /not allowed/)
  await toolset.close()
})
