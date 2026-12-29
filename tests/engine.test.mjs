import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { createClient } from '../client/index.mjs'
import { createCloudHost } from '../host/cloud.mjs'
import { broker, callTool, closeNativeBridge, deriveEntries, nextStep, readBatch } from '../host/native.mjs'
import { digest, snapshot } from '../host/workspace.mjs'
import { launch } from '../host/launch.mjs'
import { oneg } from '../oneg.mjs'
import { folderSandbox, resultsOf, scriptedModel, tempDir } from './support.mjs'

const files = { 'a.txt': 'alpha\n', 'b.txt': 'beta\n', 'c.txt': 'gamma\n' }
const model = 'openrouter/test/model'
const route = (provider, extra) => ({
  revision: 'r1', repository: 'test', files, writable: Object.keys(files), task: 'edit', provider, sandbox: folderSandbox(),
  model: 'test/model', recipe: { cmd: 'true', args: [] }, verifyMode: 'none', finalOnly: true, writeFile: true, deleteFile: true, allowCreate: true, ...extra
})
const idle = route(scriptedModel([]))
const start = async (host, key = 'k') => createClient({ baseUrl: 'https://test.invalid/v1', fetch: host.fetch }).run(host.specs[0], { idempotencyKey: key })
const edits = [
  [['apply_patch', { path: 'a.txt', expected: digest(files['a.txt']), before: 'alpha', after: 'ALPHA' }]],
  [['write_file', { path: 'new.txt', text: 'new\n' }]], [['delete_file', { path: 'c.txt' }]]
]

test('the journal writes the base files once and only edited paths after that', async () => {
  const database = path.join(tempDir(), 'runs.db')
  const host = createCloudHost({ database, routes: [route(scriptedModel(edits))] })
  const run = await start(host)
  await host.drain(run.id)
  const after = { 'a.txt': 'ALPHA\n', 'b.txt': 'beta\n', 'new.txt': 'new\n' }
  assert.deepEqual(host.getFiles(run.id), after)
  assert.deepEqual(host.getBaseFiles(run.id), files)
  host.close()

  const db = new DatabaseSync(database)
  const rows = db.prepare('SELECT kind, path, text FROM cloud_run_files ORDER BY kind, path').all().map(row => ({ ...row }))
  assert.deepEqual(rows.filter(row => row.kind === 'head'), [
    { kind: 'head', path: 'a.txt', text: 'ALPHA\n' }, { kind: 'head', path: 'c.txt', text: null }, { kind: 'head', path: 'new.txt', text: 'new\n' }
  ])
  assert.equal(rows.length, 6)
  const { state } = db.prepare('SELECT state FROM cloud_runs_meta').get()
  assert.doesNotMatch(state, /"facts"|"events"|"files"|beta/)
  db.close()

  const reopened = createCloudHost({ database, routes: [idle] })
  assert.deepEqual(reopened.getFiles(run.id), after)
  assert.deepEqual(reopened.getBaseFiles(run.id), files)
  const { runs } = reopened.listRuns()
  assert.deepEqual([runs.length, runs[0].outcome, runs[0].generation], [1, 'succeeded', 3])
  reopened.close()
})

test('events are read in pages, and listing runs never touches files, facts or events', async () => {
  const database = path.join(tempDir(), 'runs.db')
  const host = createCloudHost({ database, routes: [route(scriptedModel(edits))] })
  const run = await start(host)
  await host.drain(run.id)
  const get = async query => (await host.fetch(`https://test.invalid/v1/runs/${run.id}/events?${query}`)).json()
  const all = await get('after=0&limit=200')
  const pages = []
  for (let after = 0; ;) {
    const page = await get(`after=${after}&limit=3`)
    assert.ok(page.events.length <= 3)
    pages.push(...page.events)
    if (!page.events.length || !page.hasMore) break
    after = page.events.at(-1).sequence
  }
  assert.deepEqual(pages, all.events)
  assert.deepEqual(pages.map(event => event.sequence), pages.map((_, i) => i + 1))
  host.close()

  const db = new DatabaseSync(database)
  db.exec('DROP TABLE cloud_run_files; DROP TABLE cloud_run_facts; DROP TABLE cloud_run_events')
  db.close()
  const bare = createCloudHost({ database, routes: [idle] })
  assert.equal(bare.listRuns().runs.length, 1)
  assert.deepEqual(bare.listActiveRuns(), [])
  assert.equal((await bare.fetch(`https://test.invalid/v1/runs/${run.id}`)).status, 200)
  bare.close()
})

