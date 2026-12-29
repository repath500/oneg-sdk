// Anthropic Messages API, translated to and from the Chat Completions shape that
// schema.mjs builds and validates.
import { check, eventStream } from './stream.mjs'

const DEFAULT_MAX_TOKENS = 16_000
const FINISH = {
  tool_use: 'tool_calls', end_turn: 'stop', stop_sequence: 'stop', refusal: 'stop',
  max_tokens: 'length', model_context_window_exceeded: 'length'
}
/** The API looks back this many blocks from a marker for an earlier cache entry. */
const LOOKBACK_BLOCKS = 20

const marker = ttl => ({ cache_control: { type: 'ephemeral', ...(ttl === '1h' && { ttl }) } })

// Marks the end of the history, so the next request reads all of it from the cache.
// After a turn too long for the lookback, the previous end is marked as well.
function markHistory(turns, cache) {
  const ends = turns.flatMap(({ role }, i) => role === 'user' ? [i] : [])
  const last = ends.at(-1)
  const added = turns.slice((ends.at(-2) ?? last) + 1).reduce((sum, { content }) => sum + content.length, 0)
  for (const i of added > LOOKBACK_BLOCKS ? ends.slice(-2) : [last]) {
    const { content } = turns[i]
    content[content.length - 1] = { ...content.at(-1), ...cache }
  }
  return turns
}

function assistantBlocks(message, preserveReasoning) {
  const calls = new Map(message.tool_calls?.map(({ id, function: { name, arguments: args } }) =>
    [id, { type: 'tool_use', id, name, input: JSON.parse(args) }]))
  const items = preserveReasoning && message.native
    ? message.native : message.content ? [{ type: 'text', text: message.content }] : []
  const blocks = []
  for (const item of items) {
    if (!item.callId) blocks.push(item)
    else if (calls.has(item.callId)) {
      blocks.push(calls.get(item.callId))
      calls.delete(item.callId)
    }
  }
  return [...blocks, ...calls.values()]
}

function convertMessages(messages, preserveReasoning) {
  const turns = []
  for (const message of messages) {
    if (message.role === 'system') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.role === 'assistant' ? assistantBlocks(message, preserveReasoning)
      : message.role === 'tool' ? [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content }]
        : [{ type: 'text', text: message.content }]
    // All results for one turn must share a single user message.
    if (turns.at(-1)?.role === role) turns.at(-1).content.push(...content)
    else turns.push({ role, content })
  }
  return turns
}

export const anthropic = {
  url: () => 'https://api.anthropic.com/v1/messages',
  headers: apiKey => ({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }),

  body({ model, messages, tools, multiTool, maxOutputTokens, stream, preserveReasoning, promptCache, cacheTtl }) {
    const cache = marker(cacheTtl)
    const turns = convertMessages(messages, preserveReasoning)
    return {
      model, stream,
      max_tokens: maxOutputTokens ?? DEFAULT_MAX_TOKENS,
      system: [{ type: 'text', text: messages[0].content, ...cache }],
      messages: promptCache ? markHistory(turns, cache) : turns,
      tools: tools.map(({ function: { name, description, parameters } }, i) => ({
        name, description, input_schema: parameters, ...(i === tools.length - 1 ? cache : {})
      })),
      tool_choice: { type: 'auto', disable_parallel_tool_use: !multiTool }
    }
  },

  toCompletion(data) {
    if (data.error != null || data.type === 'error') return { error: true }
    const { usage = {} } = data
    const calls = []
    const native = []
    let content = ''
    for (const block of data.content) {
      if (block.type === 'tool_use') {
        native.push({ callId: block.id })
        calls.push({
          id: block.id, type: 'function',
          function: { name: block.name, arguments: block.json ?? JSON.stringify(block.input) }
        })
      } else {
        if (block.type === 'text') content += block.text
        // The API rejects empty text blocks, but empty thinking blocks are normal.
        if (block.type !== 'text' || block.text) native.push(block)
      }
    }
    return {
      model: data.model,
      usage: {
        // input_tokens leaves out everything the cache read or wrote.
        prompt_tokens: usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
        completion_tokens: usage.output_tokens,
        prompt_tokens_details: {
          cached_tokens: usage.cache_read_input_tokens, cache_write_tokens: usage.cache_creation_input_tokens
        },
        completion_tokens_details: { reasoning_tokens: usage.output_tokens_details?.thinking_tokens }
      },
      choices: [{
        finish_reason: FINISH[data.stop_reason] ?? data.stop_reason,
        message: {
          role: 'assistant', content,
          ...(calls.length && { tool_calls: calls }),
          ...(native.some(item => !item.callId && item.type !== 'text') && { native }),
          ...(data.stop_reason === 'refusal' && { refusal: 'refusal' })
        }
      }]
    }
  },

  stream(onDelta) {
    let message
    let done = false
    const blocks = []
    return eventStream({
      event(event) {
        check(event && !done && event.type !== 'error')
        const { type, index, delta } = event
        if (type === 'message_start') {
          check(!message)
          message = { ...event.message, usage: { ...event.message.usage } }
          return
        }
        if (type === 'ping') return
        check(message)
        if (type === 'content_block_start') {
          check(index === blocks.length)
          blocks.push({ ...event.content_block })
          if (event.content_block.type === 'tool_use') blocks[index].json = ''
        } else if (type === 'content_block_delta') {
          const block = blocks[index]
          check(block && delta)
          if (delta.type === 'text_delta') {
            check(block.type === 'text' && typeof delta.text === 'string')
            block.text += delta.text
            if (delta.text) onDelta?.(delta.text)
          } else if (delta.type === 'input_json_delta') {
            check(block.type === 'tool_use' && typeof delta.partial_json === 'string')
            block.json += delta.partial_json
          } else if (delta.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + delta.thinking
          else if (delta.type === 'signature_delta') block.signature = (block.signature ?? '') + delta.signature
        } else if (type === 'message_delta') {
          if (delta?.stop_reason) message.stop_reason = delta.stop_reason
          // These counts are running totals, not increments.
          for (const [key, value] of Object.entries(event.usage ?? {})) if (value != null) message.usage[key] = value
        } else if (type === 'message_stop') done = true
      },
      finish() {
        check(done && message.stop_reason)
        // A call without arguments streams no JSON at all.
        for (const block of blocks) if (block.json === '') block.json = '{}'
        return { ...message, content: blocks }
      }
    })
  }
}
