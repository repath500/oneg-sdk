import { isDeepStrictEqual } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { validateToolArguments } from '../providers/schema.mjs'
import { truncateUtf8Tail } from '../sandboxes/common.mjs'
import { reserve, record } from './meter.mjs'
import { broker, nextStep, readBatch } from './native.mjs'
import { emit, id } from './transport.mjs'
import { digest, snapshot, exportChanges } from './workspace.mjs'

const SNAP_CACHE_MAX = 64
const snapCache = new Map()

function getCachedSnapshot(run, route, writable) {
  if (run.generation === 0 && route.baseSnapshot) return route.baseSnapshot
  const cached = snapCache.get(run.id)
  if (cached && cached.generation === run.generation && cached.digest === run.digest && cached.files === run.files) {
    return cached.entries
  }
  const entries = snapshot(run.files, writable, { allowEmptyWritable: mayLackWritable(route) })
  if (snapCache.size >= SNAP_CACHE_MAX) snapCache.delete(snapCache.keys().next().value)
  snapCache.set(run.id, { generation: run.generation, digest: run.digest, files: run.files, entries })
  return entries
}

function updateCachedSnapshotEdit(run, prevEntries, path, text, fileDigest, writable) {
  const nextEntries = []
  let replaced = false
  for (const entry of prevEntries) {
    if (entry.path === path) {
      nextEntries.push({ path, text, digest: fileDigest, writable: entry.writable })
      replaced = true
    } else {
      nextEntries.push(entry)
    }
  }
  if (!replaced) {
    nextEntries.push({ path, text, digest: fileDigest, writable: writable.includes(path) || true })
    nextEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }
  if (snapCache.size >= SNAP_CACHE_MAX) snapCache.delete(snapCache.keys().next().value)
  snapCache.set(run.id, { generation: run.generation, digest: run.digest, files: run.files, entries: nextEntries })
}

export function finish(run, outcome, reason, verification = { status: 'skipped' }) {
  snapCache.delete(run.id)
  run.phase = 'finished'
  run.result = {
    runId: run.id, outcome, reason, verification, generation: run.generation,
    patch: exportChanges(run.base, run.files), usage: run.usage,
    route: run.row, cleanup: run.cleanup, unresolved: run.pending ?? null,
    ...(run.continuedFrom && { continuedFrom: run.continuedFrom })
  }
  emit(run, 'run.finished', { outcome })
}

function toolResult(run, action, args) {
  const { callId, name } = action
  run.facts.push({ kind: 'result', callId, name, args })
  emit(run, 'tool.finished', { callId, name })
}

function request(run, kind) {
  run.pending = { id: id('op'), kind }
  if (kind === 'model') run.usage.modelCalls++
  if (kind === 'verification') run.phase = 'verifying'
  emit(run, 'operation.started', { ...run.pending })
  return run.pending
}

// A writable path can be missing before it is created and after it is deleted.
const mayLackWritable = route => !!route.allowCreate || !!route.caps?.deleteFile

function canEditPath(path, writable, route) {
  if (writable.includes(path)) return true
  return !!route.allowCreate && !Object.hasOwn(route.source, path)
}

function isSafeNewPath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 256 &&
    path.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))
}