test('a database from 0.3 opens with its runs, files and events', async () => {
  const database = path.join(tempDir(), 'old.db')
  const old = {
    id: 'run_old', attemptId: 'attempt_1', sessionId: 'session_1', phase: 'finished', planId: 'plan_1', digest: 'd', row: 'N1',
    facts: [{ kind: 'call', callId: 'c1', name: 'list', args: '{}' }, { kind: 'result', callId: 'c1', name: 'list', args: '{}' }],
    events: [{ sequence: 1, kind: 'run.accepted', data: {}, recordedAt: '2026-12-01T00:00:00.000Z' }],
    base: files, files: { ...files, 'a.txt': 'edited\n' }, generation: 1, cleanup: 'confirmed', deadline: 0,
    usage: { modelCalls: 1, inputTokens: 1, outputTokens: 1, inferenceMicrosUSD: null },
    result: { runId: 'run_old', outcome: 'succeeded', reason: 'completed', generation: 1 }
  }
  const db = new DatabaseSync(database)
  db.exec('CREATE TABLE cloud_runs (id TEXT PRIMARY KEY, launchKey TEXT UNIQUE, state TEXT NOT NULL)')
  db.prepare('INSERT INTO cloud_runs VALUES (?, ?, ?)').run(old.id, 'old-key', JSON.stringify(old))
  db.close()
  for (let i = 0; i < 2; i++) {
    const host = createCloudHost({ database, routes: [idle] })
    assert.deepEqual(host.getFiles('run_old'), old.files)
    assert.deepEqual(host.getBaseFiles('run_old'), files)
    assert.equal(host.listRuns().runs.length, 1)
    host.close()
  }
})

test('synchronous is NORMAL unless FULL is asked for', () => {
  assert.throws(() => createCloudHost({ routes: [idle], synchronous: 'OFF' }), /synchronous/)
  createCloudHost({ routes: [idle], synchronous: 'FULL' }).close()
})

const entriesOf = files => snapshot(files, Object.keys(files))
const args = value => JSON.stringify(value)

