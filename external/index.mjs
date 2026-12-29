import { resolveCli } from './adapters.mjs'
import { createCliClient } from './cli.mjs'
export { aider, amp, claudeCode, critiqueCode, goose, hermes, openclaw, pi, createCustomHarness } from './adapters.mjs'
import { posix } from 'node:path'
import { createCodexClient } from './codex.mjs'
import { createOpenCodeClient } from './opencode.mjs'
import { ExternalHarnessError, fail, safePath } from './rpc.mjs'

export { createSandboxConnector } from './connect.mjs'
export { guestConfig, TESTED_VERSIONS } from './guest.mjs'
export { ExternalHarnessError }

const clients = { opencode: createOpenCodeClient, codex: createCodexClient }
const text = value => typeof value === 'string' && value.trim() !== ''
const count = value => Number.isSafeInteger(value) && value >= 0

function normalize({ runId, task, model, provider, upstream, files, writable, maxCalls }) {
  // The host worker sends the upstream next to a provider ID.
  const route = typeof provider === 'string' ? { id: provider, upstream } : { id: provider?.id, upstream: provider?.upstream }
  const paths = files && typeof files === 'object' ? Object.keys(files) : []
  if (![runId, task, model, route.id].every(text) || (route.upstream !== undefined && !text(route.upstream)) ||
      !paths.length || !paths.every(path => safePath(path) && typeof files[path] === 'string') ||
      !Array.isArray(writable) || !writable.length || !writable.every(path => Object.hasOwn(files, path)) ||
      !Number.isSafeInteger(maxCalls) || maxCalls < 1) {
    fail('invalid_input', 'Invalid external harness input')
  }
  return { runId, task, model, provider: route, files: { ...files }, writable: [...writable], maxCalls }
}

function checkSession(session, id, input, { shell, allowCreateDelete }) {
  const { policy, transport, workspace } = session ?? {}
  const ready = Object.hasOwn(clients, id) ? typeof transport?.write === 'function'
    : typeof transport?.launch === 'function' && text(transport.relay?.token) && text(transport.relay?.baseUrl)
  if (!ready || typeof transport.stop !== 'function' ||
      typeof transport.output?.[Symbol.asyncIterator] !== 'function' ||
      typeof workspace?.write !== 'function' || typeof workspace.snapshot !== 'function' ||
      typeof session.receipt !== 'function' || typeof session.close !== 'function' ||
      !text(session.id) || !posix.isAbsolute(workspace.cwd ?? '')) {
    fail('policy_unavailable', 'Session factory returned an incomplete session')
  }
  const expected = {
    runId: input.runId, sessionId: session.id, harness: id, model: input.model,
    provider: input.provider.id, upstream: input.provider.upstream, maxCalls: input.maxCalls,
    enforcement: 'broker', isolation: 'sandbox', network: 'broker-only', credentials: 'run-scoped', shell,
    ...((allowCreateDelete || policy?.allowCreateDelete !== undefined) && { allowCreateDelete })
  }
  for (const [field, value] of Object.entries(expected)) {
    if (policy?.[field] !== value) fail('policy_unavailable', `Session policy does not guarantee ${field}`)
  }
}

function checkReceipt(receipt, session, input) {
  const valid = receipt?.final === true && receipt.runId === input.runId && receipt.sessionId === session.id &&
    receipt.requestedModel === input.model && receipt.provider === input.provider.id &&
    receipt.upstream === input.provider.upstream && receipt.maxCalls === input.maxCalls &&
    Array.isArray(receipt.reportedModels) && receipt.reportedModels.every(text) &&
    [receipt.modelCalls, receipt.deniedCalls, receipt.inputTokens, receipt.outputTokens].every(count) &&
    receipt.modelCalls <= input.maxCalls
  if (!valid) fail('attestation_invalid', 'Broker receipt does not match this run')
  const { modelCalls, inputTokens, outputTokens } = receipt
  return { modelCalls, inputTokens, outputTokens }
}

// A provider may answer with a dated snapshot of the model, or leave off its vendor prefix.
function sameModel(requested, reported) {
  const bare = name => name.slice(name.lastIndexOf('/') + 1)
  const [a, b] = requested.includes('/') && reported.includes('/') ? [requested, reported] : [bare(requested), bare(reported)]
  return a === b || (b.startsWith(a) && /^-(\d{8}|\d{4}-\d{2}(-\d{2})?)$/.test(b.slice(a.length)))
}

