import test from 'node:test'
import assert from 'node:assert/strict'
import { TRIMMED_RESULT, compactTurns } from './compact.mjs'
import { createProvider } from './index.mjs'
import { buildMessages } from './schema.mjs'
import { launch } from '../host/launch.mjs'

const big = (text = 'x') => JSON.stringify({ text: text.repeat(2000) })
const turn = (name, args, result = big()) => ({ calls: [{ name, args: JSON.stringify(args), result }] })
const edit = (path, result = '{"path":"' + path + '"}') => turn('apply_patch', { path, before: 'a', after: 'b' }, result)
const filler = () => Array.from({ length: 4 }, (_, i) => turn('mcp__docs__page', { i }))
const trimmed = turns => turns.map(({ calls }) => calls.map(({ result }) => result === TRIMMED_RESULT))

test('a history under the limit is left alone', () => {
  const turns = [turn('read', { path: 'a' }), edit('a'), ...filler()]
  const before = structuredClone(turns)
  assert.equal(compactTurns(turns, 1_000_000), 0)
  assert.deepEqual(turns, before)
})

test('only output replaced by a later edit or repeat is trimmed', () => {
  const turns = [
    turn('read', { path: 'a' }), // edited later
    turn('read', { path: 'b' }), // read again as part of a batch
    turn('read', { path: 'c' }), // read again in full
    turn('read', { path: 'c', startLine: 1 }), // covered by that later read
    turn('read_many', { paths: ['a', 'b'] }), // b is still current
    turn('exec', { cmd: 'node', args: ['--test'] }), // ran before the edit
    turn('mcp__docs__page', { id: 1 }), // unknown meaning, always kept
    edit('a'),
    turn('read', { path: 'c' }),
    turn('exec', { cmd: 'node', args: ['--test'] }),
    ...filler()
  ]
  assert.ok(compactTurns(turns, 25_000) > 0)
  assert.deepEqual(trimmed(turns).flat().slice(0, 10),
    [true, true, true, true, false, true, false, false, false, false])
})

test('a refused edit or failed read replaces nothing', () => {
  const turns = [
    turn('read', { path: 'a' }), turn('list', {}), turn('read', { path: 'b' }), turn('read', { path: 'c' }),
    edit('a', '{"error":"no_match","message":"x"}'),
    turn('read', { path: 'b' }, '{"error":"not_found"}'),
    turn('read_many', { paths: ['c', 'd'] }, JSON.stringify([{ path: 'c', text: 'x' }, { path: 'd', error: 'not_found' }])),
    ...filler()
  ]
  assert.equal(compactTurns(turns, 5000), 0)
})

test('the last four turns are never trimmed, even when obsolete', () => {
  const turns = [...filler(), turn('read', { path: 'a' }), edit('a'), turn('exec', { cmd: 'node', args: [] }), edit('b')]
  assert.equal(compactTurns(turns, 1000), 0)
})

test('a small saving is not worth a cache miss', () => {
  const turns = [turn('read', { path: 'a' }), edit('a'), ...filler(), ...filler()]
  assert.equal(compactTurns(turns, 12_000), 0)
})

test('messages are append-only except at a few trims, and stay bounded', () => {
  const limit = 32 * 1024
  const facts = []
  let previous
  let trims = 0
  let sent = 0
  let full = 0
  for (let i = 0; i < 60; i++) {
    const [name, args, result] = [
      ['read', { path: 'a.mjs' }, big(String(i % 10))],
      ['apply_patch', { path: 'a.mjs', before: 'a' + i, after: 'b' + i }, '{"path":"a.mjs"}'],
      ['exec', { cmd: 'node', args: ['--test'] }, big('e')]
    ][i % 3]
    facts.push({ kind: 'call', callId: 'c' + i, name, args: JSON.stringify(args) })
    facts.push({ kind: 'result', callId: 'c' + i, name, args: result })
    const before = structuredClone(facts)
    const { messages } = buildMessages('fix', facts, 'openrouter', { compactAbove: limit })
    assert.deepEqual(facts, before, 'committed facts never change')
    const plain = buildMessages('fix', facts, 'openrouter').messages
    assert.deepEqual(messages.map(m => [m.role, m.tool_call_id]), plain.map(m => [m.role, m.tool_call_id]))
    if (previous && JSON.stringify(messages.slice(0, previous.length)) !== JSON.stringify(previous)) trims++
    previous = messages
    const size = JSON.stringify(messages).length
    assert.ok(size < limit * 1.5, `turn ${i} sent ${size} bytes`)
    sent += size
    full += JSON.stringify(plain).length
  }
  assert.ok(trims >= 1 && trims <= 6, `${trims} trims`)
  assert.ok(sent < full * 0.6, `${sent} of ${full} bytes`)
})