test('the broker reloads a workspace it has lost, and never answers from a stale one', async () => {
  const big = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${String(i).padStart(2, '0')}.txt`, `file ${i}\n`.repeat(100)]))
  const base = entriesOf(big)
  const read = (id, entries, path) => JSON.parse(callTool(id, entries, { name: 'read', args: args({ path }) }).output).text
  assert.equal(read('w1', base, 'f03.txt'), big['f03.txt'])
  // A new process remembers nothing.
  await closeNativeBridge()
  assert.equal(read('w1', base, 'f03.txt'), big['f03.txt'])
  // More workspaces than it keeps.
  for (const id of ['w2', 'w3', 'w4', 'w1', 'w2']) assert.equal(read(id, base, 'f04.txt'), big['f04.txt'])
  // An edit sends a patch, and the version before it still reads as it was.
  const next = entriesOf({ ...big, 'f03.txt': 'changed\n' })
  deriveEntries(base, next, next.filter(({ path }) => path === 'f03.txt'), [])
  assert.equal(read('w2', next, 'f03.txt'), 'changed\n')
  assert.equal(read('w2', base, 'f03.txt'), big['f03.txt'])
  assert.equal(read('w2', next, 'f04.txt'), big['f04.txt'])
})

test('the raw protocol reports a miss, and the 0.3 request still works', () => {
  const entries = entriesOf(files)
  // broker() sends { files, name, args } as it always has.
  assert.equal(JSON.parse(broker(entries, { name: 'read', args: args({ path: 'a.txt' }) }).output).text, 'alpha\n')
  assert.deepEqual(broker([], { name: 'exec', args: args({ cmd: 'ls', args: [] }) }).kind, 'exec')
})

test('one request reads up to twelve files, and more take more requests', async () => {
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`n${i}.txt`, `${i}\n`]))
  const paths = [...Object.keys(many), 'gone.txt'].reverse()
  const read = await readBatch(entriesOf(many), paths)
  assert.deepEqual(read.map(({ path }) => path), paths)
  assert.equal(read[0].error, 'not_found')
  assert.ok(read.slice(1).every(({ path, text, digest: hash }) => text === many[path] && hash === digest(text)))
})

test('nextStep() keeps its 8 MiB limit while the host replays more', () => {
  const text = 'x'.repeat(3 * 1024 * 1024)
  const facts = Array.from({ length: 4 }, (_, i) => [
    { kind: 'call', callId: `c${i}`, name: 'read', args: args({ path: `${i}` }) }, { kind: 'result', callId: `c${i}`, name: 'read', args: text + i }
  ]).flat()
  assert.throws(() => nextStep(8, facts), /8 MiB/)
})

test('reads in one turn run as one step, and the reducer still sees each call', async () => {
  const provider = scriptedModel([
    [['read', { path: 'a.txt' }], ['search', { query: 'beta' }], ['read', { path: 'nope.txt' }], ['list', {}], ['read_many', { paths: ['b.txt', 'c.txt'] }], ['glob', { pattern: '*.txt' }]]
  ])
  const events = []
  const res = await oneg('Look', { files, model, provider, sandbox: folderSandbox(), onEvent: event => events.push(event) })
  assert.equal(res.ok, true)
  const results = resultsOf(provider.requests[1].facts)
  assert.deepEqual([results.t1c0.text, results.t1c1.matches.length, results.t1c2.error, results.t1c3.files.length, results.t1c4.length, results.t1c5.files.length],
    ['alpha\n', 1, 'not_found', 3, 2, 3])
  const kinds = events.filter(({ kind }) => kind.startsWith('tool.')).map(({ kind }) => kind)
  assert.equal(kinds.filter(kind => kind === 'tool.started').length, 6)
  assert.equal(kinds.filter(kind => kind === 'tool.finished').length, 6)
})

test('a turn may hold sixteen calls with the new tools and eight without them', async () => {
  const calls = Array.from({ length: 16 }, (_, i) => ({ id: `c${i}`, type: 'function', function: { name: 'read', arguments: args({ path: `${i}.txt` }) } }))
  const { createProvider } = await import('../providers/index.mjs')
  const provider = createProvider({
    id: 'openai-direct', apiKey: 'test',
    fetch: async () => Response.json({ model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1 }, choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: calls } }] })
  })
  const input = { model: 'm', task: 't', facts: [], multiTool: true, lineReads: true }
  assert.equal((await provider.complete({ ...input, enhancedTools: true })).facts.length, 16)
  await assert.rejects(provider.complete(input))
})

test('new edit tools work through the host: several hunks, loose spaces, anchors and moves', async () => {
  const source = { 'a.mjs': 'const a = 1\nfunction f() {\n    return a\n}\nconst z = 9\n' }
  let anchors
  const provider = scriptedModel([
    [['apply_patch', { path: 'a.mjs', edits: [{ before: 'z = 9', after: 'z = 10' }, { before: 'a = 1', after: 'a = 2' }] }]],
    [['apply_patch', { path: 'a.mjs', before: 'function f() {\n  return a\n}', after: 'function f() {\n  return a + 1\n}' }]],
    [['read', { path: 'a.mjs', hashline: true }]],
    ({ facts }) => {
      anchors = JSON.parse(facts.at(-1).args).text.split('\n').map(line => line.split('|')[0])
      return [['apply_patch', { path: 'a.mjs', startAnchor: anchors[0], after: 'const a = 3' }]]
    },
    () => [['apply_patch', { path: 'a.mjs', startAnchor: anchors[0], after: 'const a = 4' }]],
    [['move_file', { from: 'a.mjs', to: 'lib/a.mjs' }]],
    [['search', { query: 'CONST', caseInsensitive: true, pathGlob: 'lib/**', countOnly: true }]]
  ])
  const res = await oneg('Edit', { files: source, model, provider, sandbox: folderSandbox() })
  assert.equal(res.ok, true)
  assert.deepEqual(res.files, { 'lib/a.mjs': 'const a = 3\nfunction f() {\n  return a + 1\n}\nconst z = 10\n' })
  const results = resultsOf(provider.requests.at(-1).facts)
  assert.equal(results.t5c0.error, 'stale_anchor')
  assert.deepEqual(results.t7c0, { matches: 2, files: 1 })
})

test('delta sync uploads nothing between edits, and the check still sees the journal', async () => {
  const run = async syncMode => {
    const sandbox = folderSandbox()
    const tamper = ['node', ['-e', "require('fs').writeFileSync('a.txt','tampered')"]]
    const provider = scriptedModel([
      [['exec', { cmd: 'node', args: ['-v'] }]], [['exec', { cmd: 'node', args: ['-e', '1'] }]],
      [['write_file', { path: 'b.txt', text: 'BETA\n' }]], [['exec', { cmd: tamper[0], args: tamper[1] }]], 'Done'
    ])
    const res = await oneg('Run', {
      files, model, provider, sandbox, syncMode,
      test: ['node', '-e', "process.exit(require('fs').readFileSync('a.txt','utf8') === 'alpha\\n' ? 0 : 1)"]
    })
    assert.equal(res.verified, true, syncMode)
    return sandbox.stats.written
  }
  const [delta, full] = await Promise.all([run('delta'), run('full')])
  assert.deepEqual(delta.map(paths => paths.length), [3, 1, 3])
  assert.equal(delta[1][0], 'b.txt')
  assert.ok(full.length > delta.length && full.every(paths => paths.length === 3))
})

test('a long run is not cut off by the drain limit', async () => {
  const steps = Array.from({ length: 40 }, (_, turn) => Array.from({ length: 14 }, (_, i) => ['probe', { turn, i }]))
  const probe = { name: 'probe', description: 'Probe', parameters: { type: 'object' }, execute: async input => input }
  const job = await launch({
    files, task: 't', model: 'test/model', provider: scriptedModel(steps), sandbox: folderSandbox(), tools: [probe],
    hooks: { beforeTool: () => {} }, verifyMode: 'none', multiTool: true, enhancedTools: true, modelCalls: 60, wallSeconds: 300
  })
  const result = await job.wait()
  assert.equal(result.outcome, 'succeeded')
  await job.close()
})

test('dir reports what it could not load, and apply() will not overwrite it', async () => {
  const dir = tempDir()
  writeFileSync(path.join(dir, 'a.txt'), 'a\n')
  writeFileSync(path.join(dir, 'with space.txt'), 'x\n')
  writeFileSync(path.join(dir, 'big.txt'), 'y'.repeat(1024 * 1024 + 1))
  const res = await oneg('Write', { dir, model, provider: scriptedModel([[['write_file', { path: 'big.txt', text: 'small\n' }]]]), sandbox: folderSandbox() })
  assert.deepEqual(res.skippedFiles.toSorted(), ['big.txt', 'with space.txt'])
  assert.throws(() => res.apply(), /was not loaded/)
  assert.deepEqual(res.apply(tempDir()), { written: ['big.txt'], deleted: [] })
})
