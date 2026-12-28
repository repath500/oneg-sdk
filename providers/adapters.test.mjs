import assert from 'node:assert/strict'
import test from 'node:test'
import { createProvider, HARNESS_TOOLS, isProviderError } from './index.mjs'
import { buildMessages, buildSystemPrompt, buildTools, SYSTEM_PROMPT, validateToolArguments } from './schema.mjs'

const sha = 'a'.repeat(64)
const call = (callId, name, args) => ({ kind: 'call', callId, name, args: JSON.stringify(args) })
const result = (callId, name, args = '{"ok":true}') => ({ kind: 'result', callId, name, args })
const facts = [call('c1', 'read', { path: 'a' }), result('c1', 'read')]
const sse = (events, done = false) => events.map(event => `event: ${event.type ?? 'x'}\ndata: ${JSON.stringify(event)}\n\n`).join('') +
  (done ? 'data: [DONE]\n\n' : '')

// Each reply is a JSON body, or a string sent as an event stream in 7-byte pieces.
function setup(id, replies, options = {}) {
  const requests = []
  const provider = createProvider({
    id, apiKey: 'secret-key', ...options,
    async fetch(url, init) {
      requests.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      const reply = replies.shift()
      if (typeof reply !== 'string') return Response.json(reply)
      const bytes = new TextEncoder().encode(reply)
      return new Response(new ReadableStream({
        start(controller) {
          for (let at = 0; at < bytes.length; at += 7) controller.enqueue(bytes.subarray(at, at + 7))
          controller.close()
        }
      }))
    }
  })
  return { requests, complete: input => provider.complete({ model: 'm', task: 'Fix it', facts: [], ...input }) }
}
const fails = (promise, code) => assert.rejects(promise, error => isProviderError(error) && error.code === code)

// ---- Anthropic ----

const claude = (content, stop = 'tool_use', usage = {}) => ({
  type: 'message', role: 'assistant', model: 'claude-x', content, stop_reason: stop,
  usage: { input_tokens: 10, output_tokens: 5, ...usage }
})
const thinking = { type: 'thinking', thinking: '', signature: 'sig' }

test('anthropic sends its own wire format with cached system and tools', async () => {
  const { requests, complete } = setup('anthropic', [claude([{ type: 'tool_use', id: 't1', name: 'read', input: { path: 'a' } }])])
  assert.deepEqual(await complete({ facts }), {
    fact: { kind: 'call', callId: 't1', name: 'read', args: '{"path":"a"}' },
    usage: { inputTokens: 10, outputTokens: 5 }, model: 'claude-x'
  })
  const [{ url, headers, body }] = requests
  assert.equal(url, 'https://api.anthropic.com/v1/messages')
  assert.equal(headers['x-api-key'], 'secret-key')
  assert.equal(headers['anthropic-version'], '2023-06-01')
  assert.equal(headers.Authorization, undefined)
  assert.deepEqual(body.system, [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }])
  assert.deepEqual(body.tools.map(tool => tool.name), HARNESS_TOOLS.map(tool => tool.function.name))
  assert.deepEqual(body.tools.map(tool => !!tool.cache_control), [false, false, false, false, true])
  assert.deepEqual(body.tools[0].input_schema, HARNESS_TOOLS[0].function.parameters)
  assert.deepEqual(body.tool_choice, { type: 'auto', disable_parallel_tool_use: true })
  assert.ok(body.max_tokens > 0)
  assert.deepEqual(body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'Fix it' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'read', input: { path: 'a' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '{"ok":true}' }] }
  ])
})

test('anthropic replays thinking blocks unchanged and in order only when asked', async () => {
  const content = [thinking, { type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 'c1', name: 'read', input: { path: 'a' } }]
  const { requests, complete } = setup('anthropic', [claude(content), claude([{ type: 'text', text: 'Done' }], 'end_turn'),
    claude([{ type: 'text', text: 'Done' }], 'end_turn')])
  const first = await complete({ preserveReasoning: true })
  const turnContext = { c1: structuredClone(first.assistantContext) }
  const done = await complete({ facts, turnContext, preserveReasoning: true })
  assert.equal(done.fact.kind, 'done')
  assert.deepEqual(requests[1].body.messages[1], { role: 'assistant', content })
  await complete({ facts, turnContext })
  assert.deepEqual(requests[2].body.messages[1].content, content.slice(1))
})