// Execute pure decisions in the same transaction as the journal. Return an
// intent for each external operation. Never hold a SQLite lock across an await.
export function prepare(run, route) {
  if (Date.now() >= run.deadline) return finish(run, 'expired', 'wall_limit')
  if (run.phase === 'accepted') {
    run.phase = 'running'
    emit(run, 'attempt.started', { row: route.row })
  }
  if (route.external && run.externalDone) {
    if (route.verifyMode === 'none') return finish(run, 'succeeded', 'completed', { status: 'skipped' })
    return request(run, 'verification')
  }

  // If a multi-tool turn queued additional calls, push the next one as
  // `next_call` so Blood dispatches it without charging another model call.
  if (Array.isArray(run.queuedCalls) && run.queuedCalls.length > 0) {
    const last = run.facts.at(-1)
    if (!last || last.kind === 'result') {
      const next = run.queuedCalls.shift()
      run.facts.push({ ...next, kind: 'next_call' })
    }
  }

  const action = route.external ? { kind: 'model' } : nextStep(route.spec.limits.modelCalls, run.facts, route.externalToolNames)
  if (action.kind === 'model') {
    if (run.usage.modelCalls >= route.spec.limits.modelCalls || !reserve(run, route)) {
      if (run.generation > 0 && !run.verifiedOnExhausted && route.verifyMode !== 'none') {
        run.verifiedOnExhausted = true
        return request(run, 'verification')
      }
      return finish(run, 'budget_exhausted', 'insufficient_budget')
    }
    return request(run, route.external ? 'external' : 'model')
  }
  if (action.kind === 'finish') {
    if (route.verifyMode === 'none') return finish(run, 'succeeded', 'completed', { status: 'skipped' })
    return request(run, 'verification')
  }
  if (action.kind === 'stop') {
    if (action.code === 'budget_exhausted' && run.generation > 0 && !run.verifiedOnExhausted && route.verifyMode !== 'none') {
      run.verifiedOnExhausted = true
      return request(run, 'verification')
    }
    const outcome = action.code === 'budget_exhausted' ? 'budget_exhausted' : 'failed'
    return finish(run, outcome, action.code)
  }
  const proposal = run.facts.at(-1)
  if (action.kind !== 'tool' || (proposal?.kind !== 'call' && proposal?.kind !== 'next_call') ||
      proposal.callId !== action.callId || proposal.args !== action.args || proposal.name !== action.name) {
    throw new Error('Unmatched tool intent')
  }
  const { name, callId } = action
  emit(run, 'tool.started', { name, callId })
  const writable = route.spec.policy.allowedPaths
  if (route.toolRegistry?.has(name)) {
    const pending = request(run, 'external_tool')
    // Batch consecutive queued external/MCP tool calls so they run concurrently in one round-trip.
    if (Array.isArray(run.queuedCalls) && run.queuedCalls.length > 0) {
      const extra = []
      while (run.queuedCalls.length > 0 && route.toolRegistry.has(run.queuedCalls[0].name)) {
        extra.push(run.queuedCalls.shift())
      }
      if (extra.length > 0) pending.batch = extra
    }
    return pending
  }
  if (name === 'read_many') {
    if (!route.spec.harness.parallelReads || !validateToolArguments(name, JSON.parse(action.args))) {
      return finish(run, 'failed', 'invalid_read_batch')
    }
    return request(run, 'reads')
  }
  const snap = getCachedSnapshot(run, route, writable)
  const result = broker(snap, action)
  switch (result.kind) {
    case 'recipe':
      if (route.spec.verification.finalOnly) return toolResult(run, action, '{"status":"deferred_until_finish"}')
      return request(run, 'recipe')
    case 'exec':
      if (!route.exec) {
        emit(run, 'tool.rejected', { code: 'exec_disabled', callId })
        return toolResult(run, action, JSON.stringify({ error: 'exec_disabled' }))
      }
      if (!route.exec.allow.includes(result.cmd)) {
        emit(run, 'tool.rejected', { code: 'command_not_allowed', callId })
        return toolResult(run, action, JSON.stringify({ error: 'command_not_allowed', allowed: route.exec.allow }))
      }
      return request(run, 'exec')
    case 'result': return toolResult(run, action, result.output)
    case 'reject':
      emit(run, 'tool.rejected', { code: result.code, callId })
      return toolResult(run, action, JSON.stringify({ error: result.code, message: result.message }))
    case 'edit': {
      const { path, text } = result
      const parsedArgs = JSON.parse(action.args)
      const isNew = !Object.hasOwn(run.files, path)
      if (isNew) {
        if (!route.allowCreate || !isSafeNewPath(path)) {
          emit(run, 'tool.rejected', { code: 'create_not_allowed', callId })
          return toolResult(run, action, JSON.stringify({ error: 'create_not_allowed', message: 'creating new files is not enabled on this route' }))
        }
      } else if (!canEditPath(path, writable, route)) {
        emit(run, 'tool.rejected', { code: 'not_writable', callId })
        return toolResult(run, action, JSON.stringify({ error: 'not_writable', message: 'file is read only' }))
      } else if (parsedArgs.expected && digest(run.files[path]) !== parsedArgs.expected) {
        throw new Error('Invalid edit receipt')
      }
      const updated = { ...run.files, [path]: text }
      const nextDigest = digest(text)
      if (isNew) {
        try { snapshot(updated, writable, { allowEmptyWritable: mayLackWritable(route) }) } catch {
          return toolResult(run, action, JSON.stringify({ error: 'workspace_limit' }))
        }
      } else if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) {
        return toolResult(run, action, JSON.stringify({ error: 'workspace_limit' }))
      }
      run.files = updated
      const receipt = { path, digest: nextDigest, generation: ++run.generation }
      updateCachedSnapshotEdit(run, snap, path, text, nextDigest, writable)
      emit(run, 'journal.committed', { ...receipt, callId })
      return toolResult(run, action, JSON.stringify(receipt))
    }
    case 'delete': {
      const { path } = result
      if (!route.caps?.deleteFile || !canEditPath(path, writable, route) || !Object.hasOwn(run.files, path)) {
        emit(run, 'tool.rejected', { code: 'delete_not_allowed', callId })
        return toolResult(run, action, JSON.stringify({ error: 'delete_not_allowed', message: 'deleting this file is not permitted' }))
      }
      const updated = { ...run.files }
      delete updated[path]
      run.files = updated
      const receipt = { path, deleted: true, generation: ++run.generation }
      snapCache.set(run.id, {
        generation: run.generation,
        digest: run.digest,
        files: run.files,
        entries: snap.filter(e => e.path !== path)
      })
      emit(run, 'journal.committed', { ...receipt, callId })
      return toolResult(run, action, JSON.stringify(receipt))
    }
    default: throw new Error('Invalid broker response')
  }
}