function checkFiles(output, input, allowCreateDelete = false) {
  if (allowCreateDelete) {
    if (!output || typeof output !== 'object' ||
        !Object.entries(output).every(([path, value]) => safePath(path) && typeof value === 'string')) {
      fail('workspace_violation', 'Agent left something other than text files in the workspace')
    }
    if (Object.keys(input.files).some(path => !input.writable.includes(path) &&
        (!Object.hasOwn(output, path) || output[path] !== input.files[path]))) {
      fail('workspace_violation', 'Agent changed a read-only file')
    }
    return { ...output }
  }
  const paths = Object.keys(input.files)
  if (!output || typeof output !== 'object' || Object.keys(output).length !== paths.length ||
      !paths.every(path => Object.hasOwn(output, path) && typeof output[path] === 'string')) {
    fail('workspace_violation', 'Agent created, removed or replaced a workspace entry')
  }
  if (paths.some(path => !input.writable.includes(path) && output[path] !== input.files[path])) {
    fail('workspace_violation', 'Agent changed a read-only file')
  }
  return Object.fromEntries(paths.map(path => [path, output[path]]))
}

// With its shell disabled Codex can patch files but has no tool to read them.
const contents = (id, files, shell) => id === 'codex' && shell === 'disabled'
  ? `\n\nCurrent workspace contents as a JSON object of path to text:\n${JSON.stringify(files)}` : ''

function rules({ writable, files }, { shell, allowCreateDelete }) {
  const quote = paths => paths.map(path => JSON.stringify(path)).join(', ')
  const readOnly = Object.keys(files).filter(path => !writable.includes(path))
  const edits = allowCreateDelete
    ? `you may create, edit and delete text files in the workspace.${readOnly.length ? ` Never change these files: ${quote(readOnly)}.` : ''}`
    : `edit only these existing files: ${quote(writable)}. Do not create, rename or delete files.`
  const commands = shell === 'enabled'
    ? `You may run shell commands. There is no network.${allowCreateDelete ? ' Remove any build output before you finish.' : ' Commands must not leave new files behind.'}`
    : 'There is no shell and no network.'
  return `${edits} ${commands}`
}

const instructions = (id, input, access) =>
  `${input.task}\n\nWorkspace rules: ${rules(input, access)} Finish once the edits are saved.` + contents(id, input.files, access.shell)

function within(promise, ms, code, message) {
  let timer
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ExternalHarnessError(code, message)), ms)
  })]).finally(() => clearTimeout(timer))
}