test('anthropic counts cached input in the total and reports thinking tokens', async () => {
  const usage = { cache_read_input_tokens: 90, cache_creation_input_tokens: 20, output_tokens_details: { thinking_tokens: 3 } }
  const { complete } = setup('anthropic', [claude([{ type: 'text', text: 'Done' }], 'end_turn', usage)])
  assert.deepEqual((await complete()).usage, { inputTokens: 120, outputTokens: 5, cachedInputTokens: 90, reasoningTokens: 3 })
})

const claudeStream = [
  { type: 'message_start', message: { ...claude([], null), usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 4 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'ping' },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Réa' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ding' } },
  { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't1', name: 'read', input: {} } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"a"}' } },
  { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 't2', name: 'list', input: {} } },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
  { type: 'message_stop' }
]

test('anthropic streams text, thinking and parallel tool calls', async () => {
  const { requests, complete } = setup('anthropic', [sse(claudeStream)])
  const deltas = []
  const reply = await complete({ stream: true, multiTool: true, onDelta: text => deltas.push(text) })
  assert.deepEqual(deltas, ['Réa', 'ding'])
  assert.deepEqual(reply.facts, [call('t1', 'read', { path: 'a' }), { kind: 'call', callId: 't2', name: 'list', args: '{}' }])
  assert.deepEqual(reply.usage, { inputTokens: 14, outputTokens: 9, cachedInputTokens: 4 })
  assert.deepEqual(reply.assistantContext.native.content[0], { type: 'thinking', thinking: 'hm', signature: 'sig' })
  assert.equal(requests[0].body.stream, true)
  assert.equal(requests[0].headers.Accept, 'text/event-stream')
  assert.equal(requests[0].body.tool_choice.disable_parallel_tool_use, false)
})

test('anthropic rejects cut-off streams, stream errors, refusals and unknown shapes', async () => {
  const { complete } = setup('anthropic', [
    sse(claudeStream.slice(0, -1)), sse([claudeStream[0], { type: 'error', error: { type: 'overloaded_error' } }]),
    claude([], 'refusal'), claude([], 'pause_turn'), { type: 'message' }, { type: 'error', error: { message: 'secret-key' } }
  ])
  await fails(complete({ stream: true }), 'INVALID_RESPONSE')
  await assert.rejects(complete({ stream: true }), isProviderError)
  await fails(complete({ recoverableErrors: true }), 'INVALID_RESPONSE')
  await fails(complete({ recoverableErrors: true }), 'INVALID_FINISH_REASON')
  await fails(complete(), 'INVALID_RESPONSE')
  await fails(complete(), 'UPSTREAM_ERROR')
})

// ---- OpenAI Responses ----

const reasoning = { type: 'reasoning', id: 'rs1', summary: [], encrypted_content: 'blob' }
const gpt = (output, extra) => ({
  model: 'gpt-x', status: 'completed', error: null, incomplete_details: null, output,
  usage: { input_tokens: 20, input_tokens_details: { cached_tokens: 8 }, output_tokens: 6, output_tokens_details: { reasoning_tokens: 2 } },
  ...extra
})
const functionCall = { type: 'function_call', id: 'fc1', call_id: 'c1', name: 'read', arguments: '{"path":"a"}' }
const outputText = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] }

