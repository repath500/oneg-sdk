const MAX_EVENT_CHARS = 8 << 20

// Split a server-sent event body into parsed JSON events. `handler.event` gets
// each one. `handler.finish` runs at the end and returns the merged response.
export function eventStream(handler) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  function feed(input) {
    buffer += input
    const blocks = buffer.split(/\r?\n\r?\n/)
    buffer = blocks.pop()
    // One event is kept until it ends, so bound it apart from the whole stream.
    check(buffer.length <= MAX_EVENT_CHARS)
    for (const block of blocks) {
      const data = block.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n')
      if (data) handler.event(data.trim() === '[DONE]' ? null : JSON.parse(data))
    }
  }
  return {
    write(chunk) { feed(decoder.decode(chunk, { stream: true })) },
    end() {
      feed(decoder.decode() + '\n\n')
      return handler.finish()
    }
  }
}

export function check(condition) {
  if (!condition) throw new Error('Invalid completion stream')
}

// Merge a single Chat Completions choice. Text is provisional until the
// request finishes. Tool arguments are never dispatched from partial frames.
// Tool calls are merged by index, which must be below `maxToolCalls`.
export function completionStream(onDelta, { maxToolCalls = 1 } = {}) {
  let model, usage, finish, done = false
  const tools = []
  let text = ''
  let reasoning = ''
  let reasoningContent = ''
  const reasoningDetails = []
  function pushReasoningDetails(items) {
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const prev = reasoningDetails.at(-1)
      if (item.type === 'reasoning.text' && typeof item.text === 'string' &&
          prev?.type === 'reasoning.text' && prev.index === item.index &&
          prev.format === item.format && prev.id === item.id) {
        prev.text += item.text
      } else if (item.type === 'reasoning.summary' && typeof item.summary === 'string' &&
          prev?.type === 'reasoning.summary' && prev.index === item.index &&
          prev.format === item.format && prev.id === item.id) {
        prev.summary += item.summary
      } else {
        reasoningDetails.push({ ...item })
      }
    }
  }
  function event(chunk) {
    check(!done)
    if (chunk === null) {
      check(finish && usage)
      done = true
      return
    }
    check(!chunk.error && Array.isArray(chunk.choices) && chunk.choices.length <= 1)
    if (chunk.model != null) {
      check(typeof chunk.model === 'string' && (!model || model === chunk.model))
      model = chunk.model
    }
    if (chunk.usage != null) usage = chunk.usage
    if (!chunk.choices.length) return
    const choice = chunk.choices[0]
    const delta = choice.delta
    // Some gateways repeat an empty choice beside the final usage counts.
    if (finish) {
      check(choice.index === 0 && !delta?.content && !delta?.tool_calls?.length && !delta?.refusal &&
        !delta?.function_call && (choice.finish_reason == null || choice.finish_reason === finish))
      return
    }
    check(choice.index === 0 && delta && typeof delta === 'object' &&
      !delta.refusal && !delta.function_call && (!delta.role || delta.role === 'assistant'))
    if (delta.content != null) {
      check(typeof delta.content === 'string')
      text += delta.content
      if (delta.content) onDelta?.(delta.content)
    }
    if (typeof delta.reasoning === 'string') reasoning += delta.reasoning
    if (typeof delta.reasoning_content === 'string') reasoningContent += delta.reasoning_content
    if (Array.isArray(delta.reasoning_details)) pushReasoningDetails(delta.reasoning_details)
    if (delta.tool_calls != null) {
      check(Array.isArray(delta.tool_calls) && delta.tool_calls.length <= maxToolCalls)
      for (const piece of delta.tool_calls) {
        const { index } = piece
        check(Number.isInteger(index) && index >= 0 && index < maxToolCalls && (!piece.type || piece.type === 'function'))
        const tool = tools[index] ??= { type: 'function', function: { name: '', arguments: '' } }
        if (piece.id) {
          check(typeof piece.id === 'string' && (!tool.id || tool.id === piece.id))
          tool.id = piece.id
        }
        for (const key of ['name', 'arguments']) {
          const value = piece.function?.[key]
          if (value != null) {
            check(typeof value === 'string')
            tool.function[key] += value
          }
        }
      }
    }
    if (choice.finish_reason != null) finish = choice.finish_reason
  }
  return eventStream({
    event,
    finish() {
      // Object.keys skips holes, so a missing index is caught.
      check(done && Object.keys(tools).length === tools.length)
      const message = { role: 'assistant', content: text }
      if (reasoning) message.reasoning = reasoning
      if (reasoningContent) message.reasoning_content = reasoningContent
      if (reasoningDetails.length) message.reasoning_details = reasoningDetails
      if (tools.length) message.tool_calls = tools
      return { model, usage, choices: [{ finish_reason: finish, message }] }
    }
  })
}