// Run verification either in a fresh VM (default) or inside the already-warm
// dev VM when verifyMode === 'reuse' to avoid a second cold boot.
async function verify(run, route, signal, recordLease, devSandbox) {
  let guest
  let cleanup = 'unknown'
  let verification
  let allocated
  const reuseWarm = route.verifyMode === 'reuse' && devSandbox?.hasWarm?.()
  function onAllocated(sandboxId) {
    if (!sandboxId || typeof sandboxId !== 'string' || (allocated && allocated !== sandboxId)) {
      throw new Error('Invalid sandbox ID')
    }
    if (!allocated) recordLease(sandboxId)
    allocated = sandboxId
  }
  try {
    const remaining = () => Math.max(1, run.deadline - Date.now())
    if (reuseWarm) {
      const dev = await devSandbox.acquire(async () => {
        const created = await route.create({ runId: run.id, timeoutMs: remaining(), signal, onAllocated })
        onAllocated(created.id)
        return created
      })
      guest = dev.guest
      signal.throwIfAborted()
      const removed = [...dev.paths].filter(path => !Object.hasOwn(run.files, path))
      await Promise.all(removed.map(path => guest.deleteFile?.(path)))
      await guest.writeFiles({ ...run.files })
      dev.paths = new Set(Object.keys(run.files))
    } else {
      guest = await route.create({ runId: run.id, timeoutMs: remaining(), signal, onAllocated })
      onAllocated(guest.id)
      signal.throwIfAborted()
      await guest.writeFiles({ ...run.files })
    }
    if (route.verifyReadback !== false) {
      await Promise.all(Object.entries(run.files).map(async ([path, text]) => {
        signal.throwIfAborted()
        if (await guest.readFile(path) !== text) throw new Error('Guest source mismatch')
      }))
    }
    signal.throwIfAborted()
    const { exitCode } = await guest.run({ ...structuredClone(route.command), timeoutMs: remaining(), signal })
    if (!Number.isInteger(exitCode)) throw new Error('Missing exit code')
    verification = {
      status: exitCode === 0 ? 'passed' : 'failed', suite: 'verify',
      exitCode, tree: digest(JSON.stringify(run.files))
    }
  } catch (error) {
    if (!guest && allocated && error?.details?.cleanupFailed === false) cleanup = 'confirmed'
  } finally {
    if (reuseWarm) {
      cleanup = await devSandbox.close()
    } else if (guest) {
      try { await guest.close(); cleanup = 'confirmed' } catch { cleanup = 'unconfirmed' }
    }
  }
  return { cleanup, verification }
}