test('openai-responses maps tools, history and reasoning items', async () => {
  const { requests, complete } = setup('openai-responses', [gpt([reasoning, functionCall]), gpt([outputText])])
  const first = await complete({ maxOutputTokens: 99 })
  assert.deepEqual(first.fact, facts[0])
  assert.deepEqual(first.usage, { inputTokens: 20, outputTokens: 6, cachedInputTokens: 8, reasoningTokens: 2 })
  const done = await complete({ facts, turnContext: { c1: first.assistantContext }, preserveReasoning: true })
  assert.equal(done.fact.args, 'Done')
  const [{ url, headers, body }, second] = requests
  assert.equal(url, 'https://api.openai.com/v1/responses')
  assert.equal(headers.Authorization, 'Bearer secret-key')
  assert.equal(body.instructions, SYSTEM_PROMPT)
  assert.equal(body.store, false)
  assert.equal(body.max_output_tokens, 99)
  assert.equal(body.parallel_tool_calls, false)
  assert.deepEqual(body.tools[0], { type: 'function', ...HARNESS_TOOLS[0].function, strict: false })
  assert.deepEqual(second.body.input, [
    { role: 'user', content: 'Fix it' }, reasoning,
    { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{"path":"a"}' },
    { type: 'function_call_output', call_id: 'c1', output: '{"ok":true}' }
  ])
})

test('openai-responses streams text and takes the result from the final event', async () => {
  const truncated = gpt([], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })
  const { complete } = setup('openai-responses', [
    sse([{ type: 'response.created', response: {} }, { type: 'response.output_text.delta', delta: 'Do' },
      { type: 'response.output_text.delta', delta: 'ne' }, { type: 'response.completed', response: gpt([outputText]) }]),
    sse([{ type: 'response.incomplete', response: truncated }]), truncated,
    sse([{ type: 'response.failed', response: gpt([], { status: 'failed', error: { code: 'x' } }) }]),
    sse([{ type: 'response.output_text.delta', delta: 'Do' }]),
    gpt([{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }])
  ])
  const deltas = []
  assert.equal((await complete({ stream: true, onDelta: text => deltas.push(text) })).fact.args, 'Done')
  assert.deepEqual(deltas, ['Do', 'ne'])
  assert.equal((await complete({ stream: true, recoverableErrors: true })).modelError.code, 'output_truncated')
  await fails(complete(), 'INVALID_FINISH_REASON')
  await fails(complete({ stream: true }), 'UPSTREAM_ERROR')
  await fails(complete({ stream: true }), 'INVALID_RESPONSE')
  await fails(complete(), 'INVALID_RESPONSE')
})

// ---- Gemini ----

const gemini = (parts, finishReason = 'STOP', extra) => ({
  modelVersion: 'gemini-x', candidates: [{ content: { role: 'model', parts }, finishReason }],
  usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 4, thoughtsTokenCount: 6, cachedContentTokenCount: 10 }, ...extra
})

test('google maps tools and history, and keeps signatures on their calls', async () => {
  const { requests, complete } = setup('google', [
    gemini([{ text: 'hm', thought: true }, { functionCall: { name: 'read', args: { path: 'a' }, id: 'g1' }, thoughtSignature: 'sig' }]),
    gemini([{ text: 'Done' }]), gemini([{ text: 'Done' }])
  ])
  const first = await complete({ maxOutputTokens: 50 })
  assert.deepEqual(first.fact, call('g1', 'read', { path: 'a' }))
  assert.deepEqual(first.usage, { inputTokens: 30, outputTokens: 10, cachedInputTokens: 10, reasoningTokens: 6 })
  const history = [first.fact, result('g1', 'read', '[1]')]
  await complete({ facts: history, turnContext: { g1: first.assistantContext } })
  await complete({ facts: history })
  const [{ url, headers, body }, second, third] = requests
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/m:generateContent')
  assert.equal(headers['x-goog-api-key'], 'secret-key')
  assert.ok(!url.includes('secret-key'))
  assert.deepEqual(body.systemInstruction, { parts: [{ text: SYSTEM_PROMPT }] })
  assert.deepEqual(body.generationConfig, { maxOutputTokens: 50 })
  const declared = body.tools[0].functionDeclarations
  assert.equal(JSON.stringify(declared).includes('additionalProperties'), false)
  assert.equal(declared.find(tool => tool.name === 'list').parameters, undefined)
  assert.deepEqual(declared[0].parameters.required, ['path'])
  assert.deepEqual(second.body.contents, [
    { role: 'user', parts: [{ text: 'Fix it' }] },
    { role: 'model', parts: [{ functionCall: { name: 'read', args: { path: 'a' }, id: 'g1' }, thoughtSignature: 'sig' }] },
    { role: 'user', parts: [{ functionResponse: { id: 'g1', name: 'read', response: { result: '[1]' } } }] }
  ])
  // Without its context the call still needs a signature, so the documented placeholder goes in.
  assert.equal(third.body.contents[1].parts[0].thoughtSignature, 'skip_thought_signature_validator')
})

