// Optional OpenTelemetry export, as OTLP over HTTP with JSON and no dependency.
//
// Spans are built from the journal once a run has finished, so they cost nothing
// while it runs and are the same after a restart. An export never fails a run.
import { createHash } from 'node:crypto'

const TIMEOUT_MS = 10_000
const MAX_CONTENT_CHARS = 4096
const INTERNAL = 1
const CLIENT = 3
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Names from the OpenTelemetry registry, where it has one. */
const PROVIDER_NAMES = {
  'openai-direct': 'openai', 'openai-responses': 'openai', anthropic: 'anthropic', google: 'gcp.gemini',
  groq: 'groq', deepseek: 'deepseek', mistral: 'mistral_ai', xai: 'x_ai'
}
const SANDBOX_KINDS = new Set(['exec', 'recipe', 'verification', 'workspace', 'workspace_export', 'workspace_check'])

const hash = (text, length) => createHash('sha256').update(text).digest('hex').slice(0, length)
const nanos = time => String(BigInt(Date.parse(time)) * 1_000_000n)

function attributes(values) {
  return Object.entries(values).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => ({
    key,
    value: typeof value === 'boolean' ? { boolValue: value }
      : Number.isInteger(value) ? { intValue: String(value) }
        : typeof value === 'number' ? { doubleValue: value } : { stringValue: String(value) }
  }))
}

/**
 * The spans of one finished run: run, then model calls, then tools, then sandbox work.
 *
 * @param {{ run: Record<string, any>, events: Record<string, any>[], facts?: Record<string, any>[] }} journal
 * @param {{ captureContent?: boolean }} [options]
 */
export function buildSpans({ run, events, facts = [] }, { captureContent = false } = {}) {
  const traceId = hash(run.id, 32)
  const spanId = key => hash(`${run.id}\0${key}`, 16)
  const { provider, model, sandbox } = run.engine ?? {}
  const providerName = PROVIDER_NAMES[provider] ?? provider
  const { result, usage = {} } = run
  const start = events[0].recordedAt
  const end = events.at(-1).recordedAt
  const content = text => captureContent && typeof text === 'string' ? text.slice(0, MAX_CONTENT_CHARS).toWellFormed() : undefined
  const span = ({ key, parent, name, kind = INTERNAL, start, end, failed, values }) => ({
    traceId, spanId: spanId(key), ...(parent && { parentSpanId: spanId(parent) }), name, kind,
    startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(end),
    attributes: attributes(values), status: { code: failed ? 2 : 1 }
  })
  const spans = [span({
    key: 'run', name: 'invoke_agent oneg', start, end, failed: result?.outcome !== 'succeeded',
    values: {
      'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'oneg',
      'gen_ai.provider.name': providerName, 'gen_ai.request.model': model,
      'gen_ai.usage.input_tokens': usage.inputTokens, 'gen_ai.usage.output_tokens': usage.outputTokens,
      'gen_ai.usage.cache_read.input_tokens': usage.cachedInputTokens,
      'gen_ai.usage.cache_creation.input_tokens': usage.cacheCreationInputTokens,
      'oneg.run.id': run.id, 'oneg.outcome': result?.outcome, 'oneg.reason': result?.reason,
      'oneg.model_calls': usage.modelCalls, 'oneg.generation': run.generation,
      'oneg.cost.micros_usd': usage.inferenceMicrosUSD,
      'gen_ai.input.messages': content(run.scope?.task?.text), 'gen_ai.output.messages': content(result?.summary)
    }
  })]

  const byCall = new Map()
  for (const { kind, callId, args } of facts) {
    if (!byCall.has(callId)) byCall.set(callId, {})
    byCall.get(callId)[kind === 'result' ? 'result' : 'args'] = args
  }
  const open = new Map()
  let lastModel = 'run'
  let lastTool
  for (const { kind, data, recordedAt } of events) {
    if (kind === 'operation.started') open.set(data.id, { kind: data.kind, start: recordedAt, parent: lastTool })
    else if (kind === 'model.completed') {
      const operation = [...open.values()].findLast(({ kind }) => kind === 'model' || kind === 'external')
      if (operation) operation.completed = data
    } else if (kind === 'operation.finished') {
      const operation = open.get(data.id)
      if (!operation) continue
      open.delete(data.id)
      if (operation.kind === 'model' || operation.kind === 'external') {
        const { completed } = operation
        spans.push(span({
          key: data.id, parent: 'run', name: `chat ${model}`, kind: CLIENT, start: operation.start, end: recordedAt, failed: !completed,
          values: {
            'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': providerName, 'gen_ai.request.model': model,
            'gen_ai.response.model': completed?.model, 'gen_ai.usage.input_tokens': completed?.inputTokens,
            'gen_ai.usage.output_tokens': completed?.outputTokens,
            'gen_ai.usage.cache_read.input_tokens': completed?.cachedInputTokens, 'oneg.model_call': completed?.call
          }
        }))
        lastModel = data.id
        lastTool = undefined
      } else if (SANDBOX_KINDS.has(operation.kind)) {
        spans.push(span({
          key: data.id, parent: operation.kind === 'exec' || operation.kind === 'workspace' ? operation.parent ?? 'run' : 'run',
          name: `sandbox ${operation.kind}`, kind: CLIENT, start: operation.start, end: recordedAt,
          values: { 'oneg.sandbox.id': sandbox, 'oneg.operation': operation.kind }
        }))
      }
    } else if (kind === 'tool.started') {
      open.set(`tool:${data.callId}`, { start: recordedAt, name: data.name })
      lastTool = `tool:${data.callId}`
    } else if (kind === 'tool.rejected') {
      const tool = open.get(`tool:${data.callId}`)
      if (tool) tool.error = data.code
    } else if (kind === 'tool.finished') {
      const key = `tool:${data.callId}`
      const tool = open.get(key) ?? { start: recordedAt, name: data.name }
      open.delete(key)
      const texts = byCall.get(data.callId)
      spans.push(span({
        key, parent: lastModel, name: `execute_tool ${tool.name}`, start: tool.start, end: recordedAt, failed: !!tool.error,
        values: {
          'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': tool.name, 'gen_ai.tool.call.id': data.callId,
          'error.type': tool.error, 'gen_ai.tool.call.arguments': content(texts?.args), 'gen_ai.tool.call.result': content(texts?.result)
        }
      }))
    }
  }
  return spans
}

