import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { oneg } from '../oneg.mjs'
import { launch } from '../host/launch.mjs'
import { createTelemetry } from '../host/otel.mjs'
import { folderSandbox, resultsOf, scriptedModel, tempDir, writeTree } from './support.mjs'

const files = { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' }
const model = 'openrouter/test/model'
const run = (provider, options) => oneg('Do it', { files, model, provider, sandbox: folderSandbox(), ...options })
const last = provider => resultsOf(provider.requests.at(-1).facts)

test('hooks watch the run, change arguments, and deny with a reason the model can read', async () => {
  const seen = []
  const provider = scriptedModel([
    [['read', { path: 'a.txt' }], ['read', { path: 'b.txt' }]], [['write_file', { path: 'secret.txt', text: 'x' }]], [['write_file', { path: 'c.txt', text: 'x\n' }]]
  ])
  const res = await run(provider, {
    hooks: {
      beforeModel: ({ runId }) => { assert.match(runId, /^run_/); seen.push('beforeModel') },
      afterModel: () => { seen.push('afterModel'); throw new Error('ignored') },
      beforeTool: ({ name, args }) => {
        if (args.path === 'b.txt') return { modifyArgs: { path: 'a.txt' } }
        if (args.path === 'secret.txt') return { deny: true, reason: 'Not that file.' }
        assert.ok(name)
      },
      afterTool: ({ name, output }) => seen.push(`${name}:${output.length > 0}`),
      approveTool: ({ name }) => { seen.push(`approve ${name}`); return true }
    }
  })
  assert.equal(res.ok, true)
  assert.deepEqual(res.changedFiles, ['c.txt'])
  const results = last(provider)
  assert.equal(results.t1c1.text, 'alpha\n')
  assert.deepEqual(results.t2c0, { error: 'denied_by_hook', message: 'Not that file.' })
  assert.equal(seen.filter(name => name === 'beforeModel').length, 4)
  // Reads need no approval, and a denied call never reaches approveTool.
  assert.deepEqual(seen.filter(name => name.startsWith('approve')), ['approve write_file'])
  assert.ok(seen.includes('read:true') && seen.includes('write_file:true'))
})

test('a hook that throws, hangs, stays silent or changes arguments badly denies the call', async () => {
  for (const [hooks, message] of [
    [{ beforeTool: () => { throw new Error('internal detail') } }, /failed or timed out/], [{ approveTool: () => new Promise(() => {}), timeoutMs: 20 }, /failed or timed out/],
    [{ approveTool: () => undefined }, /denied by policy/], [{ approveTool: () => ({}) }, /not approved/], [{ beforeTool: () => ({ modifyArgs: { nope: 1 } }) }, /do not fit the tool/]
  ]) {
    const provider = scriptedModel([[['write_file', { path: 'c.txt', text: 'x' }]]])
    const res = await run(provider, { hooks })
    assert.deepEqual(res.changedFiles, [])
    assert.equal(last(provider).t1c0.error, 'denied_by_hook')
    assert.match(last(provider).t1c0.message, message)
    assert.doesNotMatch(last(provider).t1c0.message, /internal detail/)
  }
  await assert.rejects(run(scriptedModel([]), { hooks: { onTool: () => {} } }), /Unknown hook/)
})

test('readOnly removes every editing tool and never starts a sandbox', async () => {
  const sandbox = folderSandbox()
  const provider = scriptedModel([[['write_file', { path: 'c.txt', text: 'x' }], ['apply_patch', { path: 'a.txt', before: 'alpha', after: 'x' }]], 'The answer.'])
  const res = await run(provider, { sandbox, readOnly: true })
  assert.deepEqual([res.ok, res.summary, res.changedFiles, sandbox.stats.created], [true, 'The answer.', [], 0])
  assert.ok(Object.values(last(provider)).every(({ error }) => error))
  assert.equal(provider.requests[0].readOnly, true)
  await assert.rejects(run(provider, { readOnly: true, exec: { allow: ['ls'] } }), /readOnly/)
  await assert.rejects(run(provider, { readOnly: true, test: 'true' }), /nothing to test/)
})

test('schema: the result is validated, retried twice at most, and returned as data', async () => {
  const schema = { type: 'object', properties: { score: { type: 'integer', minimum: 1 } }, required: ['score'], additionalProperties: false }
  const provider = scriptedModel([[['submit_result', { score: 0 }]], 'I am done.', [['submit_result', { score: 7 }]]])
  const res = await run(provider, { schema, readOnly: true })
  assert.deepEqual([res.ok, res.data], [true, { score: 7 }])
  assert.match(last(provider).t1c0.message, /at least 1/)
  assert.match(provider.requests[2].facts.at(-1).args, /submit_result/)

  const failed = await run(scriptedModel([[['submit_result', {}]], [['submit_result', { score: 0 }]], [['submit_result', { score: -1 }]], [['submit_result', { score: 1 }]]]), { schema, readOnly: true })
  assert.deepEqual([failed.ok, failed.reason, failed.data], [false, 'invalid_result', undefined])

  const list = await run(scriptedModel(['["x","y"]']), { schema: { type: 'array', items: { type: 'string' } }, readOnly: true })
  assert.deepEqual(list.data, ['x', 'y'])
  await assert.rejects(run(provider, { schema: { type: 'object', dependentSchemas: {} } }), /unsupported keyword/)
})

test('a result also ends a run that edits, after its check', async () => {
  const schema = { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] }
  const res = await run(scriptedModel([[['write_file', { path: 'c.txt', text: 'c\n' }], ['submit_result', { note: 'wrote c' }]]]), {
    schema, test: ['node', '-e', "require('fs').readFileSync('c.txt')"]
  })
  assert.deepEqual([res.verified, res.data, res.changedFiles], [true, { note: 'wrote c' }, ['c.txt']])
})