test('google streams, invents unique call IDs and keeps signed parts apart', async () => {
  const chunk = (parts, extra) => ({ modelVersion: 'gemini-x', candidates: [{ content: { parts }, ...extra }] })
  const { requests, complete } = setup('google', [sse([
    chunk([{ text: 'Rea' }]), chunk([{ text: 'ding' }]), chunk([{ text: '', thoughtSignature: 's0' }]),
    chunk([{ functionCall: { name: 'list' } }, { functionCall: { name: 'read', args: { path: 'b' } } }]),
    { ...chunk([], { finishReason: 'STOP' }), usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } }
  ]), sse([chunk([{ text: 'Rea' }])])])
  const deltas = []
  const prior = [call('call_2', 'list', {}), result('call_2', 'list')]
  const reply = await complete({ facts: prior, stream: true, multiTool: true, onDelta: text => deltas.push(text) })
  assert.equal(requests[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/m:streamGenerateContent?alt=sse')
  assert.deepEqual(deltas, ['Rea', 'ding'])
  assert.deepEqual(reply.facts.map(fact => fact.callId), ['call_3', 'call_4'])
  assert.deepEqual(reply.usage, { inputTokens: 3, outputTokens: 2 })
  assert.deepEqual(reply.assistantContext.native.content.slice(0, 2), [{ text: 'Reading' }, { text: '', thoughtSignature: 's0' }])
  await fails(complete({ stream: true }), 'INVALID_RESPONSE')
})

test('google classifies malformed calls, blocks and model names', async () => {
  const malformed = { ...gemini([], 'MALFORMED_FUNCTION_CALL') }
  const { requests, complete } = setup('google', [malformed, malformed, gemini([], 'SAFETY'),
    { modelVersion: 'g', promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 3 } }])
  assert.equal((await complete({ recoverableErrors: true })).modelError.code, 'invalid_tool_json')
  await fails(complete(), 'INVALID_FINISH_REASON')
  await fails(complete({ recoverableErrors: true }), 'INVALID_FINISH_REASON')
  await fails(complete({ recoverableErrors: true }), 'INVALID_RESPONSE')
  for (const model of ['../x', 'a/b/c', 'm?key=1', 'models/../x']) await assert.rejects(complete({ model }), TypeError)
  assert.equal(requests.length, 4)
})

// ---- OpenAI-compatible and shared Chat Completions behaviour ----

const usage = { prompt_tokens: 10, completion_tokens: 2 }
const toolCalls = calls => calls.map(([id, name, args]) => ({
  id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) }
}))
const chat = (message, finish = 'stop', extra) => ({
  model: 'm', usage, choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content: null, ...message } }], ...extra
})
const chatCalls = (...calls) => chat({ tool_calls: toolCalls(calls) }, 'tool_calls')

test('openai-compatible accepts only https or loopback base URLs', async () => {
  const create = baseUrl => createProvider({ id: 'openai-compatible', baseUrl })
  for (const url of [undefined, '', 'x', 'http://example.com/v1', 'http://10.0.0.1/v1', 'http://localhost.evil.com/v1', 'ftp://localhost',
    'https://u:p@h/v1', 'https://h/v1?k=1', 'https://h/v1#x', 'http://127.0.0.1@evil.com/v1']) {
    assert.throws(() => create(url), TypeError, String(url))
  }
  for (const id of ['openai-direct', 'anthropic']) {
    assert.throws(() => createProvider({ id, apiKey: 'k', baseUrl: 'https://h/v1' }), TypeError)
    assert.throws(() => createProvider({ id, apiKey: 'k', upstream: 'x' }), TypeError)
    assert.throws(() => createProvider({ id }), TypeError)
  }
  for (const [baseUrl, url] of [['http://localhost:11434/v1/', 'http://localhost:11434/v1/chat/completions'],
    ['http://127.0.0.1:8000/v1', 'http://127.0.0.1:8000/v1/chat/completions'], ['https://llm.test/v1', 'https://llm.test/v1/chat/completions']]) {
    const { requests, complete } = setup('openai-compatible', [chat({ content: 'Done' })], { baseUrl, apiKey: undefined })
    await complete({ maxOutputTokens: 7 })
    assert.equal(requests[0].url, url)
    assert.equal(requests[0].headers.Authorization, undefined)
    assert.equal(requests[0].body.max_tokens, 7)
  }
})

test('openai-compatible accepts tool calls that finish with "stop"', async () => {
  const reply = chat({ tool_calls: toolCalls([['c1', 'read', { path: 'a' }]]) })
  const { requests, complete } = setup('openai-compatible', [reply], { baseUrl: 'https://h/v1' })
  assert.deepEqual((await complete()).fact, facts[0])
  assert.equal(requests[0].headers.Authorization, 'Bearer secret-key')
  await fails(setup('openai-direct', [structuredClone(chat({ tool_calls: toolCalls([['c1', 'list', {}]]) }))]).complete(), 'INVALID_RESPONSE')
})

