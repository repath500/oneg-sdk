import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseLocal } from './local.mjs'
import { tempDir, writeTree } from '../tests/support.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))

/** Runs the real program. Only the model server is a double. */
async function cli(t, args, { turns = [], env = {}, onRequest, files = { 'a.txt': 'alpha\n' } } = {}) {
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    requests.push(JSON.parse(body))
    if (onRequest) return onRequest(res)
    const calls = turns[requests.length - 1]
    const message = calls
      ? { tool_calls: calls.map(([name, args], index) => ({ index, id: `c${requests.length}_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }
      : { content: 'All \u001b[31mdone.' }
    const frame = value => `data: ${JSON.stringify(value)}\n\n`
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(frame({ model: 'm', choices: [{ index: 0, delta: { role: 'assistant', ...message }, finish_reason: null }] }) +
      frame({ model: 'm', choices: [{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }] }) +
      frame({ model: 'm', choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } }) + 'data: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const dir = writeTree(tempDir(), files)
  const child = spawn(process.execPath, ['--no-warnings', CLI, ...args], {
    cwd: dir, env: {
      PATH: process.env.PATH, HOME: dir, ONEG_MODEL: 'openai-compatible/m', ONEG_SANDBOX: 'docker', OPENAI_COMPATIBLE_API_KEY: 'sk-test-key-123456',
      OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, ...env
    }
  })
  const out = { stdout: '', stderr: '', dir, requests, child }
  child.stdout.on('data', part => { out.stdout += part })
  child.stderr.on('data', part => { out.stderr += part })
  out.code = new Promise(resolve => child.on('close', resolve))
  return out
}
const write = [[['write_file', { path: 'b.txt', text: 'beta\n' }]]]

test('oneg "task" runs here, shows progress on stderr and the outcome on stdout', async t => {
  const run = await cli(t, ['Add b.txt'], { turns: write })
  assert.equal(await run.code, 0, run.stderr)
  assert.match(run.stderr, /> write_file\n {2}wrote b\.txt/)
  assert.match(run.stdout, /^Succeeded\n\nAll \[31mdone\.\n\nChanged: b\.txt\n/)
  assert.doesNotMatch(run.stdout + run.stderr, /\u001b/)
  assert.equal(existsSync(path.join(run.dir, 'b.txt')), false)
  assert.match(JSON.stringify(run.requests[0].messages), /Add b\.txt/)
})

test('--apply writes the files, --diff prints only the patch, and --json the whole result', async t => {
  const [applied, diff, json] = await Promise.all([
    cli(t, ['Add b.txt', '--apply', '--quiet'], { turns: write }), cli(t, ['run', 'Add', '--diff', '--quiet'], { turns: write }),
    cli(t, ['Add b.txt', '--json', '--max-calls', '3', '--budget', '0.5'], { turns: write })
  ])
  assert.deepEqual([await applied.code, await diff.code, await json.code], [0, 0, 0])
  assert.equal(readFileSync(path.join(applied.dir, 'b.txt'), 'utf8'), 'beta\n')
  assert.match(applied.stderr, /Applied: 1 written/)
  assert.match(diff.stdout, /^diff --git a\/b\.txt[^]*\+beta\n$/)
  assert.equal(diff.stderr, '')
  const result = JSON.parse(json.stdout)
  assert.deepEqual([result.ok, result.changedFiles, typeof result.costUSD, result.raw], [true, ['b.txt'], 'number', undefined])
})

test('--read-only with --schema prints data', async t => {
  const schema = path.join(tempDir(), 's.json')
  writeFileSync(schema, '{"type":"object","properties":{"n":{"type":"integer"}},"required":["n"]}')
  const run = await cli(t, ['Count the files', '--read-only', '--schema', schema, '--json'], { turns: [[['submit_result', { n: 1 }]]] })
  assert.equal(await run.code, 0, run.stderr)
  assert.deepEqual(JSON.parse(run.stdout).data, { n: 1 })
  assert.equal(run.requests[0].tools.some(({ function: { name } }) => name === 'write_file'), false)
})

test('--database and --fork continue an earlier run', async t => {
  const database = path.join(tempDir(), 'runs.db')
  const first = await cli(t, ['Add b.txt', '--database', database, '--json'], { turns: write })
  assert.equal(await first.code, 0, first.stderr)
  const { runId } = JSON.parse(first.stdout)
  const fork = await cli(t, ['Name it c.txt instead', '--database', database, '--fork', runId, '--at-step', '0', '--json'], { turns: [[['write_file', { path: 'c.txt', text: 'c\n' }]]] })
  assert.equal(await fork.code, 0, fork.stderr)
  assert.deepEqual(JSON.parse(fork.stdout).changedFiles, ['c.txt'])
  assert.match(JSON.stringify(fork.requests[0].messages), /Name it c\.txt instead/)
})

test('a mistyped command never starts a run', async t => {
  for (const [args, message] of [
    [['strat'], /oneg "<task>"/], [['list'], /INVALID_INPUT/], [['Fix it', '--nope'], /nope/], [['Fix it', 'and more'], /one quoted argument/],
    [['Fix it', '--pr'], /--pr needs --repo/], [['Fix it', '--budget', '-1'], /budget/], [['Fix it', '--diff', '--json'], /not both/]
  ]) {
    const run = await cli(t, args)
    assert.equal(await run.code, 2, args.join(' '))
    assert.match(run.stderr, message)
    assert.equal(run.requests.length, 0)
  }
  const help = await cli(t, ['--help'])
  assert.equal(await help.code, 0)
  assert.match(help.stdout, /--read-only[^]*oneg cancel <run-id>/)
  // With a server configured, only its commands are known unless `run` asks for a local one.
  const remote = await cli(t, ['Fix it now'], { env: { CLOUD_AGENT_URL: 'http://127.0.0.1:9', CLOUD_AGENT_TOKEN: 'x' } })
  assert.equal(await remote.code, 2)
  assert.equal(remote.requests.length, 0)
})

test('a missing model or key is explained', async t => {
  const run = await cli(t, ['Fix it now'], { env: { ONEG_MODEL: '' } })
  assert.equal(await run.code, 5)
  assert.match(run.stderr, /model/)
})

test('Ctrl-C cancels the run', { timeout: 20_000 }, async t => {
  let arrived
  const asked = new Promise(resolve => { arrived = resolve })
  const run = await cli(t, ['Fix it now'], { onRequest: () => arrived() })
  await asked
  run.child.kill('SIGINT')
  assert.equal(await run.code, 6, run.stderr)
  assert.match(run.stderr, /Cancelling/)
})

test('options map to oneg()', () => {
  const { task, options } = parseLocal(['Fix it', '--repo', 'a/b', '--ref', 'dev', '--test', 'npm test', '--sandbox', 'boat:small', '--wall-seconds', '60'])
  assert.deepEqual([task, options], ['Fix it', { sandbox: 'boat:small', test: 'npm test', repo: 'a/b', ref: 'dev', wallSeconds: 60 }])
})
