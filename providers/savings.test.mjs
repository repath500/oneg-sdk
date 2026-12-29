import test from 'node:test'
import assert from 'node:assert/strict'
import { createProvider } from './index.mjs'
import { TRIMMED_RESULT, compactTurns } from './compact.mjs'
import { assertSchema, validateSchema } from './json-schema.mjs'
import { buildRepoMap } from './repo-map.mjs'
import { buildMessages } from './schema.mjs'
import { cacheReport, estimate } from '../host/meter.mjs'

const history = turns => Array.from({ length: turns }, (_, i) => [
  { kind: 'call', callId: `c${i}`, name: 'read', args: JSON.stringify({ path: `f${i}` }) },
  { kind: 'result', callId: `c${i}`, name: 'read', args: '{"text":"x"}' }
]).flat()
const chat = { model: 'm', usage: { prompt_tokens: 1000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 700, cache_write_tokens: 200 } }, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }

/** The body of one request and what the provider made of the reply. */
async function send(options, input, reply = chat) {
  let body
  const provider = createProvider({ apiKey: 'test', ...options, fetch: async (_, init) => { body = JSON.parse(init.body); return Response.json(reply) } })
  const result = await provider.complete({ model: 'm', task: 'Fix it', facts: [], promptCache: true, ...input })
  return { body, result }
}
const marks = value => JSON.stringify(value).split('"cache_control"').length - 1

test('Anthropic: the last history block carries a third marker that moves with it', async () => {
  const reply = {
    model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }],
    usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 700, cache_creation_input_tokens: 200 }
  }
  const { body, result } = await send({ id: 'anthropic', cacheTtl: '1h' }, { facts: history(2) }, reply)
  assert.deepEqual(body.messages.at(-1).content.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' })
  assert.equal(marks(body), 3)
  assert.deepEqual([result.usage.inputTokens, result.usage.cachedInputTokens, result.usage.cacheCreationInputTokens], [1000, 700, 200])
  const long = await send({ id: 'anthropic' }, { facts: history(1), remainingCalls: 3 }, reply)
  assert.ok(marks(long.body) <= 4)
  const off = await send({ id: 'anthropic' }, { facts: history(2), promptCache: false }, reply)
  assert.equal(marks(off.body), 2)
  assert.throws(() => createProvider({ id: 'openai-direct', apiKey: 'x', cacheTtl: '1h' }), /cacheTtl/)
})

test('OpenRouter: Anthropic and Gemini models get markers, others only a stable key', async () => {
  const claude = await send({ id: 'openrouter', upstream: 'anthropic' }, { model: 'anthropic/claude-sonnet-5-6', facts: history(1) })
  assert.equal(claude.body.messages[0].content[0].cache_control.type, 'ephemeral')
  assert.equal(claude.body.tools.at(-1).cache_control.type, 'ephemeral')
  assert.equal(marks(claude.body), 3)
  assert.equal(typeof claude.body.messages.find(({ role }) => role === 'tool').content, 'string')
  assert.equal(claude.result.usage.cacheCreationInputTokens, 200)
  assert.equal(marks((await send({ id: 'openrouter', upstream: 'google' }, { model: 'google/gemini-3-pro' })).body), 3)
  const other = await send({ id: 'openrouter', upstream: 'tencent' }, { model: 'tencent/hy4.1-flash' })
  assert.equal(marks(other.body), 0)
  const later = await send({ id: 'openrouter', upstream: 'tencent' }, { model: 'tencent/hy4.1-flash', facts: history(5) })
  assert.ok(other.body.prompt_cache_key)
  assert.equal(later.body.prompt_cache_key, other.body.prompt_cache_key)
  // The key names the shared prefix: the instructions and the tools.
  const more = await send({ id: 'openrouter', upstream: 'tencent' }, { model: 'tencent/hy4.1-flash', writeFile: true })
  assert.notEqual(more.body.prompt_cache_key, other.body.prompt_cache_key)
})