test('cached and reasoning tokens appear only when the provider sends valid counts', async () => {
  const details = (cached, reasoning) => chat({ content: 'x' }, 'stop', { usage: {
    ...usage, prompt_tokens_details: { cached_tokens: cached }, completion_tokens_details: { reasoning_tokens: reasoning }
  } })
  const { complete } = setup('openai-direct', [chat({ content: 'x' }), details(8, 1), details(0), details(11, -1), details('8', 1.5)])
  const base = { inputTokens: 10, outputTokens: 2 }
  assert.deepEqual((await complete()).usage, base)
  assert.deepEqual((await complete()).usage, { ...base, cachedInputTokens: 8, reasoningTokens: 1 })
  assert.deepEqual((await complete()).usage, { ...base, cachedInputTokens: 0 })
  assert.deepEqual((await complete()).usage, base)
  assert.deepEqual((await complete()).usage, base)
})

const slips = [
  ['unknown_tool', chatCalls(['c9', 'shell', { cmd: 'id' }]), 'INVALID_RESPONSE', { callId: 'c9', name: 'shell' }],
  ['invalid_tool_arguments', chatCalls(['c9', 'read', { file: 'a' }]), 'INVALID_RESPONSE', { callId: 'c9', name: 'read' }],
  ['invalid_tool_json', chatCalls(['c9', 'read', '{"path":']), 'INVALID_RESPONSE', { callId: 'c9', name: 'read' }],
  ['output_truncated', chat({ content: 'half' }, 'length'), 'INVALID_FINISH_REASON', {}],
  ['empty_response', chat({ content: ' ' }), 'INVALID_RESPONSE', {}],
  ['too_many_tool_calls', chatCalls(['c8', 'list', {}], ['c9', 'list', {}]), 'INVALID_RESPONSE', {}]
]

for (const [code, reply, thrown, extra] of slips) {
  test(`recoverableErrors returns ${code} with usage, and throws without it`, async () => {
    const { complete } = setup('openai-direct', [structuredClone(reply), structuredClone(reply)])
    const { modelError: { message, ...rest }, ...others } = await complete({ recoverableErrors: true })
    assert.deepEqual(rest, { code, ...extra })
    assert.ok(message.length > 10)
    assert.deepEqual(others, { usage: { inputTokens: 10, outputTokens: 2 }, model: 'm' })
    await fails(complete(), thrown)
  })
}

test('recoverableErrors still throws on broken envelopes, refusals and reused IDs', async () => {
  const { complete } = setup('openai-direct', [{ ...chat({ content: 'x' }), usage: undefined }, chat({ content: 'x', refusal: 'no' }),
    chatCalls(['c1', 'list', {}]), chatCalls(['bad id', 'list', {}]), chat({ content: 'x' }, 'content_filter')])
  for (const code of ['INVALID_RESPONSE', 'INVALID_RESPONSE', 'INVALID_RESPONSE', 'INVALID_RESPONSE', 'INVALID_FINISH_REASON']) {
    await fails(complete({ facts, recoverableErrors: true }), code)
  }
})

test('a rejected turn becomes an assistant and user pair in every wire format', async () => {
  const error = { kind: 'model_error', callId: 'c9', name: 'shell', args: JSON.stringify({ code: 'unknown_tool', message: 'No such tool.' }) }
  const { messages } = buildMessages('Fix', [...facts, error], 'openai-direct')
  assert.deepEqual(messages.slice(-2), [
    { role: 'assistant', content: '[Rejected call to shell]' },
    { role: 'user', content: 'Your last response was rejected (unknown_tool): No such tool.\nNo tool ran. Continue the task with a corrected response.' }
  ])
  const plain = buildMessages('Fix', [{ ...error, callId: '', name: '', args: 'Too long' }], 'openai-direct').messages
  assert.equal(plain[2].content, '[Rejected response]')
  assert.match(plain[3].content, /Too long/)
  const claudeRun = setup('anthropic', [claude([{ type: 'text', text: 'Done' }], 'end_turn')])
  await claudeRun.complete({ facts: [...facts, error] })
  assert.deepEqual(claudeRun.requests[0].body.messages.map(message => message.role), ['user', 'assistant', 'user', 'assistant', 'user'])
  await fails(setup('openai-direct', []).complete({ facts: [facts[0], error] }), 'INVALID_HISTORY')
  await fails(setup('openai-direct', []).complete({ facts: [{ ...error, args: ' ' }] }), 'INVALID_HISTORY')
})