test('oneg.fork() keeps the first turns of a run and continues with another model and a hint', async () => {
  const database = path.join(tempDir(), 'runs.db')
  const first = scriptedModel([
    [['write_file', { path: 'c.txt', text: 'one\n' }]], [['write_file', { path: 'c.txt', text: 'two\n' }]], [['delete_file', { path: 'a.txt' }]]
  ])
  const original = await run(first, { database })
  assert.deepEqual(original.changedFiles, ['a.txt', 'c.txt'])

  const second = scriptedModel([[['apply_patch', { path: 'c.txt', before: 'one', after: 'three' }]]], { id: 'openai-direct', prefix: 'u' })
  const forked = await oneg.fork(original.runId, { database, atStep: 1, model: 'openai-direct/other', provider: second, sandbox: folderSandbox(), hint: 'Keep a.txt.' })
  assert.equal(forked.ok, true)
  assert.deepEqual(forked.files, { ...files, 'c.txt': 'three\n' })
  assert.deepEqual(forked.raw.forkedFrom, { runId: original.runId, facts: 2, modelCalls: 1 })
  assert.equal(forked.usage.modelCalls, 3)
  const [request] = second.requests
  assert.equal(request.model, 'other')
  assert.equal(request.task, 'Do it')
  assert.deepEqual(request.facts.map(({ kind }) => kind), ['call', 'result', 'steer'])
  assert.equal(request.facts[2].args, 'Keep a.txt.')

  // A fork is a run like any other, so it can be forked again, also from its start.
  const again = await oneg.fork(forked.runId, { database, atStep: 0, provider: scriptedModel([], { id: 'openai-direct' }), sandbox: folderSandbox() })
  assert.deepEqual(again.files, files)
  const middle = await oneg.fork(forked.runId, { database, atStep: 2, provider: scriptedModel([], { id: 'openai-direct' }), sandbox: folderSandbox() })
  assert.deepEqual(middle.files, { ...files, 'c.txt': 'three\n' })
  await assert.rejects(oneg.fork('run_none', { database, provider: first, sandbox: folderSandbox() }), /No run/)
  await assert.rejects(oneg.fork(original.runId, {}), /requires the database/)
  await assert.rejects(oneg.fork(original.runId, { database, atStep: 1, atFactIndex: 2, provider: first, sandbox: folderSandbox() }), /not both/)
})