/**
 * @param {{ otlpEndpoint: string, headers?: Record<string, string>, serviceName?: string, captureContent?: boolean, fetch?: typeof fetch }} options
 */
export function createTelemetry(options) {
  if (options === undefined || options === null) return null
  const { otlpEndpoint, headers = {}, serviceName = 'oneg', captureContent = false, fetch: send = globalThis.fetch } = options
  const url = typeof otlpEndpoint === 'string' && URL.canParse(otlpEndpoint) ? new URL(otlpEndpoint) : null
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('telemetry.otlpEndpoint must be an http(s) URL without credentials')
  }
  if (typeof serviceName !== 'string' || !serviceName) throw new TypeError('telemetry.serviceName must be a non-empty string')
  if (typeof captureContent !== 'boolean') throw new TypeError('telemetry.captureContent must be a boolean')
  if (typeof send !== 'function') throw new TypeError('telemetry.fetch must be a function')
  // Throws here, and not at the end of a run, when a header is not valid.
  const configuredHeaders = new Headers(headers)
  const hasHeaders = !configuredHeaders.entries().next().done
  if (hasHeaders && url.protocol !== 'https:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new TypeError('telemetry.otlpEndpoint must use https: when headers are configured (http: is allowed only for loopback hosts)')
  }
  const sent = Object.fromEntries(new Headers({ ...Object.fromEntries(configuredHeaders), 'content-type': 'application/json' }))
  if (!url.pathname.endsWith('/v1/traces')) url.pathname = url.pathname.replace(/\/*$/, '/v1/traces')

  const exporting = new Set()
  async function post(journal) {
    const body = JSON.stringify({
      resourceSpans: [{
        resource: { attributes: attributes({ 'service.name': serviceName }) },
        scopeSpans: [{ scope: { name: 'oneg-sdk' }, spans: buildSpans(journal, { captureContent }) }]
      }]
    })
    const response = await send(url.href, { method: 'POST', headers: sent, body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
    await response.body?.cancel()
  }
  return {
    captureContent,
    /** Starts an export. It never throws and nothing waits for it but flush(). */
    record(journal) {
      const task = Promise.resolve().then(() => post(journal)).catch(() => {}).finally(() => exporting.delete(task))
      exporting.add(task)
    },
    flush: () => Promise.all(exporting)
  }
}