const piece = (index, id, name, args) => ({
  model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index, id, function: { name, arguments: args } }] }, finish_reason: null }]
})
const finish = reason => [{ model: 'm', choices: [{ index: 0, delta: {}, finish_reason: reason }] }, { model: 'm', choices: [], usage }]

test('multiTool merges interleaved streamed calls by index', async () => {
  const body = sse([piece(0, 'a', 'read', '{"pa'), piece(1, 'b', 'list', '{'), piece(0, undefined, undefined, 'th":"x"}'),
    piece(1, undefined, undefined, '}'), ...finish('tool_calls')], true)
  const { requests, complete } = setup('openai-direct', [body, body, body])
  const reply = await complete({ stream: true, multiTool: true })
  assert.deepEqual(reply.facts, [call('a', 'read', { path: 'x' }), { kind: 'call', callId: 'b', name: 'list', args: '{}' }])
  assert.deepEqual(reply.fact, reply.facts[0])
  assert.deepEqual(reply.assistantContext.callIds, ['a', 'b'])
  assert.equal(requests[0].body.parallel_tool_calls, true)
  assert.match(requests[0].body.messages[0].content, /up to 8 tools in one turn/)
  await assert.rejects(complete({ stream: true }), isProviderError)
  assert.equal((await complete({ stream: true, recoverableErrors: true })).modelError.code, 'too_many_tool_calls')
})

test('multiTool rejects index gaps, a ninth call, duplicate IDs and any bad call', async () => {
  const many = n => chatCalls(...Array.from({ length: n }, (_, i) => [`c${i}`, 'list', {}]))
  const { complete } = setup('openai-direct', [
    sse([piece(1, 'b', 'list', '{}'), ...finish('tool_calls')], true), sse([piece(8, 'b', 'list', '{}'), ...finish('tool_calls')], true),
    many(8), many(9), chatCalls(['a', 'list', {}], ['a', 'list', {}]), chatCalls(['a', 'list', {}], ['b', 'nope', {}]), many(1)
  ])
  await fails(complete({ stream: true, multiTool: true }), 'INVALID_RESPONSE')
  await assert.rejects(complete({ stream: true, multiTool: true }), isProviderError)
  assert.equal((await complete({ multiTool: true })).facts.length, 8)
  await fails(complete({ multiTool: true }), 'INVALID_RESPONSE')
  await fails(complete({ multiTool: true }), 'INVALID_RESPONSE')
  assert.equal((await complete({ multiTool: true, recoverableErrors: true })).modelError.callId, 'b')
  assert.equal((await complete({ multiTool: true })).facts, undefined)
})

test('calls made in one turn go back as one turn, however the host stored them', () => {
  const [a, b] = [call('a', 'read', { path: 'x' }), call('b', 'list', {})]
  const [ra, rb] = [result('a', 'read'), result('b', 'list')]
  const roles = (history, options) => buildMessages('t', history, 'openai-direct', options).messages.map(message => message.role).slice(2)
  const grouped = ['assistant', 'tool', 'tool']
  assert.deepEqual(roles([a, b, rb, ra], { multiTool: true }), grouped)
  assert.deepEqual(roles([a, ra, b, rb], { multiTool: true, turnContext: { a: { callIds: ['a', 'b'] } } }), grouped)
  assert.deepEqual(roles([a, ra, b, rb], { multiTool: true }), ['assistant', 'tool', 'assistant', 'tool'])
  assert.throws(() => roles([a, b, ra, rb]), { code: 'INVALID_HISTORY' })
  assert.throws(() => roles([a, b, ra], { multiTool: true }), { code: 'INVALID_HISTORY' })
  assert.deepEqual(buildMessages('t', [a, b, rb, ra], 'x', { multiTool: true }).messages.slice(3).map(m => m.tool_call_id), ['a', 'b'])
})

