// OpenAI Responses API, translated to and from the Chat Completions shape that
// schema.mjs builds and validates. Nothing is stored by the provider.
import { check, eventStream } from './stream.mjs'

function convertMessages(messages, preserveReasoning) {
  const input = []
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content })
      continue
    }
    if (message.role === 'user') {
      input.push({ role: 'user', content: message.content })
      continue
    }
    const calls = new Map(message.tool_calls?.map(({ id, function: { name, arguments: args } }) =>
      [id, { type: 'function_call', call_id: id, name, arguments: args }]))
    const items = preserveReasoning && message.native
      ? message.native : message.content ? [{ role: 'assistant', content: message.content }] : []
    for (const item of items) {
      if (!item.callId) input.push(item)
      else if (calls.has(item.callId)) {
        input.push(calls.get(item.callId))
        calls.delete(item.callId)
      }
    }
    input.push(...calls.values())
  }
  return input
}

function finishReason({ status, incomplete_details: details }, calls) {
  if (status === 'completed') return calls.length ? 'tool_calls' : 'stop'
  return status === 'incomplete' && details?.reason === 'max_output_tokens' ? 'length' : details?.reason ?? status
}

export const responses = {
  url: () => 'https://api.openai.com/v1/responses',
  headers: apiKey => ({ Authorization: `Bearer ${apiKey}` }),

  body({ model, messages, tools, multiTool, maxOutputTokens, stream, preserveReasoning, cacheKey, promptCacheRetention }) {
    return {
      model, stream, store: false,
      instructions: messages[0].content,
      input: convertMessages(messages, preserveReasoning),
      // Strict mode is this API's default and would force optional arguments.
      tools: tools.map(({ function: { name, description, parameters } }) =>
        ({ type: 'function', name, description, parameters, strict: false })),
      tool_choice: 'auto', parallel_tool_calls: multiTool,
      ...(maxOutputTokens !== undefined && { max_output_tokens: maxOutputTokens }),
      ...(cacheKey && { prompt_cache_key: cacheKey }),
      ...(promptCacheRetention && { prompt_cache_retention: promptCacheRetention })
    }
  },

  toCompletion(data) {
    if (data.error != null || data.status === 'failed') return { error: true }
    const calls = []
    const native = []
    let content = ''
    let refusal
    for (const item of data.output) {
      if (item.type === 'function_call') {
        native.push({ callId: item.call_id })
        calls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } })
        continue
      }
      native.push(item)
      if (item.type !== 'message') continue
      for (const part of item.content) {
        if (part.type === 'output_text') content += part.text
        if (part.type === 'refusal') refusal = 'refusal'
      }
    }
    const { usage = {} } = data
    return {
      model: data.model,
      usage: {
        prompt_tokens: usage.input_tokens,
        completion_tokens: usage.output_tokens,
        prompt_tokens_details: { cached_tokens: usage.input_tokens_details?.cached_tokens },
        completion_tokens_details: { reasoning_tokens: usage.output_tokens_details?.reasoning_tokens }
      },
      choices: [{
        finish_reason: finishReason(data, calls),
        message: {
          role: 'assistant', content,
          ...(calls.length && { tool_calls: calls }),
          ...(native.some(item => item.type === 'reasoning') && { native }),
          ...(refusal && { refusal })
        }
      }]
    }
  },

  stream(onDelta) {
    let final
    return eventStream({
      event(event) {
        // Compatible servers may still end with the Chat Completions marker.
        if (event === null && final) return
        check(event && !final && event.type !== 'error')
        if (event.type === 'response.output_text.delta') {
          check(typeof event.delta === 'string')
          if (event.delta) onDelta?.(event.delta)
        }
        // The last event repeats the whole response, so nothing is merged here.
        if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)) {
          check(event.response)
          final = event.response
        }
      },
      finish() {
        check(final)
        return final
      }
    })
  }
}