test('OpenAI: a stable key, optional retention, and responses are never stored', async () => {
  const direct = await send({ id: 'openai-direct', promptCacheRetention: '24h' })
  assert.equal(direct.body.prompt_cache_retention, '24h')
  assert.ok(direct.body.prompt_cache_key)
  const reply = { model: 'm', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 9, output_tokens: 1 } }
  const { body } = await send({ id: 'openai-responses', promptCacheRetention: 'in_memory' }, {}, reply)
  assert.equal(body.store, false)
  assert.equal(body.prompt_cache_retention, 'in_memory')
  assert.ok(body.prompt_cache_key.length <= 64)
  const plain = await send({ id: 'openai-direct' }, { promptCache: false })
  assert.equal('prompt_cache_key' in plain.body || 'prompt_cache_retention' in plain.body, false)
  assert.throws(() => createProvider({ id: 'openai-direct', apiKey: 'x', promptCacheRetention: '1y' }), /promptCacheRetention/)
  // A local server may refuse fields that it does not know.
  assert.equal('prompt_cache_key' in (await send({ id: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' })).body, false)
})

test('the prefix of a request never changes while calls are used up', () => {
  const tool = name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object' } } })
  const build = (turns, remainingCalls, externalTools) => buildMessages('Fix', history(turns), 'openai-direct', { remainingCalls, externalTools, concisePrompt: true, repoMap: 'MAP' }).messages
  const first = build(2, 9, [tool('b'), tool('a')])
  const second = build(3, 1, [tool('a'), tool('b')])
  const stable = first.filter(({ content }) => !/remain/i.test(content ?? ''))
  assert.deepEqual(second.slice(0, stable.length), stable)
})

test('external tools are sent in one order, however they were registered', async () => {
  const tool = name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object' } } })
  const names = async list => (await send({ id: 'openai-direct' }, { externalTools: list.map(tool) })).body.tools.map(({ function: { name } }) => name)
  assert.deepEqual(await names(['zeta', 'alpha']), await names(['alpha', 'zeta']))
})

test('the concise prompt is shorter, and off unless it is asked for', () => {
  const size = concisePrompt => buildMessages('Fix', [], 'openai-direct', { concisePrompt, multiTool: true, lineReads: true }).messages[0].content.length
  assert.ok(size(true) !== size(false))
  assert.equal(size(undefined), size(false))
})

test('cache use and savings are reported only when they can be known', () => {
  const price = { inputMicrosPerMillion: 3_000_000, outputMicrosPerMillion: 15_000_000, cachedInputMicrosPerMillion: 300_000, cacheWriteInputMicrosPerMillion: 3_750_000 }
  assert.equal(estimate(price, 1_000_000, 0, 700_000, 200_000), 300_000 + 210_000 + 750_000)
  const usage = { inputTokens: 1_000_000, cachedInputTokens: 700_000, cacheCreationInputTokens: 200_000 }
  assert.deepEqual(cacheReport(usage, price), { cacheHitRate: 0.7, cacheSavingsUSD: 1.74 })
  assert.deepEqual(cacheReport(usage), { cacheHitRate: 0.7, cacheSavingsUSD: null })
  assert.deepEqual(cacheReport({ inputTokens: 5 }, price), { cacheHitRate: null, cacheSavingsUSD: null })
})

const turn = (name, args, result) => ({ calls: [{ name, args: JSON.stringify(args), result }] })
const small = i => turn('mcp__docs__page', { i }, '{"ok":true}')

test('a file that mentions an error does not count as a failed read', () => {
  const batch = JSON.stringify([{ path: 'a', text: 'throw {"error":"x"}'.repeat(200) }])
  const turns = [turn('read', { path: 'a' }, 'y'.repeat(9000)), turn('read_many', { paths: ['a'] }, batch), ...[1, 2, 3, 4].map(small)]
  assert.ok(compactTurns(turns, 8000) > 0)
  assert.equal(turns[0].calls[0].result, TRIMMED_RESULT)
})

test('old results that are still current are cut to a preview, but recent ones are not', () => {
  const log = `START${'x'.repeat(40_000)}END`
  const make = () => [turn('exec', { cmd: 'a' }, log), turn('mcp__docs__page', { i: 0 }, log), ...[1, 2, 3, 4].map(small), turn('exec', { cmd: 'b' }, log)]
  const untouched = make()
  assert.equal(compactTurns(untouched, 50_000), 0)
  const turns = make()
  assert.ok(compactTurns(turns, 50_000, { trimLarge: true, minSaving: 1 / 8 }) > 70_000)
  const cut = JSON.parse(turns[1].calls[0].result)
  assert.equal(cut.originalBytes, log.length)
  assert.match(cut.preview, /^START[^]*END$/)
  assert.equal(turns.at(-1).calls[0].result, log)
})

test('the repository map is bounded, repeatable, and puts relevant files first', () => {
  const files = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`src/part${i}.ts`, `export function thing${i}() {}\n`]))
  files['src/billing.ts'] = 'const x = 1\nexport async function chargeCustomer() {}\nexport class Invoice {}\n'
  files['AGENTS.md'] = 'Always run the linter before you finish any task here.\n'
  const map = buildRepoMap(files, { task: 'Fix the invoice rounding when we charge a customer', maxBytes: 4096 })
  assert.ok(Buffer.byteLength(map) <= 4096)
  assert.equal(map, buildRepoMap(Object.fromEntries(Object.entries(files).reverse()), { task: 'Fix the invoice rounding when we charge a customer', maxBytes: 4096 }))
  assert.match(map, /Definitions[^\n]*\nsrc\/billing\.ts: chargeCustomer:2 Invoice:3/)
  assert.match(map, /Always run the linter/)
  assert.match(buildRepoMap({ 'a.py': 'def go():\n  pass\n' }, {}), /a\.py: go:1/)
})

test('JSON Schema: values are checked and unsupported keywords are refused', () => {
  const schema = {
    type: 'object', required: ['name', 'tags'], additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 2, pattern: '^[a-z]+$' }, tags: { type: 'array', items: { $ref: '#/$defs/tag' }, maxItems: 2, uniqueItems: true },
      size: { anyOf: [{ type: 'integer', minimum: 1 }, { const: null }] }
    },
    $defs: { tag: { enum: ['a', 'b'] } }
  }
  assertSchema(schema)
  const errors = value => validateSchema(schema, value).errors
  assert.deepEqual(errors({ name: 'ok', tags: ['a'], size: null }), [])
  assert.match(errors({ name: 'X', tags: ['a', 'a', 'c'], more: 1 }).join('\n'), /name[^]*tags[^]*repeat[^]*unexpected property 'more'/)
  assert.match(errors({ tags: [], size: 0 }).join('\n'), /missing 'name'[^]*allowed shapes/)
  assert.deepEqual(errors([]), ['result must be object, not array'])
  assert.throws(() => assertSchema({ type: 'object', patternProperties: {} }), /unsupported keyword 'patternProperties'/)
  assert.throws(() => assertSchema({ $ref: '#/$defs/none' }), /does not point/)
  assert.throws(() => assertSchema({ type: 'text' }), /invalid 'type'/)
  assert.equal(validateSchema({ type: 'object', properties: { a: false } }, JSON.parse('{"__proto__":1}')).valid, true)
})