// Repeat a request only after HTTP 429, which says it was not accepted. Any
// other failure may have run, so it is never sent again.
async function completeWithRetry(send, retries, deadline, signal) {
  for (let refused = 0; ; refused++) {
    try { return { ...await send(), refused } } catch (error) {
      if (error?.name !== 'ProviderError' || error.status !== 429 || refused >= retries) throw error
      const backoff = Math.min(15000, 500 * 2 ** refused) * (1 + Math.random() / 4)
      const wait = Math.max(backoff, error.retryAfterMs ?? 0)
      if (Date.now() + wait >= deadline) throw error
      // Nothing is in flight here, so a cancelled wait is still a clean refusal.
      await sleep(wait, undefined, { signal }).catch(() => { throw error })
    }
  }
}

// Run an allowlisted agent test command in a warm, isolated dev sandbox.
// Files are always synced from the host journal; guest mutations never come back.
async function execInSandbox(run, route, signal, recordLease, devSandbox) {
  const { cmd, args } = JSON.parse(run.facts.at(-1).args)
  const remaining = () => Math.max(1, run.deadline - Date.now())
  let allocated
  function onAllocated(sandboxId) {
    if (!sandboxId || typeof sandboxId !== 'string' || (allocated && allocated !== sandboxId)) {
      throw new Error('Invalid sandbox ID')
    }
    if (!allocated) recordLease(sandboxId)
    allocated = sandboxId
  }
  try {
    const dev = await devSandbox.acquire(async () => {
      const guest = await route.create({
        runId: run.id + '-dev', timeoutMs: Math.max(1000, remaining()), signal, onAllocated
      })
      onAllocated(guest.id)
      return guest
    })
    signal.throwIfAborted()
    // The guest outlives a command, so files deleted since then must go too.
    const removed = [...dev.paths].filter(path => !Object.hasOwn(run.files, path))
    await Promise.all(removed.map(path => dev.guest.deleteFile?.(path)))
    await dev.guest.writeFiles({ ...run.files })
    dev.paths = new Set(Object.keys(run.files))
    signal.throwIfAborted()
    const timeoutMs = Math.min(route.exec.timeoutMs, Math.max(100, remaining()))
    const emitOutput = route.onExecOutput
      ? (stream => chunk => { try { route.onExecOutput({ runId: run.id, stream, chunk }) } catch {} })
      : null
    const out = await dev.guest.run({
      cmd, args, timeoutMs, signal,
      ...(emitOutput ? { onStdout: emitOutput('stdout'), onStderr: emitOutput('stderr') } : {})
    })
    if (!Number.isInteger(out?.exitCode)) throw new Error('Missing exit code')
    const limit = route.exec.maxOutputBytes
    return {
      exec: {
        exitCode: out.exitCode,
        stdout: truncateUtf8Tail(String(out.stdout ?? ''), limit),
        stderr: truncateUtf8Tail(String(out.stderr ?? ''), limit)
      }
    }
  } catch (error) {
    const cleanup = await devSandbox.close()
    if (signal.aborted) return { execError: 'aborted', cleanup }
    return {
      exec: { error: 'exec_failed', message: error?.code ? String(error.code) : 'sandbox_error' },
      cleanup
    }
  }
}

