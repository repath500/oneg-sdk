import { createPeer, fail, ExternalHarnessError } from './rpc.mjs'

// Codex app-server v2 threads and turns over stdio (`codex app-server`).
export function createCodexClient({ transport, cwd, model, modelProvider, limits, rpcTimeoutMs }) {
  let threadId
  let turnId
  let settleTurn
  const finished = new Promise((resolve, reject) => { settleTurn = { resolve, reject } })
  finished.catch(() => {})
  // The completion can be read before the turn/start response is handled.
  const completions = new Map()

  const peer = createPeer({
    transport, ...limits,
    // approvalPolicy is "never", so any approval request is unexpected. Decline it.
    onRequest(method) {
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        return { decision: 'decline' }
      }
      if (method === 'execCommandApproval' || method === 'applyPatchApproval') return { decision: 'denied' }
    },
    onNotification(method, params) {
      if (params.threadId !== threadId) return
      if (method === 'model/rerouted') {
        settleTurn.reject(new ExternalHarnessError('policy_mismatch', 'Agent rerouted the pinned model'))
      }
      if (method === 'turn/completed' && typeof params.turn?.id === 'string') {
        completions.set(params.turn.id, params.turn)
        if (params.turn.id === turnId) settleTurn.resolve(params.turn)
      }
    }
  })

  async function requireModel() {
    let cursor = null
    for (let page = 0; page < 10; page++) {
      const { data, nextCursor } = await peer.request('model/list', {
        modelProvider, includeHidden: true, cursor
      }, rpcTimeoutMs) ?? {}
      if (!Array.isArray(data)) fail('protocol_error', 'Invalid model list')
      if (data.some(entry => entry?.model === model)) return
      if (!nextCursor) break
      cursor = nextCursor
    }
    // Codex gives an unlisted model fallback metadata without its patch tool.
    fail('unsupported', 'Model is missing from the Codex catalog')
  }

  return {
    closed: peer.closed,
    async run(prompt) {
      await peer.request('initialize', {
        clientInfo: { name: 'cloud-agent', title: null, version: '0.1.0' }, capabilities: null
      }, rpcTimeoutMs)
      await peer.notify('initialized')
      await requireModel()
      const started = await peer.request('thread/start', {
        model, modelProvider, cwd, approvalPolicy: 'never', sandbox: 'workspace-write', ephemeral: true
      }, rpcTimeoutMs)
      const { sandbox } = started ?? {}
      if (typeof started?.thread?.id !== 'string') fail('protocol_error', 'Missing Codex thread id')
      if (started.model !== model || started.modelProvider !== modelProvider || started.cwd !== cwd ||
          started.approvalPolicy !== 'never' || sandbox?.type !== 'workspaceWrite' ||
          sandbox.networkAccess !== false || !Array.isArray(sandbox.writableRoots) ||
          sandbox.writableRoots.some(root => root !== cwd) ||
          !Array.isArray(started.instructionSources) || started.instructionSources.length) {
        fail('policy_mismatch', 'Codex did not apply the requested thread policy')
      }
      threadId = started.thread.id
      const response = await peer.request('turn/start', {
        threadId, input: [{ type: 'text', text: prompt, text_elements: [] }]
      }, rpcTimeoutMs)
      turnId = response?.turn?.id
      if (typeof turnId !== 'string') fail('protocol_error', 'Missing Codex turn id')
      if (completions.has(turnId)) settleTurn.resolve(completions.get(turnId))
      const turn = await Promise.race([finished, peer.closed])
      if (turn.status !== 'completed') {
        throw new ExternalHarnessError('agent_stopped', 'Codex turn did not complete', { cause: turn.error })
      }
    },
    async cancel() {
      if (threadId && turnId) await peer.request('turn/interrupt', { threadId, turnId })
    }
  }
}