test('job.fork() shares the host, and a repeated key gives the same run', async () => {
  const job = await launch({ files, task: 't', model: 'm', provider: scriptedModel([[['write_file', { path: 'a.txt', text: 'x\n' }]], 'ok', 'again']), sandbox: folderSandbox(), verifyMode: 'none' })
  try {
    await job.wait()
    const fork = await job.fork({ atStep: 0, idempotencyKey: 'f1' })
    assert.equal((await fork.wait()).outcome, 'succeeded')
    assert.deepEqual(fork.files(), files)
    assert.equal(job.host.fork(job.id, { atStep: 0, idempotencyKey: 'f1' }).id, fork.id)
    assert.throws(() => job.host.fork(job.id, { atStep: 1, idempotencyKey: 'f1' }), /already bound/)
  } finally { await job.close() }
})

const pricing = { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 1_000_000, maxInputTokens: 1000, inferenceMicrosUSD: 1_000_000 }

test('subagents work on the current files, and their cost counts against the parent', async () => {
  const children = []
  const provider = scriptedModel([
    [['write_file', { path: 'c.txt', text: 'c\n' }]],
    [['delegate', { agent: 'scout', task: 'What is in c.txt?' }], ['delegate', { agent: 'fixer', task: 'Fix b.txt' }], ['delegate', { agent: 'nobody', task: 'x' }]]
  ])
  const child = steps => { const made = scriptedModel(steps); children.push(made); return made }
  const res = await run(provider, {
    pricing, maxOutputTokens: 100,
    subagents: {
      scout: { description: 'Looks', readOnly: true, model, provider: child([[['read', { path: 'c.txt' }], ['write_file', { path: 'z', text: 'z' }]], 'It holds c.']), pricing, maxOutputTokens: 100, instructions: 'Be brief.' },
      fixer: { model, provider: child([[['write_file', { path: 'b.txt', text: 'fixed\n' }]], 'Fixed.']), pricing, maxOutputTokens: 100, budget: 0.01 }
    }
  })
  assert.equal(res.ok, true)
  const { t2c0, t2c1, t2c2 } = last(provider)
  assert.deepEqual([t2c0.ok, t2c0.summary, t2c0.changedFiles], [true, 'It holds c.', undefined])
  assert.equal(resultsOf(children[0].requests[1].facts).t1c0.text, 'c\n')
  assert.match(children[0].requests[0].task, /^Be brief\.\n\nWhat/)
  assert.deepEqual([t2c1.changedFiles, t2c1.summary], [['b.txt'], 'Fixed.'])
  assert.match(t2c1.patch, /\+fixed/)
  assert.equal(t2c2.error, 'unknown_agent')
  // The child's edits are for the parent to use. They are not applied.
  assert.deepEqual(res.changedFiles, ['c.txt'])
  // Every model call here costs 110 micros: three of the parent, two of each child.
  assert.deepEqual([res.usage.inferenceMicrosUSD, res.usage.delegatedMicrosUSD, res.costUSD], [330, 440, 0.00077])
})

test('parent and children together stay within one budget', async () => {
  const usage = { inputTokens: 900, outputTokens: 100 }
  const greedy = () => scriptedModel(Array.from({ length: 30 }, (_, i) => [['search', { query: `q${i}` }]]), { usage })
  const provider = scriptedModel([Array.from({ length: 4 }, () => ['delegate', { agent: 'scout', task: 'Search a lot' }])], { usage })
  const budget = 0.012
  const res = await run(provider, {
    budget, pricing: { ...pricing, inferenceMicrosUSD: 50_000_000 }, maxOutputTokens: 100,
    subagents: { scout: { readOnly: true, model, provider: greedy(), pricing: { ...pricing, inferenceMicrosUSD: 50_000_000 }, maxOutputTokens: 100, budget: 0.006, maxCalls: 30 } }
  })
  const { inferenceMicrosUSD, delegatedMicrosUSD } = res.usage
  assert.ok(delegatedMicrosUSD > 5000)
  assert.ok(inferenceMicrosUSD + delegatedMicrosUSD <= budget * 1e6, `${inferenceMicrosUSD} + ${delegatedMicrosUSD}`)
  assert.ok(Object.values(last(provider)).some(({ error }) => error === 'budget_exhausted'))
})

