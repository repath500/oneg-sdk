// Caller code that runs around model and tool calls. It always runs outside a
// database transaction and never for longer than its timeout.
//
// beforeModel, afterModel and afterTool only watch. Their failures are ignored.
// beforeTool and approveTool decide, so a throw, a timeout or an answer that
// makes no sense denies the call.

const NAMES = ['beforeModel', 'afterModel', 'beforeTool', 'afterTool', 'approveTool']
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 3_600_000
const MAX_REASON_CHARS = 1000

export function validateHooks(hooks) {
  if (hooks === undefined || hooks === null) return null
  if (typeof hooks !== 'object' || Array.isArray(hooks)) throw new TypeError('hooks must be an object')
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...functions } = hooks
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`hooks.timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`)
  }
  for (const [name, hook] of Object.entries(functions)) {
    if (!NAMES.includes(name)) throw new TypeError(`Unknown hook '${name}'. Expected ${NAMES.join(', ')} or timeoutMs`)
    if (hook !== undefined && typeof hook !== 'function') throw new TypeError(`hooks.${name} must be a function`)
  }
  return Object.freeze({ ...functions, timeoutMs })
}

// Settles when the hook does, or rejects at its timeout or when the run is cancelled.
async function call(hook, event, timeoutMs, signal) {
  const controller = new AbortController()
  const stop = () => controller.abort(signal.reason)
  signal?.throwIfAborted()
  signal?.addEventListener('abort', stop, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('Hook timed out')), timeoutMs)
  try {
    return await Promise.race([
      Promise.resolve().then(() => hook({ ...event, signal: controller.signal })),
      new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }))
    ])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

export async function observe(hooks, name, event, signal) {
  if (!hooks?.[name]) return
  try { await call(hooks[name], event, hooks.timeoutMs, signal) } catch {}
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// `silence` is what an answer of undefined means.
function readDecision(answer, silence) {
  if (answer === undefined) answer = silence
  if (answer === true) return {}
  if (answer === false) return { deny: true }
  if (!isObject(answer)) return { deny: true, reason: 'The hook gave no usable decision.' }
  if (answer.deny) return { deny: true, reason: answer.reason }
  if (answer.modifyArgs !== undefined) {
    return isObject(answer.modifyArgs) ? { args: answer.modifyArgs } : { deny: true, reason: 'The hook returned invalid arguments.' }
  }
  if (answer.allow === false) return { deny: true, reason: answer.reason }
  // Only a decision counts as approval, not an object that merely exists.
  return answer.allow === true || silence === true ? {} : { deny: true, reason: 'The call was not approved.' }
}

/** Whether these hooks must see a call before it runs. */
export const gates = (hooks, changesThings) => !!hooks?.beforeTool || (!!hooks?.approveTool && changesThings)

/**
 * Asks beforeTool, then approveTool with whatever arguments the first one left.
 *
 * @returns {Promise<{ deny?: boolean, reason?: string, args?: Record<string, unknown> }>}
 */
export async function decide(hooks, event, changesThings, signal) {
  let { args } = event
  let changed = false
  for (const [name, silence] of [['beforeTool', true], ['approveTool', false]]) {
    if (!hooks[name] || (name === 'approveTool' && !changesThings)) continue
    let decision
    try {
      decision = readDecision(await call(hooks[name], { ...event, args: structuredClone(args) }, hooks.timeoutMs, signal), silence)
    } catch {
      // The error text stays on the host. The model needs only the outcome.
      decision = { deny: true, reason: `The ${name} hook failed or timed out.` }
    }
    if (decision.deny) {
      const reason = typeof decision.reason === 'string' && decision.reason.trim() ? decision.reason : 'The call was denied by policy.'
      return { deny: true, reason: reason.slice(0, MAX_REASON_CHARS).toWellFormed() }
    }
    if (decision.args) {
      args = decision.args
      changed = true
    }
  }
  return changed ? { args } : {}
}