/** See README.md for the session factory contract. */
export function createExternalHarness({
  id: selection, connect, modelProvider = 'relay', wallMs = 120_000, rpcTimeoutMs = 20_000, cancelGraceMs = 1_000,
  cleanupTimeoutMs = 15_000, maxLineBytes = 1 << 20, maxTotalBytes = 16 << 20,
  shell = 'disabled', allowCreateDelete = false, verifyModelMatch = false, waitUntil
}) {
  const cli = resolveCli(selection)
  const id = cli?.id ?? selection
  if ((!cli && !Object.hasOwn(clients, id)) || typeof connect !== 'function' || !text(modelProvider) ||
      (waitUntil !== undefined && typeof waitUntil !== 'function') ||
      !['enabled', 'disabled'].includes(shell) || ![allowCreateDelete, verifyModelMatch].every(flag => typeof flag === 'boolean') ||
      ![wallMs, rpcTimeoutMs, cancelGraceMs, cleanupTimeoutMs, maxLineBytes, maxTotalBytes]
        .every(value => Number.isSafeInteger(value) && value > 0)) {
    fail('invalid_input', 'Invalid external harness options')
  }
  const access = { shell, allowCreateDelete }
  const cleanupStep = (action, code, message) =>
    within(Promise.resolve().then(action), cleanupTimeoutMs, code, message)

  async function run(raw) {
    const input = normalize(raw ?? {})
    if (raw.signal?.aborted) throw new ExternalHarnessError('cancelled', 'Run cancelled')
    const controller = new AbortController()
    const { signal } = controller
    const aborted = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    aborted.catch(() => {})
    const onAbort = () => controller.abort(new ExternalHarnessError('cancelled', 'Run cancelled'))
    raw.signal?.addEventListener('abort', onAbort, { once: true })
    // AbortSignal.timeout is unreferenced, so Node could exit before cleanup.
    const wall = setTimeout(
      () => controller.abort(new ExternalHarnessError('timeout', 'Run deadline exceeded')), wallMs)
    const guard = promise => Promise.race([promise, aborted])

    let session
    let client
    let failure
    let usage
    let files
    let reported
    let cleanup = 'unknown'
    try {
      const connecting = Promise.resolve().then(() => connect({
        id, runId: input.runId, model: input.model, provider: { ...input.provider },
        writable: [...input.writable], maxCalls: input.maxCalls, ...(cli && { maxTotalBytes }), ...access, signal
      }))
      try { session = await guard(connecting) } catch (cause) {
        // A cancelled allocation may still return a guest. Include its eventual
        // teardown in the request lifetime, even if connect ignores the signal.
        const release = connecting.then(late => late?.close?.()).catch(() => {})
        waitUntil?.(release)
        if (cause instanceof ExternalHarnessError) throw cause
        fail('connect_failed', 'Isolated session could not be created', cause)
      }
      // No source text or prompt crosses into the guest before this passes.
      checkSession(session, id, input, access)
      const { transport, workspace } = session
      await guard(workspace.write({ ...input.files }))
      checkFiles(await guard(workspace.snapshot()), { ...input, writable: [] })
      const context = {
        transport, cwd: workspace.cwd, model: input.model, modelProvider, writable: [...input.writable],
        readOnly: Object.keys(input.files).filter(path => !input.writable.includes(path)), allowCreateDelete,
        limits: { maxLineBytes, maxTotalBytes }, rpcTimeoutMs, shell, maxCalls: input.maxCalls,
        task: input.task, rules: rules(input, access)
      }
      client = cli ? createCliClient(cli, context) : clients[id](context)
      await guard(client.run(instructions(id, input, access)))
    } catch (error) {
      failure = error
      if (client && signal.aborted) {
        // Best effort. Stopping the guest below is what ends the work.
        await within(Promise.resolve().then(() => client.cancel()), cancelGraceMs, 'timeout', 'Cancel timed out')
          .catch(() => {})
      }
    } finally {
      clearTimeout(wall)
      raw.signal?.removeEventListener('abort', onAbort)
    }

    if (session) {
      // Stop first, so nothing can edit files or spend calls behind the readings.
      try {
        await cleanupStep(() => session.transport.stop(), 'stop_unconfirmed', 'Agent stop is unconfirmed')
        if (client) {
          const receipt = await cleanupStep(() => session.receipt(), 'attestation_unavailable', 'Broker receipt is unavailable')
          usage = checkReceipt(receipt, session, input)
          // Exhaustion explains whatever error the agent surfaced for it.
          if (receipt.deniedCalls && !signal.aborted) fail('budget_exhausted', 'Model call limit reached')
          if (!failure) {
            if (!usage.modelCalls || receipt.reportedModels.length !== 1) {
              fail('attestation_invalid', 'Broker did not observe exactly one model')
            }
            reported = receipt.reportedModels[0]
            if (verifyModelMatch && !sameModel(input.model, reported)) {
              fail('model_mismatch', 'Provider answered with a different model')
            }
            files = checkFiles(await cleanupStep(
              () => session.workspace.snapshot(), 'workspace_unavailable', 'Workspace could not be read'), input, allowCreateDelete)
          }
        }
      } catch (error) {
        if (!failure || error?.code === 'budget_exhausted') failure = error
      }
      try {
        const closing = Promise.resolve().then(() => session.close())
        waitUntil?.(closing.catch(() => {}))
        const closed = await within(closing, cleanupTimeoutMs, 'cleanup_unconfirmed', 'Guest cleanup timed out')
        if (closed?.cleanup !== 'confirmed') fail('cleanup_unconfirmed', 'Guest cleanup is unconfirmed')
        cleanup = 'confirmed'
      } catch (error) {
        cleanup = 'unconfirmed'
        failure ??= new ExternalHarnessError('cleanup_unconfirmed', 'Guest cleanup is unconfirmed', { cause: error })
      }
    }
    if (!failure && signal.aborted) failure = signal.reason
    if (failure) {
      const error = failure instanceof ExternalHarnessError
        ? failure : new ExternalHarnessError('session_error', 'Isolated session failed', { cause: failure })
      throw Object.assign(error, { usage, cleanup })
    }
    return { files, usage, model: reported }
  }

  return Object.freeze({ id, run })
}