test('delegation stops at maxDepth, and a child of a read-only run is read-only', async () => {
  const seen = []
  const provider = {
    id: 'openrouter', upstream: 'test',
    async complete(input) {
      const tools = (input.externalTools ?? []).map(tool => tool.function.name)
      if (!input.facts.length) seen.push([tools.includes('delegate'), input.readOnly])
      const usage = { inputTokens: 1, outputTokens: 1 }
      const fact = tools.includes('delegate') && !input.facts.length
        ? { kind: 'call', callId: 'd', name: 'delegate', args: '{"agent":"self","task":"Go deeper"}' } : { kind: 'done', callId: '', name: '', args: 'end' }
      return { model: input.model, usage, fact }
    }
  }
  const res = await run(provider, { readOnly: true, subagents: { self: { subagents: true } } })
  assert.equal(res.ok, true)
  assert.deepEqual(seen, [[true, true], [true, true], [false, true]])
  await assert.rejects(run(provider, { subagents: {} }), /1 to 16/)
  await assert.rejects(run(provider, { subagents: { a: { files: {} } } }), /Unknown option 'files'/)
})

// ---- Pull requests, against a GitHub made of a file map ----

const token = 'ghp_abcdefghijklmnopqrstuvwxyz012345'
const blobSha = text => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex')
function gitHub(tree, { fail } = {}) {
  const calls = []
  const sha = name => createHash('sha1').update(name).digest('hex')
  const folder = name => {
    const prefix = name && `${name}/`
    const entries = new Map()
    for (const [file, { text, mode = '100644' }] of Object.entries(tree)) {
      if (!file.startsWith(prefix)) continue
      const [first, ...rest] = file.slice(prefix.length).split('/')
      entries.set(first, rest.length ? { path: first, type: 'tree', mode: '040000', sha: sha(`tree:${prefix}${first}`) } : { path: first, type: 'blob', mode, sha: blobSha(text) })
    }
    return [...entries.values()]
  }
  const folders = Object.fromEntries(['', ...Object.keys(tree).flatMap(file => file.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/')))].map(name => [sha(`tree:${name}`), name]))
  async function fetch(url, { method, body, headers }) {
    assert.equal(headers.authorization, `Bearer ${token}`)
    const route = `${method} ${new URL(url).pathname.replace('/repos/acme/app', '')}`
    const sent = body && JSON.parse(body)
    calls.push([route, sent])
    if (fail?.(route)) return Response.json({ message: `Validation failed for ${token}` }, { status: 422 })
    if (route === 'GET ') return Response.json({ default_branch: 'main' })
    if (route === 'GET /git/ref/heads/main') return Response.json({ object: { sha: sha('commit') } })
    if (route.startsWith('GET /git/commits/')) return Response.json({ tree: { sha: sha('tree:') } })
    if (route.startsWith('GET /git/trees/')) return Response.json({ tree: folder(folders[route.slice(15)]), truncated: false })
    if (route === 'POST /git/blobs') return Response.json({ sha: blobSha(Buffer.from(sent.content, 'base64').toString()) }, { status: 201 })
    if (route === 'POST /git/trees') return Response.json({ sha: sha('new tree') }, { status: 201 })
    if (route === 'POST /git/commits') return Response.json({ sha: sha('new commit') }, { status: 201 })
    if (route === 'POST /git/refs') return Response.json({}, { status: 201 })
    if (route === 'POST /pulls') return Response.json({ number: 7, html_url: 'https://github.com/acme/app/pull/7' }, { status: 201 })
    throw new Error(`Unexpected ${route}`)
  }
  return { fetch, calls, sent: route => calls.filter(([name]) => name === route).map(([, body]) => body), base: sha('commit') }
}
const tree = { 'a.txt': { text: 'alpha\n' }, 'b.txt': { text: 'beta\n' }, 'src/run.sh': { text: 'echo 1\n', mode: '100755' } }
const local = Object.fromEntries(Object.entries(tree).map(([file, { text }]) => [file, text]))
const pr = (hub, provider, options) => oneg.pr('Fix the parser\nwith care', { repo: 'acme/app', files: local, model, provider, sandbox: folderSandbox(), token, fetch: hub.fetch, ...options })

test('oneg.pr() commits exactly the changes and opens a draft with a receipt', async () => {
  const hub = gitHub(tree)
  const provider = scriptedModel([
    [['apply_patch', { path: 'src/run.sh', before: '1', after: '2' }], ['delete_file', { path: 'b.txt' }], ['write_file', { path: 'src/new.txt', text: 'néw\n' }]],
    'Fixed it. Thanks @octocat, closes #12.'
  ])
  const res = await pr(hub, provider, { test: ['node', '-e', '0'], budget: 1 })
  assert.equal(res.prError, undefined)
  assert.equal(res.pr.url, 'https://github.com/acme/app/pull/7')
  assert.match(res.pr.branch, /^oneg\/fix-the-parser-with-care-[a-z0-9]{8}$/)
  const [{ base_tree, tree: entries }] = hub.sent('POST /git/trees')
  assert.ok(base_tree)
  assert.deepEqual(entries.map(({ path, mode, sha }) => [path, mode, sha]), [
    ['b.txt', '100644', null], ['src/new.txt', '100644', blobSha('néw\n')], ['src/run.sh', '100755', blobSha('echo 2\n')]
  ])
  assert.deepEqual(hub.sent('POST /git/commits')[0].parents, [hub.base])
  const [opened] = hub.sent('POST /pulls')
  assert.deepEqual([opened.title, opened.base, opened.draft, opened.head], ['Fix the parser with care', 'main', true, res.pr.branch])
  assert.match(opened.body, /`src\/run\.sh` \(modified\)[^]*Passed with exit code 0[^]*openrouter\/test\/model[^]*Cache hit rate[^]*\$0\.0/)
  assert.doesNotMatch(opened.body, /@octocat|#12/)
  assert.doesNotMatch(JSON.stringify([hub.calls, res.raw, provider.requests]), new RegExp(token))
})

test('oneg.pr() pushes nothing when it should not', async () => {
  const change = text => scriptedModel([[['write_file', { path: 'a.txt', text }]]])
  const cases = [
    ['NO_CHANGES', tree, scriptedModel([]), {}], ['RUN_FAILED', tree, change('x'), { test: ['node', '-e', 'process.exit(1)'], maxRepairRounds: 0 }],
    ['BASE_MISMATCH', { ...tree, 'a.txt': { text: 'moved on\n' } }, change('x'), {}], ['UNSUPPORTED_CHANGE', { ...tree, 'a.txt': { text: 'alpha\n', mode: '120000' } }, change('x'), {}],
    ['SECRET_IN_CHANGE', tree, change(`key = ${token}`), {}]
  ]
  await Promise.all(cases.map(async ([code, remote, provider, options]) => {
    const hub = gitHub(remote)
    const res = await pr(hub, provider, options)
    assert.deepEqual([res.pr, res.prError.code], [null, code])
    assert.equal(hub.calls.some(([route]) => route.startsWith('POST')), false, code)
  }))
  await assert.rejects(oneg.pr('x', { repo: 'acme/app', env: {}, model }), /requires a token/)
})

test('oneg.pr() refuses CI changes unless asked, and points out files that run code', async () => {
  const edit = file => scriptedModel([[['write_file', { path: file, text: 'x\n' }]]])
  // A sandbox workspace can hold .github, which a snapshot refuses by name.
  const inSandbox = { files: undefined, dir: writeTree(tempDir(), local), workspaceMode: 'sandbox' }
  for (const file of ['.github/workflows/ci.yml', '.GitHub/CODEOWNERS', '.circleci/config.yml', '.gitlab-ci.yml', 'sub/Jenkinsfile']) {
    const hub = gitHub(tree)
    const res = await pr(hub, edit(file), inSandbox)
    assert.deepEqual([res.ok, res.pr, res.prError?.code], [true, null, 'CI_CHANGE'], file)
    assert.equal(hub.calls.some(([route]) => route.startsWith('POST')), false)
  }
  const hub = gitHub(tree)
  const res = await pr(hub, edit('.github/workflows/ci.yml'), { ...inSandbox, allowCiChanges: true })
  assert.equal(res.pr.number, 7)
  assert.match(hub.sent('POST /pulls')[0].body, /Review these first[^]*ci\.yml/)

  const scripts = gitHub(tree)
  await pr(scripts, edit('package.json'))
  assert.match(scripts.sent('POST /pulls')[0].body, /Review these first[^]*package\.json/)
  const text = gitHub(tree)
  await pr(text, edit('a.txt'))
  assert.doesNotMatch(text.sent('POST /pulls')[0].body, /Review these first/)
})

test('a pull request that GitHub refuses keeps the result and names the pushed branch', async () => {
  const res = await pr(gitHub(tree, { fail: route => route === 'POST /pulls' }), scriptedModel([[['write_file', { path: 'a.txt', text: 'x\n' }]]]))
  assert.equal(res.ok, true)
  assert.deepEqual([res.pr, res.prError.code], [null, 'GITHUB_API_ERROR'])
  assert.match(res.prError.branch, /^oneg\//)
  assert.doesNotMatch(res.prError.message, new RegExp(token))
})

test('telemetry sends one trace of nested spans, and content only when asked', async () => {
  const sent = []
  const telemetry = captureContent => ({
    otlpEndpoint: 'https://otel.example/base', headers: { 'x-key': 'k' }, serviceName: 'svc', captureContent,
    fetch: async (url, init) => { sent.push([url, init, JSON.parse(init.body)]); return new Response(null, { status: 200 }) }
  })
  const steps = () => scriptedModel([[['read', { path: 'a.txt' }]], [['exec', { cmd: 'node', args: ['-v'] }]]])
  await run(steps(), { telemetry: telemetry(false), test: ['node', '-e', '0'] })
  assert.equal(sent.length, 1)
  const [url, init, { resourceSpans: [{ resource, scopeSpans: [{ spans }] }] }] = sent[0]
  assert.equal(url, 'https://otel.example/base/v1/traces')
  assert.equal(init.headers['x-key'], 'k')
  assert.equal(resource.attributes[0].value.stringValue, 'svc')
  const byName = Object.fromEntries(spans.map(span => [span.name, span]))
  const attribute = (span, name) => Object.values(span.attributes.find(({ key }) => key === name)?.value ?? {})[0]
  const root = byName['invoke_agent oneg']
  assert.equal(root.parentSpanId, undefined)
  assert.equal(new Set(spans.map(({ traceId }) => traceId)).size, 1)
  const parentOf = span => spans.find(({ spanId }) => spanId === span.parentSpanId)?.name
  assert.equal(parentOf(byName['chat test/model']), 'invoke_agent oneg')
  assert.equal(parentOf(byName['execute_tool exec']), 'chat test/model')
  assert.equal(parentOf(byName['sandbox exec']), 'execute_tool exec')
  assert.ok(byName['sandbox verification'])
  assert.equal(attribute(byName['chat test/model'], 'gen_ai.usage.input_tokens'), '100')
  assert.ok(spans.every(span => BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano)))
  assert.doesNotMatch(init.body, /alpha|Do it/)

  await run(steps(), { telemetry: telemetry(true) })
  assert.match(sent[1][1].body, /alpha/)
  assert.match(sent[1][1].body, /Do it/)
})

test('a broken collector never fails a run, and bad settings fail before it starts', async () => {
  const down = { otlpEndpoint: 'https://otel.example', fetch: async () => { throw new Error('down') } }
  assert.equal((await run(scriptedModel([]), { telemetry: down })).ok, true)
  assert.throws(() => createTelemetry({ otlpEndpoint: 'https://u:p@otel.example' }), /without credentials/)
  assert.throws(() => createTelemetry({ otlpEndpoint: 'file:///x' }), /http/)
})

test('results report the cache, and a budget caps a price card', async () => {
  const usage = { inputTokens: 1000, outputTokens: 10, cachedInputTokens: 600, cacheCreationInputTokens: 100 }
  const res = await run(scriptedModel([], { usage }), { pricing: { ...pricing, cachedInputMicrosPerMillion: 100_000, cacheWriteInputMicrosPerMillion: 1_250_000 }, budget: 0.5 })
  assert.deepEqual([res.cacheHitRate, res.cacheSavingsUSD], [0.6, 0.000515])
  assert.equal(res.usage.cacheCreationInputTokens, 100)
  const plain = await run(scriptedModel([]))
  assert.deepEqual([plain.cacheHitRate, plain.cacheSavingsUSD, plain.costUSD], [null, null, null])
})