test('tool flags add schemas and prompt lines without touching the defaults', async () => {
  assert.deepEqual(buildTools(), HARNESS_TOOLS)
  assert.equal(buildSystemPrompt(), SYSTEM_PROMPT)
  const flags = { writeFile: true, deleteFile: true, glob: true, lineReads: true, optionalPatchDigest: true }
  const { requests, complete } = setup('openai-direct', [
    chatCalls(['a', 'write_file', { path: 'n', text: '' }]), chatCalls(['a', 'write_file', { path: 'n', text: '' }])
  ])
  assert.equal((await complete(flags)).fact.name, 'write_file')
  await fails(complete(), 'INVALID_RESPONSE')
  const tools = Object.fromEntries(requests[0].body.tools.map(tool => [tool.function.name, tool.function.parameters]))
  assert.deepEqual(Object.keys(tools), ['read', 'list', 'search', 'apply_patch', 'run_recipe', 'write_file', 'delete_file', 'glob'])
  assert.deepEqual(Object.keys(tools.read.properties), ['path', 'startLine', 'endLine'])
  assert.deepEqual(tools.apply_patch.required, ['path', 'before', 'after'])
  for (const name of ['write_file', 'delete_file', 'glob', 'startLine']) assert.ok(requests[0].body.messages[0].content.includes(name))
  await assert.rejects(complete({ writeFile: 'yes' }), TypeError)
})

test('new tool arguments are validated, and old ones stay strict by default', () => {
  const ok = [['write_file', { path: 'a', text: '' }], ['write_file', { path: 'a', text: 'x', expected: sha }], ['delete_file', { path: 'a' }],
    ['delete_file', { path: 'a', expected: sha }], ['glob', { pattern: '**/*.js' }]]
  const bad = [['write_file', { path: 'a' }], ['write_file', { path: '', text: '' }], ['write_file', { path: 'a', text: '', mode: 1 }],
    ['write_file', { path: 'a', text: '', expected: 'x' }], ['delete_file', {}], ['delete_file', { path: 'a', expected: null }], ['glob', {}],
    ['glob', { pattern: '' }], ['read', { path: 'a', startLine: 1 }], ['apply_patch', { path: 'a', before: 'x', after: 'y' }]]
  for (const [name, args] of ok) assert.equal(validateToolArguments(name, args), true, JSON.stringify([name, args]))
  for (const [name, args] of bad) assert.equal(validateToolArguments(name, args), false, JSON.stringify([name, args]))
  const lines = args => validateToolArguments('read', { path: 'a', ...args }, { lineReads: true })
  for (const args of [{}, { startLine: 2 }, { endLine: 2 }, { startLine: 2, endLine: 2 }]) assert.equal(lines(args), true)
  for (const args of [{ startLine: 0 }, { startLine: 3, endLine: 2 }, { startLine: 1.5 }, { startLine: '1' }]) assert.equal(lines(args), false)
  const patch = args => validateToolArguments('apply_patch', { path: 'a', before: 'x', after: '', ...args }, { optionalPatchDigest: true })
  assert.equal(patch({}), true)
  assert.equal(patch({ expected: sha }), true)
  assert.equal(patch({ expected: 'stale' }), false)
})

test('remainingCalls hints on the last two calls and keeps history append-only', () => {
  const build = (history, remainingCalls) => buildMessages('t', history, 'x', { remainingCalls }).messages
  const second = [...facts, call('c2', 'list', {}), result('c2', 'list')]
  assert.equal(build(facts, 3).length, build(facts).length)
  const two = build(facts, 2)
  assert.match(two.at(-1).content, /2 model calls remain/)
  const one = build(second, 1)
  assert.match(one.at(-1).content, /last model call/)
  assert.deepEqual(one.slice(0, two.length), two)
})

test('exec.script goes back to the model as it was written', async () => {
  const written = JSON.stringify({ cmd: 'node', args: ['-e'], script: 'one\ntwo' })
  const { requests, complete } = setup('openai-direct', [chatCalls(['e1', 'exec', written]), chat({ content: 'Done' }), chat({ content: 'Done' })])
  const { fact, assistantContext } = await complete({ execAllow: ['node'] })
  assert.deepEqual(JSON.parse(fact.args), { cmd: 'node', args: ['-e', 'one\ntwo'] })
  const history = [fact, result('e1', 'exec')]
  await complete({ execAllow: ['node'], facts: history, turnContext: { e1: assistantContext } })
  assert.equal(requests[1].body.messages[2].tool_calls[0].function.arguments, written)
  // Context that does not match what ran is ignored.
  await complete({ execAllow: ['node'], facts: history, turnContext: { e1: { toolArguments: { e1: '{"cmd":"node","script":"other"}' } } } })
  assert.equal(requests[2].body.messages[2].tool_calls[0].function.arguments, fact.args)
})