test('compactAbove is validated', async () => {
  const provider = createProvider({ id: 'openai-direct', apiKey: 'test', fetch: () => assert.fail('no request') })
  for (const compactAbove of [0, -1, 1.5, '9', null]) {
    await assert.rejects(provider.complete({ model: 'm', task: 'fix', facts: [], compactAbove }), TypeError)
  }
})

test('a long launch() stays inside its input limit and journals the full output', async () => {
  // Sixteen rounds of read then edit on a 12 KB file. Untrimmed, that passes the
  // 40,000-token cap at four bytes a token and the run would be stopped.
  const body = '// ' + 'x'.repeat(12_000) + '\n'
  const run = async compactHistory => {
    let largest = 0
    let calls = 0
    const provider = createProvider({
      id: 'openai-direct', apiKey: 'test',
      async fetch(_, { body: raw }) {
        const { messages } = JSON.parse(raw)
        const inputTokens = Math.ceil(raw.length / 4)
        largest = Math.max(largest, inputTokens)
        const n = calls++
        const step = n >= 32 ? null : n % 2 ? ['apply_patch', { path: 'a.mjs', before: `n = ${n >> 1}\n`, after: `n = ${(n >> 1) + 1}\n` }]
          : ['read', { path: 'a.mjs' }]
        if (step?.[0] === 'apply_patch') assert.match(messages.at(-1).content, new RegExp(`n = ${n >> 1}\\\\n`))
        return Response.json({
          model: 'm', usage: { prompt_tokens: inputTokens, completion_tokens: 10 },
          choices: [{
            finish_reason: step ? 'tool_calls' : 'stop',
            message: step
              ? { role: 'assistant', content: null, tool_calls: [{ id: 'c' + n, type: 'function', function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }
              : { role: 'assistant', content: 'Done.' }
          }]
        })
      }
    })
    const job = await launch({
      files: { 'a.mjs': body + 'n = 0\n' }, task: 'Count to sixteen', model: 'm', provider,
      sandbox: { id: 'e2b', create: async () => {
        let files
        return {
          id: 'vm', async writeFiles(input) { files = input }, async readFile(path) { return files[path] },
          async run() { return { exitCode: files['a.mjs'].endsWith('n = 16\n') ? 0 : 1 } }, async close() {}
        }
      } },
      stream: false, modelCalls: 40, maxOutputTokens: 1000, compactHistory,
      pricing: { inputMicrosPerMillion: 1, outputMicrosPerMillion: 1, maxInputTokens: 40_000, inferenceMicrosUSD: 1_000_000 }
    })
    try {
      return { result: await job.wait(), largest, spec: job.host.specs[0] }
    } finally {
      await job.close()
    }
  }
  const [trimmedRun, fullRun] = await Promise.all([run(undefined), run(false)])
  assert.equal(trimmedRun.spec.harness.compactHistory, true)
  assert.equal(trimmedRun.result.outcome, 'succeeded')
  assert.ok(trimmedRun.largest < 30_000, `largest request ${trimmedRun.largest} tokens`)
  assert.equal(fullRun.spec.harness.compactHistory, undefined)
  assert.equal(fullRun.result.outcome, 'budget_exhausted')
})
