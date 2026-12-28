// Gemini generateContent, translated to and from the Chat Completions shape that
// schema.mjs builds and validates.
import { isValidCallId } from './schema.mjs'
import { check, eventStream } from './stream.mjs'

const FINISH = {
  STOP: 'stop', MAX_TOKENS: 'length',
  MALFORMED_FUNCTION_CALL: 'malformed_tool_call', UNEXPECTED_TOOL_CALL: 'malformed_tool_call'
}
// Gemini 3 and later reject a turn whose first call has no signature. This is
// the documented placeholder for calls whose signature is not available.
const NO_SIGNATURE = 'skip_thought_signature_validator'
const MODEL = /^(?:models\/|tunedModels\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/

// Gemini takes an OpenAPI subset, which has no words for these two.
function convertSchema(schema) {
  const { additionalProperties, uniqueItems, ...rest } = schema
  if (rest.items) rest.items = convertSchema(rest.items)
  if (rest.properties) {
    rest.properties = Object.fromEntries(Object.entries(rest.properties).map(([key, value]) => [key, convertSchema(value)]))
  }
  return rest
}

function modelParts(message, preserveReasoning, callIds) {
  const calls = new Map(message.tool_calls?.map(({ id, function: { name, arguments: args } }) =>
    [id, { functionCall: { name, args: JSON.parse(args) } }]))
  const items = message.native ?? (message.content ? [{ text: message.content }] : [])
  const parts = []
  for (const item of items) {
    const { callId, id, thoughtSignature } = item
    if (!callId) {
      if (!item.thought || preserveReasoning) parts.push(item)
    } else if (calls.has(callId)) {
      const part = calls.get(callId)
      calls.delete(callId)
      if (id) {
        part.functionCall.id = id
        callIds.set(callId, id)
      }
      if (thoughtSignature) part.thoughtSignature = thoughtSignature
      parts.push(part)
    }
  }
  parts.push(...calls.values())
  const first = parts.find(part => part.functionCall)
  if (first) first.thoughtSignature ??= NO_SIGNATURE
  return parts
}

function toolResponse(text) {
  try {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {}
  return { result: text }
}

function convertMessages(messages, preserveReasoning) {
  const contents = []
  const callIds = new Map()
  const names = new Map()
  for (const message of messages) {
    if (message.role === 'system') continue
    const role = message.role === 'assistant' ? 'model' : 'user'
    let parts
    if (role === 'model') {
      for (const { id, function: { name } } of message.tool_calls ?? []) names.set(id, name)
      parts = modelParts(message, preserveReasoning, callIds)
    } else if (message.role === 'tool') {
      const id = callIds.get(message.tool_call_id)
      parts = [{ functionResponse: {
        ...(id && { id }), name: names.get(message.tool_call_id), response: toolResponse(message.content)
      } }]
    } else parts = [{ text: message.content }]
    if (contents.at(-1)?.role === role) contents.at(-1).parts.push(...parts)
    else contents.push({ role, parts })
  }
  return contents
}

export const google = {
  validModel: model => MODEL.test(model),
  url: (model, stream) => 'https://generativelanguage.googleapis.com/v1beta/' +
    `${model.includes('/') ? model : `models/${model}`}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
  headers: apiKey => ({ 'x-goog-api-key': apiKey }),

  body({ messages, tools, maxOutputTokens, preserveReasoning }) {
    return {
      systemInstruction: { parts: [{ text: messages[0].content }] },
      contents: convertMessages(messages, preserveReasoning),
      tools: [{ functionDeclarations: tools.map(({ function: { name, description, parameters } }) => ({
        name, description,
        // An object schema without properties is rejected, so leave it out.
        ...(Object.keys(parameters.properties).length && { parameters: convertSchema(parameters) })
      })) }],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      ...(maxOutputTokens !== undefined && { generationConfig: { maxOutputTokens } })
    }
  },

  toCompletion(data, seenCallIds) {
    if (data.error != null) return { error: true }
    const { usageMetadata: counts = {}, candidates = [], promptFeedback } = data
    const calls = []
    const native = []
    const used = new Set(seenCallIds)
    let content = ''
    let next = used.size
    for (const part of candidates[0]?.content?.parts ?? []) {
      const { functionCall, thoughtSignature } = part
      if (!functionCall) {
        native.push(part)
        if (typeof part.text === 'string' && !part.thought) content += part.text
        continue
      }
      // Call IDs are optional here, but the harness needs a unique one.
      let callId = functionCall.id
      if (!isValidCallId(callId) || used.has(callId)) {
        do callId = `call_${++next}`; while (used.has(callId))
      }
      used.add(callId)
      native.push({ callId, ...(functionCall.id && { id: functionCall.id }), ...(thoughtSignature && { thoughtSignature }) })
      calls.push({
        id: callId, type: 'function',
        function: { name: functionCall.name, arguments: JSON.stringify(functionCall.args ?? {}) }
      })
    }
    const reason = candidates[0]?.finishReason
    const blocked = !candidates.length && promptFeedback?.blockReason
    const thoughts = counts.thoughtsTokenCount
    return {
      model: data.modelVersion,
      usage: {
        prompt_tokens: counts.promptTokenCount,
        // Thinking is billed as output but counted separately.
        completion_tokens: (counts.candidatesTokenCount ?? 0) + (thoughts ?? 0),
        prompt_tokens_details: { cached_tokens: counts.cachedContentTokenCount },
        completion_tokens_details: { reasoning_tokens: thoughts }
      },
      choices: [{
        finish_reason: blocked ? 'stop' : reason === 'STOP' && calls.length ? 'tool_calls' : FINISH[reason] ?? reason,
        message: {
          role: 'assistant', content,
          ...(calls.length && { tool_calls: calls, native }),
          ...(blocked && { refusal: 'blocked' })
        }
      }]
    }
  },

  stream(onDelta) {
    const merged = {}
    const parts = []
    let finishReason
    return eventStream({
      event(chunk) {
        check(chunk && !chunk.error && (chunk.candidates?.length ?? 0) <= 1)
        if (chunk.modelVersion) merged.modelVersion = chunk.modelVersion
        // Later counts replace earlier ones.
        if (chunk.usageMetadata) merged.usageMetadata = { ...merged.usageMetadata, ...chunk.usageMetadata }
        if (chunk.promptFeedback) merged.promptFeedback = chunk.promptFeedback
        const candidate = chunk.candidates?.[0]
        if (!candidate) return
        for (const part of candidate.content?.parts ?? []) {
          const last = parts.at(-1)
          const plain = typeof part.text === 'string'
          if (plain && !part.thought && part.text) onDelta?.(part.text)
          // A signature belongs to the exact part it arrived on, so never merge one.
          if (plain && typeof last?.text === 'string' && !!last.thought === !!part.thought &&
              !last.thoughtSignature && !part.thoughtSignature) {
            parts[parts.length - 1] = { ...last, ...part, text: last.text + part.text }
          } else parts.push(part)
        }
        if (candidate.finishReason) finishReason = candidate.finishReason
      },
      finish() {
        check(merged.usageMetadata && (finishReason || merged.promptFeedback?.blockReason))
        return finishReason ? { ...merged, candidates: [{ content: { parts }, finishReason }] } : merged
      }
    })
  }
}
