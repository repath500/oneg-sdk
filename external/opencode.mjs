import { posix } from 'node:path'
import { createPeer, fail } from './rpc.mjs'

// Agent Client Protocol v1 over stdio, as served by `opencode acp`.
export function createOpenCodeClient({ transport, cwd, model, modelProvider, writable, readOnly = [], allowCreateDelete = false, limits, rpcTimeoutMs }) {
  const allowed = new Set(writable.map(path => posix.join(cwd, path)))
  const fixed = new Set(readOnly.map(path => posix.join(cwd, path)))
  const kinds = allowCreateDelete ? ['edit', 'delete', 'move'] : ['edit']
  const editable = path => allowed.has(path) || (allowCreateDelete && path.startsWith(`${cwd}/`) && !fixed.has(path))
  let sessionId
  let cancelled = false

  function permission({ sessionId: id, toolCall, options }) {
    if (cancelled) return { outcome: { outcome: 'cancelled' } }
    const paths = Array.isArray(toolCall?.locations) ? toolCall.locations.map(entry => entry?.path) : []
    const permitted = id === sessionId && kinds.includes(toolCall?.kind) && paths.length > 0 &&
      paths.every(path => typeof path === 'string' && editable(posix.resolve(cwd, path)))
    // Never pick a persistent grant.
    const kind = permitted ? 'allow_once' : 'reject_once'
    const option = Array.isArray(options) && options.find(entry => entry?.kind === kind)
    return option
      ? { outcome: { outcome: 'selected', optionId: option.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  const peer = createPeer({
    transport, ...limits, header: { jsonrpc: '2.0' },
    // fs/* and terminal/* stay unsupported. 1.19.6 calls fs/write_text_file after
    // an approval even though we advertise no filesystem. It tolerates the error.
    onRequest: (method, params) => method === 'session/request_permission' ? permission(params) : undefined,
    onNotification() {}
  })

  const selection = (options, id) => Array.isArray(options)
    ? options.find(option => option?.id === id)?.currentValue : undefined

  return {
    closed: peer.closed,
    async run(prompt) {
      const hello = await peer.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'cloud-agent', version: '0.1.0' }
      }, rpcTimeoutMs)
      if (hello?.protocolVersion !== 1) fail('unsupported', 'Agent does not speak ACP v1')
      const session = await peer.request('session/new', { cwd, mcpServers: [] }, rpcTimeoutMs)
      if (typeof session?.sessionId !== 'string') fail('protocol_error', 'Missing ACP session id')
      sessionId = session.sessionId
      const wanted = `${modelProvider}/${model}`
      let options = session.configOptions
      if (selection(options, 'model') !== wanted) {
        const changed = await peer.request('session/set_config_option', {
          sessionId, configId: 'model', value: wanted
        }, rpcTimeoutMs)
        options = changed?.configOptions
      }
      if (selection(options, 'model') !== wanted) fail('policy_mismatch', 'Agent did not select the pinned model')
      const result = await peer.request('session/prompt', {
        sessionId, prompt: [{ type: 'text', text: prompt }]
      })
      // The usage in this result covers only the last model call. Do not use it.
      if (result?.stopReason !== 'end_turn') fail('agent_stopped', 'Agent stopped before completing the task')
    },
    async cancel() {
      cancelled = true
      if (sessionId) await peer.notify('session/cancel', { sessionId })
    }
  }
}