// About 24k tokens of tool history, or half of what the price card allows for
// one request if that is less, at roughly four bytes a token.
const COMPACT_ABOVE_BYTES = 96 * 1024
const compactAbove = route =>
  route.compactAboveBytes ?? Math.min(COMPACT_ABOVE_BYTES, route.pricing ? route.pricing.maxInputTokens * 2 : Infinity)

function providerFacts(facts) {
  let hasNext = false
  for (let i = 0; i < facts.length; i++) {
    if (facts[i].kind === 'next_call') { hasNext = true; break }
  }
  return hasNext ? facts.map(f => f.kind === 'next_call' ? { ...f, kind: 'call' } : f) : facts
}

export async function dispatch(run, route, signal, recordLease, onDelta, devSandbox) {
  signal.throwIfAborted()
  const { spec } = route
  if (run.pending.kind === 'reads') {
    const { paths } = JSON.parse(run.facts.at(-1).args)
    const files = snapshot(run.files, spec.policy.allowedPaths, { allowEmptyWritable: mayLackWritable(route) })
    return { reads: await readBatch(files, paths, signal) }
  }
  if (run.pending.kind === 'external_tool') {
    const firstCall = run.facts.at(-1)
    const batch = run.pending.batch ?? []
    const remaining = Math.max(1000, run.deadline - Date.now())
    const execOne = async call => {
      let parsedArgs = {}
      try { parsedArgs = JSON.parse(call.args) } catch {}
      const output = await route.toolRegistry.execute(call.name, parsedArgs, {
        signal,
        timeoutMs: Math.min(30_000, remaining)
      })
      return typeof output === 'string' ? output : JSON.stringify(output)
    }
    if (batch.length === 0) {
      return { externalTool: await execOne(firstCall) }
    }
    const [firstOut, ...batchOutputs] = await Promise.all([execOne(firstCall), ...batch.map(execOne)])
    return {
      externalTool: firstOut,
      externalBatch: batch.map((call, i) => ({ call, output: batchOutputs[i] }))
    }
  }
  if (run.pending.kind === 'exec') {
    return execInSandbox(run, route, signal, recordLease, devSandbox)
  }
  if (run.pending.kind === 'external') {
    const maxCalls = spec.limits.modelCalls - run.usage.modelCalls
    const receipt = await route.external({
      runId: run.id, task: spec.task.text, model: spec.model.id, provider: spec.provider.id,
      sandbox: spec.sandbox.id, files: { ...run.files }, writable: [...spec.policy.allowedPaths],
      upstream: spec.provider.upstream, signal, maxCalls
    }).catch(error => {
      // A stopped guest with a valid broker receipt is a known failure. Anything
      // else stays pending, because calls or a guest may still be outstanding.
      const { code, usage, cleanup } = error ?? {}
      if (cleanup !== 'confirmed' || !usage || !/^[a-z_]{1,40}$/.test(code)) throw error
      return { failure: code, usage }
    })
    const { files, usage, model, failure } = receipt
    if (!Number.isInteger(usage.modelCalls) || usage.modelCalls < (failure ? 0 : 1) || usage.modelCalls > maxCalls ||
        ![usage.inputTokens, usage.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('Invalid external receipt')
    }
    if (failure) return { failure, usage }
    if (typeof model !== 'string' || !files || typeof files !== 'object') {
      throw new Error('Invalid external receipt')
    }
    if (!route.allowCreate && !isDeepStrictEqual(Object.keys(files).sort(), Object.keys(run.files).sort())) {
      throw new Error('Invalid external receipt')
    }
    const entries = snapshot(files, spec.policy.allowedPaths, { allowEmptyWritable: mayLackWritable(route) })
    if (entries.some(file => !file.writable && Object.hasOwn(run.files, file.path) && file.text !== run.files[file.path])) {
      throw new Error('Protected edit')
    }
    return { files: Object.fromEntries(entries.map(file => [file.path, file.text])), usage, reported: model }
  }
  if (run.pending.kind !== 'model') {
    const willReuseDev = run.pending.kind === 'verification' && route.verifyMode === 'reuse' && devSandbox?.hasWarm?.()
    if (willReuseDev) {
      return verify(run, route, signal, recordLease, devSandbox)
    }
    const [result, devCleanup] = await Promise.all([
      verify(run, route, signal, recordLease, devSandbox),
      run.pending.kind === 'verification' && devSandbox ? devSandbox.close() : Promise.resolve('not_started')
    ])
    if (devCleanup === 'unconfirmed') result.cleanup = 'unconfirmed'
    return result
  }
  const { model, task, harness: h } = route.spec
  const remainingCalls = Math.max(1, spec.limits.modelCalls - run.usage.modelCalls + 1)
  const completion = await completeWithRetry(() => route.complete({
    model: model.id, task: task.text, facts: providerFacts(run.facts),
    signal, maxOutputTokens: model.maxOutputTokens, stream: !!model.stream, onDelta,
    parallelReads: !!h.parallelReads, finalOnly: !!spec.verification.finalOnly,
    preserveReasoning: !!model.preserveReasoning,
    writeFile: !!h.writeFile, deleteFile: !!h.deleteFile, glob: !!h.glob,
    lineReads: !!h.lineReads, optionalPatchDigest: !!h.optionalPatchDigest,
    multiTool: !!h.multiTool, recoverableErrors: !!h.recoverableErrors,
    ...(h.recoverableErrors ? { remainingCalls } : {}),
    ...(h.compactHistory ? { compactAbove: compactAbove(route) } : {}),
    ...(run.turnContext ? { turnContext: structuredClone(run.turnContext) } : {}),
    ...(route.exec ? { execAllow: route.exec.allow } : {}),
    ...(route.toolRegistry?.definitions?.length ? { externalTools: route.toolRegistry.definitions } : {})
  }), spec.limits.rateLimitRetries ?? 0, run.deadline, signal).catch(error => {
    // The provider answered and declined, so no inference is outstanding.
    // Timeouts, resets and server errors may still have run and stay pending.
    if (error?.name !== 'ProviderError' || ![400, 401, 402, 403, 404, 413, 422, 429].includes(error.status)) throw error
    return { failure: 'rejected', status: error.status, usage: { inputTokens: 0, outputTokens: 0 } }
  })
  if (completion.failure) return completion
  const { fact, facts, modelError, usage, model: reported, refused, assistantContext } = completion
  if (typeof reported !== 'string' ||
      ![usage?.inputTokens, usage?.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Invalid provider response')
  }
  if (modelError) {
    if (typeof modelError.code !== 'string' || typeof modelError.message !== 'string') {
      throw new Error('Invalid provider modelError')
    }
    return { modelError, usage, reported, refused }
  }
  if (!['call', 'done'].includes(fact?.kind)) {
    throw new Error('Invalid provider response')
  }
  return {
    fact,
    ...(Array.isArray(facts) && facts.length > 1 ? { facts } : {}),
    usage, reported, refused,
    ...(assistantContext ? { assistantContext } : {})
  }
}

export function settle(run, response, route) {
  const { kind, id } = run.pending
  let withinBudget = true
  const inference = kind === 'model' || kind === 'external'
  const sandbox = kind === 'verification' || kind === 'recipe'
  if (inference && response) {
    if (kind === 'external') run.usage.modelCalls += response.usage.modelCalls
    withinBudget = record(run, response.usage, route)
    if (!response.failure) emit(run, 'model.completed', {
      call: run.usage.modelCalls, model: response.reported, ...(response.refused && { rateLimited: response.refused })
    })
  }
  if (kind === 'external') run.cleanup = response ? 'confirmed' : 'unknown'
  if (sandbox) {
    run.cleanup = response?.cleanup ?? 'unknown'
    emit(run, 'sandbox.cleanup', { status: run.cleanup })
  }
  if (response && (!sandbox || run.cleanup === 'confirmed')) {
    delete run.pending
    emit(run, 'operation.finished', { id, kind })
  }
  if (run.phase === 'cancelling') return finish(run, 'cancelled', 'cancelled')
  if (Date.now() >= run.deadline) return finish(run, 'expired', 'wall_limit')
  if (run.pending) {
    const reason = { model: 'inference_uncertain', external: 'harness_uncertain', reads: 'read_failed', external_tool: 'external_tool_failed' }[kind]
    return finish(run, 'interrupted', reason ?? 'cleanup_uncertain')
  }
  if (!withinBudget) return finish(run, 'budget_exhausted', 'reported_usage_exceeded')
  if (response.failure && kind === 'model') {
    emit(run, 'model.rejected', { status: response.status })
    return finish(run, 'failed', 'inference_rejected')
  }
  if (response.failure) {
    const spent = response.failure === 'budget_exhausted'
    return finish(run, spent ? 'budget_exhausted' : 'failed', spent ? 'insufficient_budget' : 'harness_' + response.failure)
  }
  if (kind === 'reads') return toolResult(run, run.facts.at(-1), JSON.stringify(response.reads))
  if (kind === 'external_tool') {
    toolResult(run, run.facts.at(-1), response.externalTool)
    if (Array.isArray(response.externalBatch)) {
      for (const { call, output } of response.externalBatch) {
        run.facts.push({ ...call, kind: 'next_call' })
        emit(run, 'tool.started', { name: call.name, callId: call.callId })
        toolResult(run, call, output)
      }
    }
    return
  }
  if (kind === 'exec') {
    if (response.cleanup && response.cleanup !== 'not_started') {
      run.cleanup = response.cleanup
      emit(run, 'sandbox.cleanup', { status: run.cleanup })
    }
    if (response.execError) return finish(run, 'interrupted', 'exec_' + response.execError)
    return toolResult(run, run.facts.at(-1), JSON.stringify(response.exec))
  }
  if (kind === 'external') {
    if (!isDeepStrictEqual(run.files, response.files)) {
      run.files = response.files
      emit(run, 'journal.committed', { generation: ++run.generation, digest: digest(JSON.stringify(run.files)) })
    }
    run.externalDone = true
    return
  }
  if (kind === 'model') {
    if (response.modelError) {
      emit(run, 'tool.rejected', { code: response.modelError.code, callId: response.modelError.callId ?? '' })
      run.facts.push({
        kind: 'model_error', callId: '', name: '',
        args: JSON.stringify({ code: response.modelError.code, message: response.modelError.message })
      })
      return
    }
    run.facts.push(response.fact)
    if (response.fact.kind === 'call' && response.assistantContext) {
      run.turnContext ??= {}
      run.turnContext[response.fact.callId] = response.assistantContext
    }
    if (Array.isArray(response.facts) && response.facts.length > 1) {
      run.queuedCalls = response.facts.slice(1)
    }
    return
  }
  if (!response.verification) return finish(run, 'failed', 'sandbox_error', { status: 'unavailable' })
  if (kind === 'recipe') return toolResult(run, run.facts.at(-1), JSON.stringify(response.verification))
  emit(run, 'verification.finished', response.verification)
  const passed = response.verification.status === 'passed'
  if (run.verifiedOnExhausted) {
    return finish(run, passed ? 'succeeded' : 'budget_exhausted', passed ? 'verified' : 'budget_exhausted', response.verification)
  }
  if (!passed && (run.repairRounds ?? 0) < (route.maxRepairRounds ?? 0) &&
      run.usage.modelCalls < route.spec.limits.modelCalls && !route.external) {
    run.repairRounds = (run.repairRounds ?? 0) + 1
    run.phase = 'running'
    // Remove the trailing `done` fact and append a bounded verification-failure
    // feedback turn so the agent can repair and retry cleanly.
    if (run.facts.at(-1)?.kind === 'done') run.facts.pop()
    run.facts.push({
      kind: 'model_error', callId: '', name: '',
      args: JSON.stringify({
        code: 'verification_failed',
        message: `Verification failed with exit code ${response.verification.exitCode}. Inspect your changes, test edge cases, and repair the code.`
      })
    })
    return
  }
  finish(run, passed ? 'succeeded' : 'verification_failed', 'verified', response.verification)
}
