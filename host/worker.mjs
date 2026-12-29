import { isDeepStrictEqual } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { withTaskFiles } from '../providers/repo-map.mjs'
import { validateSchema } from '../providers/json-schema.mjs'
import { RESULT_TOOL, parseAndValidateArgsObject, validateToolArguments } from '../providers/schema.mjs'
import { truncateUtf8Tail } from '../sandboxes/common.mjs'
import { decide, gates, observe } from './hooks.mjs'
import { createPurse, reserve, record } from './meter.mjs'
import { callTool, deriveEntries, readBatch, replayStep } from './native.mjs'
import { emit, id } from './transport.mjs'
import { digest, snapshot, exportChanges, MAX_WORKSPACE_FILE_BYTES, MAX_WORKSPACE_SNAPSHOT_BYTES } from './workspace.mjs'

const SNAP_CACHE_MAX = 64
const snapCache = new Map()

function getCachedSnapshot(run, route) {
  if (run.generation === 0 && route.baseSnapshot) return route.baseSnapshot
  const cached = snapCache.get(run.id)
  if (cached && cached.generation === run.generation && cached.digest === run.digest && cached.files === run.files) {
    return cached.entries
  }
  // A file the run created stays editable, also after a restart rebuilds the snapshot.
  const editable = Object.keys(run.files).filter(path => canEditPath(path, route))
  const entries = snapshot(run.files, editable, { allowEmptyWritable: true })
  cacheSnapshot(run, entries)
  return entries
}

function cacheSnapshot(run, entries) {
  snapCache.delete(run.id)
  if (snapCache.size >= SNAP_CACHE_MAX) snapCache.delete(snapCache.keys().next().value)
  snapCache.set(run.id, { generation: run.generation, digest: run.digest, files: run.files, entries })
}

// Installs an edit as the next generation. The broker gets only the changed files.
function commitEdit(run, route, entries, { path, text, removed = [] }) {
  const changed = text === undefined ? [] : [{ path, text, digest: digest(text), writable: canEditPath(path, route) }]
  const next = [...entries.filter(entry => entry.path !== path && !removed.includes(entry.path)), ...changed]
    .sort((a, b) => (a.path < b.path ? -1 : 1))
  run.files = Object.fromEntries(next.map(entry => [entry.path, entry.text]))
  run.generation++
  cacheSnapshot(run, deriveEntries(entries, next, changed, removed))
  return changed[0]?.digest
}

// An edit to an existing file can only break the size limits. A new path can also
// clash with another one, so it needs the full check.
function fitsWorkspace(run, entries, { path, text, removed = [] }) {
  if (Buffer.byteLength(text) > MAX_WORKSPACE_FILE_BYTES) return false
  // JSON spends at most six bytes on a character, so a small workspace needs no exact count.
  let atMost = text.length * 6
  for (const entry of entries) atMost += entry.text.length * 6 + 1024
  if (Object.hasOwn(run.files, path) && atMost < MAX_WORKSPACE_SNAPSHOT_BYTES) return true
  const files = { ...run.files, [path]: text }
  for (const gone of removed) delete files[gone]
  try {
    snapshot(files, [], { allowEmptyWritable: true })
    return true
  } catch { return false }
}

export function finish(run, outcome, reason, verification = { status: 'skipped' }) {
  snapCache.delete(run.id)
  run.phase = 'finished'
  const last = run.facts.at(-1)
  const { patch, open, exported, before, extra, ...workspace } = run.workspace ?? {}
  run.result = {
    runId: run.id, outcome, reason, verification, generation: run.generation,
    patch: run.workspace ? patch ?? '' : exportChanges(run.base, run.files), usage: run.usage,
    route: run.row, cleanup: run.cleanup, unresolved: run.pending ?? null,
    ...(last?.kind === 'done' && { summary: last.args }),
    ...(run.data !== undefined && { data: run.data }),
    ...(run.workspace && { workspace }),
    ...(run.continuedFrom && { continuedFrom: run.continuedFrom }),
    ...(run.forkedFrom && { forkedFrom: run.forkedFrom })
  }
  if (run.workspace) { delete run.workspace.patch; delete run.workspace.extra }
  emit(run, 'run.finished', { outcome })
}

// Results of one transaction, kept for the afterTool hook until it has committed.
const finishedTools = new WeakMap()

/** Tells the afterTool hook what the last update to `run` finished. */
export async function reportTools(run, route) {
  const finished = run && finishedTools.get(run)
  if (!finished || !route?.hooks?.afterTool) return
  finishedTools.delete(run)
  for (const event of finished) await observe(route.hooks, 'afterTool', { runId: run.id, ...event })
}

function toolResult(run, action, args) {
  const { callId, name } = action
  run.facts.push({ kind: 'result', callId, name, args })
  emit(run, 'tool.finished', { callId, name })
  if (!finishedTools.has(run)) finishedTools.set(run, [])
  finishedTools.get(run).push({ callId, name, args: action.args, output: args })
}

function request(run, kind) {
  run.pending = { id: id('op'), kind }
  if (kind === 'model') run.usage.modelCalls++
  if (kind === 'verification' || kind === 'workspace_check') run.phase = 'verifying'
  emit(run, 'operation.started', { ...run.pending })
  return run.pending
}

// A writable path can be missing before it is created and after it is deleted.
const mayLackWritable = route => !!route.allowCreate || !!route.caps?.deleteFile

function canEditPath(path, route) {
  if (route.spec.policy.allowedPaths.includes(path)) return true
  return !!route.allowCreate && !Object.hasOwn(route.source, path)
}

function isSafeNewPath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 256 &&
    path.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))
}

// Tools that change nothing outside the run. approveTool is not asked about them.
const HARMLESS = new Set(['read', 'read_many', 'list', 'search', 'glob', 'run_recipe', 'skill', RESULT_TOOL])

/** Tools that the sandbox runs itself when it holds the workspace. */
const WORKSPACE_TOOLS = new Set([
  'read', 'read_many', 'list', 'search', 'glob', 'apply_patch', 'write_file', 'delete_file', 'move_file'
])

// Changes in a sandbox workspace reach the journal only when they are exported,
// so that has to happen before a run ends or is checked.
const needsExport = run => !!run.workspace?.open && !run.workspace.exported

const checked = route => route.verifyMode !== 'none'
// A 'reuse' check of a sandbox workspace runs where the agent worked. Any other check
// gets a sandbox of its own.
const requestCheck = (run, route) => request(run, route.workspace && route.verifyMode === 'reuse' ? 'workspace_check' : 'verification')

function conclude(run, route) {
  if (needsExport(run)) return request(run, 'workspace_export')
  return checked(route) ? requestCheck(run, route) : finish(run, 'succeeded', 'completed', { status: 'skipped' })
}

// The budget is gone. Check what there is, once, because it may already be complete.
function concludeExhausted(run, route, reason) {
  if (needsExport(run)) return request(run, 'workspace_export')
  if (run.generation > 0 && !run.verifiedOnExhausted && checked(route)) {
    run.verifiedOnExhausted = true
    return requestCheck(run, route)
  }
  return finish(run, 'budget_exhausted', reason)
}

// An accepted edit resets Blood's identical-call window. Catch the narrower
// cross-generation loop at a model boundary, after all queued tools settle.
// A failed check appends a correction, naturally starting a new window.
function cycling(run, route) {
  if (!run.directRepair || route.resultSchema || route.toolRegistry || route.workspace ||
      run.facts.at(-1)?.name !== 'exec' || run.facts.length < 16) return false
  let path, exitCode
  const digests = new Set()
  for (let i = run.facts.length - 1; i >= run.facts.length - 16; i -= 4) {
    const test = run.facts[i]
    const edit = run.facts[i - 2]
    if (test.kind !== 'result' || test.name !== 'exec' || edit.kind !== 'result' ||
        !['apply_patch', 'write_file'].includes(edit.name)) return false
    const receipt = JSON.parse(edit.args)
    const result = JSON.parse(test.args)
    if (!receipt.digest || !Number.isInteger(result.exitCode)) return false
    path ??= receipt.path
    exitCode ??= result.exitCode
    if (path !== receipt.path || exitCode !== result.exitCode) return false
    digests.add(receipt.digest)
  }
  // With broader edit permissions require an actual return to a previous
  // file version. Four distinct versions may be incremental work.
  return digests.size < 4 || (!route.allowCreate && route.spec.policy.allowedPaths.length === 1)
}

const MAX_RESULT_RETRIES = 2

// Accepts a result that fits the schema and moves on to the check. Otherwise the
// model hears what is wrong, twice at most.
function submitResult(run, route, value, respond) {
  const { schema, wrapped } = route.resultSchema
  const { valid, errors } = validateSchema(wrapped ? route.resultSchema.parameters : schema, value)
  if (valid) {
    run.data = wrapped ? value.result : value
    respond(null)
    return conclude(run, route)
  }
  run.resultRetries = (run.resultRetries ?? 0) + 1
  respond(errors.join('; '))
  if (run.resultRetries > MAX_RESULT_RETRIES) return finish(run, 'failed', 'invalid_result')
}

function finishWithText(run, route) {
  const { args } = run.facts.at(-1)
  const text = args.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')
  let value
  try { value = JSON.parse(text) } catch {}
  if (value !== undefined && route.resultSchema.wrapped) value = { result: value }
  return submitResult(run, route, value ?? null, errors => {
    if (errors === null) return
    run.facts.pop()
    run.facts.push({
      kind: 'model_error', callId: '', name: '',
      args: JSON.stringify({ code: 'result_required', message: `Finish by calling ${RESULT_TOOL} with a result that fits its schema. ${value === undefined ? '' : errors}`.trim() })
    })
  })
}

// Execute pure decisions in the same transaction as the journal. Return an
// intent for each external operation. Never hold a SQLite lock across an await.
export function prepare(run, route) {
  if (Date.now() >= run.deadline) return finish(run, 'expired', 'wall_limit')
  if (run.phase === 'accepted') {
    run.phase = 'running'
    // Keep the original prompt policy on journals already in flight. A fork
    // or continuation can start with edits that aren't in the base map.
    if (!run.forkedFrom && !run.continuedFrom && !route.external) {
      run.directRepair = checked(route) && !!route.spec.verification.finalOnly && route.maxRepairRounds > 0
      run.seedFiles = !!route.repoMapText && !!route.spec.harness.optionalPatchDigest &&
        !route.workspace && !route.hooks?.beforeTool
    }
    emit(run, 'attempt.started', { row: route.row })
  }
  if (route.external && run.externalDone) {
    if (route.verifyMode === 'none') return finish(run, 'succeeded', 'completed', { status: 'skipped' })
    return request(run, 'verification')
  }

  // An accepted result ends the run once it has been exported and checked.
  if (run.data !== undefined) return conclude(run, route)

  // If a multi-tool turn queued additional calls, push the next one as
  // `next_call` so Blood dispatches it without charging another model call.
  if (Array.isArray(run.queuedCalls) && run.queuedCalls.length > 0) {
    const last = run.facts.at(-1)
    if (!last || last.kind === 'result') {
      const next = run.queuedCalls.shift()
      run.facts.push({ ...next, kind: 'next_call' })
    }
  }

  const action = route.external ? { kind: 'model' } : replayStep(route.spec.limits.modelCalls, run.facts, route.externalToolNames)
  if (action.kind === 'model') {
    if (cycling(run, route)) return requestCheck(run, route)
    if (run.usage.modelCalls >= route.spec.limits.modelCalls || !reserve(run, route)) {
      return concludeExhausted(run, route, 'insufficient_budget')
    }
    return request(run, route.external ? 'external' : 'model')
  }
  if (action.kind === 'finish') {
    return route.resultSchema && run.data === undefined ? finishWithText(run, route) : conclude(run, route)
  }
  if (action.kind === 'stop') {
    if (action.code === 'budget_exhausted') return concludeExhausted(run, route, action.code)
    return needsExport(run) ? request(run, 'workspace_export') : finish(run, 'failed', action.code)
  }
  const proposal = run.facts.at(-1)
  if (action.kind !== 'tool' || (proposal?.kind !== 'call' && proposal?.kind !== 'next_call') ||
      proposal.callId !== action.callId || proposal.args !== action.args || proposal.name !== action.name) {
    throw new Error('Unmatched tool intent')
  }
  const { name, callId } = action
  const gated = gates(route.hooks, true)
  if (run.clearedCall !== callId && name !== RESULT_TOOL && gates(route.hooks, !HARMLESS.has(name))) {
    return request(run, 'hook')
  }
  emit(run, 'tool.started', { name, callId })
  if (route.resultSchema && name === RESULT_TOOL) {
    // Nothing that was queued behind the final result runs.
    delete run.queuedCalls
    return submitResult(run, route, JSON.parse(action.args), errors => toolResult(run, action, JSON.stringify(
      errors === null ? { status: 'accepted' } : { error: 'invalid_result', message: errors })))
  }
  if (route.toolRegistry?.has(name)) {
    const pending = request(run, 'external_tool')
    // Batch consecutive queued external/MCP tool calls so they run concurrently in one round-trip.
    if (!gated && Array.isArray(run.queuedCalls) && run.queuedCalls.length > 0) {
      const extra = []
      while (run.queuedCalls.length > 0 && route.toolRegistry.has(run.queuedCalls[0].name)) {
        extra.push(run.queuedCalls.shift())
      }
      if (extra.length > 0) pending.batch = extra
    }
    return pending
  }
  if (route.workspace && WORKSPACE_TOOLS.has(name)) {
    const pending = request(run, 'workspace')
    // One trip to the sandbox runs every file tool that the turn has in a row.
    while (!gated && WORKSPACE_TOOLS.has(run.queuedCalls?.[0]?.name)) (pending.batch ??= []).push(run.queuedCalls.shift())
    return pending
  }
  if (name === 'read_many') {
    if (!route.spec.harness.parallelReads || !validateToolArguments(name, JSON.parse(action.args))) {
      return finish(run, 'failed', 'invalid_read_batch')
    }
    return request(run, 'reads')
  }
  return runLocalTool(run, route, action)
}

/** Built-in tools that change nothing, so a turn may run a row of them at once. */
const READ_ONLY = new Set(['read', 'list', 'search', 'glob'])

// Runs a tool against the journal, inside the open transaction. Reads queued right
// behind a read join it. The reducer still checks each of them, on the next replay.
function runLocalTool(run, route, action) {
  for (;;) {
    const intent = localTool(run, route, action)
    if (!route.caps?.multiTool || route.hooks?.beforeTool || intent || run.result || !READ_ONLY.has(action.name)) return intent
    if (!READ_ONLY.has(run.queuedCalls?.[0]?.name)) return
    action = run.queuedCalls.shift()
    run.facts.push({ ...action, kind: 'next_call' })
    emit(run, 'tool.started', { name: action.name, callId: action.callId })
  }
}

function localTool(run, route, action) {
  const { callId } = action
  const refuse = (error, message) => {
    emit(run, 'tool.rejected', { code: error, callId })
    return toolResult(run, action, JSON.stringify({ error, ...(message && { message }) }))
  }
  const commit = ({ hashline, ...receipt }, entries, edit) => {
    const newDigest = commitEdit(run, route, entries, edit)
    const done = { ...receipt, ...(newDigest && { digest: newDigest }), generation: run.generation }
    emit(run, 'journal.committed', { ...done, callId })
    return toolResult(run, action, JSON.stringify({ ...done, ...(hashline && { hashline }) }))
  }
  const entries = route.workspace ? [] : getCachedSnapshot(run, route)
  const result = callTool(run.id, entries, action, { lenient: !!route.caps?.enhancedTools })
  switch (result.kind) {
    case 'recipe':
      if (route.spec.verification.finalOnly) return toolResult(run, action, '{"status":"deferred_until_finish"}')
      return request(run, 'recipe')
    case 'exec':
      if (!route.exec) return refuse('exec_disabled')
      if (!route.exec.allow.includes(result.cmd)) {
        emit(run, 'tool.rejected', { code: 'command_not_allowed', callId })
        return toolResult(run, action, JSON.stringify({ error: 'command_not_allowed', allowed: route.exec.allow }))
      }
      return request(run, 'exec')
    case 'result': return toolResult(run, action, result.output)
    case 'reject': return refuse(result.code, result.message)
    case 'edit': {
      const { path, text, hashline } = result
      const { expected } = JSON.parse(action.args)
      if (!Object.hasOwn(run.files, path)) {
        if (!route.allowCreate || !isSafeNewPath(path)) {
          return refuse('create_not_allowed', 'creating new files is not enabled on this route')
        }
      } else if (!canEditPath(path, route)) {
        return refuse('not_writable', 'file is read only')
      } else if (expected && digest(run.files[path]) !== expected) {
        throw new Error('Invalid edit receipt')
      }
      if (!fitsWorkspace(run, entries, { path, text })) {
        return toolResult(run, action, JSON.stringify({ error: 'workspace_limit' }))
      }
      return commit({ path, hashline }, entries, { path, text })
    }
    case 'delete': {
      const { path } = result
      if (!route.caps?.deleteFile || !canEditPath(path, route) || !Object.hasOwn(run.files, path)) {
        return refuse('delete_not_allowed', 'deleting this file is not permitted')
      }
      return commit({ path, deleted: true }, entries, { removed: [path] })
    }
    case 'move': {
      const { from, to } = result
      // A rename deletes one path and creates another, so it needs both permissions.
      if (!route.caps?.moveFile || !canEditPath(from, route) || !Object.hasOwn(run.files, from) || !isSafeNewPath(to)) {
        return refuse('move_not_allowed', 'moving this file is not permitted')
      }
      // A path from the original source may come back only if it was writable.
      if (!canEditPath(to, route)) return refuse('not_writable', 'the destination is read only')
      const edit = { path: to, text: run.files[from], removed: [from] }
      if (!fitsWorkspace(run, entries, edit)) {
        return toolResult(run, action, JSON.stringify({ error: 'workspace_limit' }))
      }
      return commit({ path: to, from }, entries, edit)
    }
    default: throw new Error('Invalid broker response')
  }
}

const EDIT_TOOLS = new Set(['apply_patch', 'write_file', 'delete_file', 'move_file'])

/**
 * Applies the edits of a journal to the files it began with. Every edit has to give
 * the digest that its receipt recorded.
 */
export function replayEdits(start, facts) {
  let files = start
  let edits = 0
  const key = id('replay')
  facts.forEach((call, i) => {
    if ((call.kind !== 'call' && call.kind !== 'next_call') || !EDIT_TOOLS.has(call.name)) return
    const receipt = JSON.parse(facts[i + 1].args)
    if (receipt.error) return
    const entries = snapshot(files, Object.keys(files), { allowEmptyWritable: true })
    const reply = callTool(key, entries, call, { lenient: true })
    const next = { ...files }
    if (reply.kind === 'delete') delete next[reply.path]
    else if (reply.kind === 'move') {
      next[reply.to] = next[reply.from]
      delete next[reply.from]
    } else if (reply.kind === 'edit') next[reply.path] = reply.text
    if (receipt.deleted ? Object.hasOwn(next, receipt.path) : digest(next[receipt.path] ?? '') !== receipt.digest) {
      throw new Error('The journal does not reproduce its own edits')
    }
    files = Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1)))
    edits++
  })
  return { files, edits }
}

// Bring the warm guest to the journal's files. 'full' writes every file every time.
// 'delta' writes only what the journal changed, so a file that a command changed in
// the guest stays changed, as it would on a developer's machine. `exact` is for the
// final check, which must see the journal's version of every file.
async function syncGuest(dev, run, route, { exact = false } = {}) {
  const delta = route.syncMode === 'delta' && !(exact && dev.touched)
  if (delta && dev.generation === run.generation) return
  const files = {}
  const synced = new Map()
  for (const { path, text, digest } of getCachedSnapshot(run, route)) {
    if (!delta || dev.synced?.get(path) !== digest) files[path] = text
    synced.set(path, digest)
  }
  const removed = [...dev.paths].filter(path => !synced.has(path))
  await Promise.all(removed.map(path => dev.guest.deleteFile?.(path)))
  if (Object.keys(files).length) await dev.guest.writeFiles(files)
  dev.paths = new Set(synced.keys())
  dev.synced = synced
  dev.generation = run.generation
  if (!delta) dev.touched = false
}

// Run verification in a fresh VM (default), which holds only the source and the files
// that the run returns. With verifyMode 'reuse' it runs in the warm dev VM, which saves
// a boot. The agent's commands ran there and may have replaced the test runner, so the
// receipt names the mode.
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
      await syncGuest(dev, run, route, { exact: true })
    } else {
      guest = await route.create({ runId: run.id, timeoutMs: remaining(), signal, onAllocated })
      onAllocated(guest.id)
      signal.throwIfAborted()
      if (route.workspace) await route.workspace.openResult(guest, { ...run.workspace, files: run.files }, { signal })
      else await guest.writeFiles({ ...run.files })
    }
    if (route.verifyReadback !== false && !route.workspace) {
      await Promise.all(Object.entries(run.files).map(async ([path, text]) => {
        signal.throwIfAborted()
        if (await guest.readFile(path) !== text) throw new Error('Guest source mismatch')
      }))
    }
    signal.throwIfAborted()
    const { exitCode } = await guest.run({ ...structuredClone(route.command), timeoutMs: remaining(), signal })
    if (!Number.isInteger(exitCode)) throw new Error('Missing exit code')
    verification = {
      status: exitCode === 0 ? 'passed' : 'failed', suite: 'verify', mode: reuseWarm || route.sharedSandbox ? 'reuse' : 'fresh',
      exitCode, tree: digest(route.workspace ? run.workspace?.patch ?? '' : JSON.stringify(run.files))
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

/** Starts the warm guest, with the workspace in it when that is where the files live. */
export async function bootDevGuest(run, route, signal, onAllocated) {
  const guest = await route.create({
    runId: run.id + '-dev', timeoutMs: Math.max(1000, run.deadline - Date.now()), signal, ...(onAllocated && { onAllocated })
  })
  if (!route.workspace) return guest
  try {
    await route.workspace.open(guest, { signal })
    return guest
  } catch (error) {
    await guest.close()
    throw error
  }
}

// File tools, the export and the check of a workspace that lives in the sandbox.
async function useWorkspace(run, route, signal, recordLease, devSandbox) {
  const { kind, batch = [] } = run.pending
  let opened = false
  let leased = false
  const onAllocated = sandboxId => {
    if (!leased) recordLease(sandboxId)
    leased = true
  }
  try {
    const { guest } = await devSandbox.acquire(async () => {
      if (run.workspace?.open) throw new Error('Workspace lost')
      const created = await bootDevGuest(run, route, signal, onAllocated)
      onAllocated(created.id)
      return created
    })
    opened = true
    signal.throwIfAborted()
    const timeoutMs = Math.max(1, run.deadline - Date.now())
    if (kind === 'workspace_check') {
      const { exitCode } = await guest.run({ ...structuredClone(route.command), timeoutMs, signal })
      if (!Number.isInteger(exitCode)) throw new Error('Missing exit code')
      return {
        verification: {
          status: exitCode === 0 ? 'passed' : 'failed', suite: 'verify', mode: 'reuse', exitCode, tree: digest(run.workspace?.patch ?? '')
        }
      }
    }
    const policy = {
      writable: route.spec.policy.allowedPaths, allowCreate: !!route.allowCreate,
      deleteFile: !!route.caps.deleteFile, moveFile: !!route.caps.moveFile, lenient: !!route.caps.enhancedTools
    }
    if (kind === 'workspace_export') return { changes: await route.workspace.export(guest, policy, { signal, timeoutMs }) }
    const calls = [run.facts.at(-1), ...batch]
    return { results: await route.workspace.call(guest, calls, policy, { signal, timeoutMs }) }
  } catch {
    const cleanup = await devSandbox.close()
    return { workspaceError: signal.aborted ? 'aborted' : opened ? 'workspace_lost' : 'workspace_unavailable', cleanup }
  }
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
      const guest = await bootDevGuest(run, route, signal, onAllocated)
      onAllocated(guest.id)
      return guest
    })
    signal.throwIfAborted()
    // The guest outlives a command, so files deleted since then must go too.
    if (!route.workspace) await syncGuest(dev, run, route)
    signal.throwIfAborted()
    const timeoutMs = Math.min(route.exec.timeoutMs, Math.max(100, remaining()))
    const emitOutput = route.onExecOutput
      ? (stream => chunk => { try { route.onExecOutput({ runId: run.id, stream, chunk }) } catch {} })
      : null
    dev.touched = true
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
    // The workspace went with its sandbox, so there is nothing to carry on with.
    if (route.workspace) return { execError: signal.aborted ? 'aborted' : 'workspace_lost', cleanup }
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
  const { spec, hooks } = route
  if (run.pending.kind === 'hook') {
    const { callId, name, args } = run.facts.at(-1)
    const harmless = HARMLESS.has(name)
    const decision = await decide(hooks, { runId: run.id, callId, name, args: JSON.parse(args), readOnly: harmless }, !harmless, signal)
    if (!decision.args) return { decision }
    let text
    try { text = JSON.stringify(decision.args) } catch {}
    const parsed = parseAndValidateArgsObject(text)
    const known = route.toolRegistry?.has(name) || (parsed && validateToolArguments(name, parsed, route.caps))
    return { decision: parsed && known ? { args: text } : { deny: true, reason: 'The hook returned arguments that do not fit the tool.' } }
  }
  if (run.pending.kind.startsWith('workspace')) return useWorkspace(run, route, signal, recordLease, devSandbox)
  if (run.pending.kind === 'reads') {
    const { paths } = JSON.parse(run.facts.at(-1).args)
    return { reads: await readBatch(getCachedSnapshot(run, route), paths, signal, run.id) }
  }
  if (run.pending.kind === 'external_tool') {
    const firstCall = run.facts.at(-1)
    const batch = run.pending.batch ?? []
    const remaining = Math.max(1000, run.deadline - Date.now())
    const purse = createPurse(run, route, 1 + batch.length)
    const execOne = async call => {
      let parsedArgs = {}
      try { parsedArgs = JSON.parse(call.args) } catch {}
      const output = await route.toolRegistry.execute(call.name, parsedArgs, {
        signal,
        timeoutMs: Math.min(30_000, remaining),
        // For tools that start work of their own, such as delegate.
        runId: run.id, callId: call.callId, remainingMs: remaining, files: run.files, workspace: route.workspace, purse
      })
      return typeof output === 'string' ? output : JSON.stringify(output)
    }
    if (batch.length === 0) {
      const externalTool = await execOne(firstCall)
      return { externalTool, delegatedMicrosUSD: purse.spent }
    }
    const [firstOut, ...batchOutputs] = await Promise.all([execOne(firstCall), ...batch.map(execOne)])
    return {
      externalTool: firstOut,
      delegatedMicrosUSD: purse.spent,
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
      // A sandbox workspace stays open, because a failed check sends the agent back to it.
      run.pending.kind === 'verification' && devSandbox && !route.workspace ? devSandbox.close() : Promise.resolve('not_started')
    ])
    if (devCleanup === 'unconfirmed') result.cleanup = 'unconfirmed'
    return result
  }
  const { model, task, harness: h } = route.spec
  const repoMap = run.seedFiles && !hooks?.beforeTool
    ? withTaskFiles(route.repoMapText, run.base, task.text, spec.policy.allowedPaths)
    : route.repoMapText
  const remainingCalls = Math.max(1, spec.limits.modelCalls - run.usage.modelCalls + 1)
  const about = { runId: run.id, call: run.usage.modelCalls, model: model.id }
  await observe(hooks, 'beforeModel', { ...about, task: task.text, remainingCalls }, signal)
  signal.throwIfAborted()
  const completion = await completeWithRetry(() => route.complete({
    model: model.id, task: task.text, facts: providerFacts(run.facts),
    signal, maxOutputTokens: model.maxOutputTokens, stream: !!model.stream, onDelta,
    parallelReads: !!h.parallelReads, finalOnly: !!spec.verification.finalOnly,
    preserveReasoning: !!model.preserveReasoning,
    writeFile: !!h.writeFile, deleteFile: !!h.deleteFile, glob: !!h.glob,
    lineReads: !!h.lineReads, optionalPatchDigest: !!h.optionalPatchDigest,
    multiTool: !!h.multiTool, recoverableErrors: !!h.recoverableErrors,
    ...(h.recoverableErrors ? { remainingCalls } : {}),
    ...(h.compactHistory ? { compactAbove: compactAbove(route), ...(h.compactLarge && { compactLarge: true }) } : {}),
    ...(h.enhancedTools && { enhancedTools: true }),
    ...(route.caps.moveFile && { moveFile: true }),
    ...(h.concisePrompt && { concisePrompt: true }),
    ...(h.promptCache && { promptCache: true }),
    ...(route.readOnly && { readOnly: true }),
    ...(repoMap && { repoMap }),
    ...(run.directRepair && { directRepair: true }),
    ...(route.resultSchema && { resultSchema: route.resultSchema.parameters }),
    ...(run.turnContext && Object.keys(run.turnContext).length ? { turnContext: run.turnContext } : {}),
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
  await observe(hooks, 'afterModel', {
    ...about, model: reported, usage: { ...usage },
    ...(modelError ? { error: modelError.code } : fact?.kind === 'done' ? { text: fact.args } : {}),
    toolCalls: (facts ?? (fact?.kind === 'call' ? [fact] : [])).map(({ callId, name, args }) => ({ callId, name, args }))
  }, signal)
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

function settleHook(run, { deny, reason, args }) {
  const call = run.facts.at(-1)
  if (deny) {
    emit(run, 'tool.rejected', { code: 'denied_by_hook', callId: call.callId })
    return toolResult(run, call, JSON.stringify({ error: 'denied_by_hook', message: reason }))
  }
  // The journal shows the arguments that ran. The original stays in it as replaced.
  if (args !== undefined && args !== call.args) run.facts[run.facts.length - 1] = { ...call, args }
  run.clearedCall = call.callId
}

function settleWorkspaceTools(run, results, batch = []) {
  run.workspace = { ...run.workspace, open: true }
  const calls = [run.facts.at(-1), ...batch]
  calls.forEach((call, i) => {
    if (i > 0) {
      run.facts.push({ ...call, kind: 'next_call' })
      emit(run, 'tool.started', { name: call.name, callId: call.callId })
    }
    const { output, edit, error, message } = results[i]
    if (error) {
      emit(run, 'tool.rejected', { code: error, callId: call.callId })
      return toolResult(run, call, JSON.stringify({ error, message }))
    }
    if (!edit) return toolResult(run, call, output)
    run.workspace.exported = false
    const { hashline, ...receipt } = { ...edit, generation: ++run.generation }
    emit(run, 'journal.committed', { ...receipt, callId: call.callId })
    toolResult(run, call, JSON.stringify({ ...receipt, ...(hashline && { hashline }) }))
  })
}

function settleExport(run, { files, before, patch, ...changes }) {
  if (!isDeepStrictEqual(run.files, files)) {
    run.files = files
    run.generation++
    emit(run, 'journal.committed', { generation: run.generation, digest: digest(patch) })
  }
  run.workspace = { ...run.workspace, ...changes, patch, exported: true }
  // The text of the changed files as they were, for a caller that compares.
  if (Object.keys(before).length) run.workspace.before = before
}

export function settle(run, response, route) {
  const { kind, id, batch } = run.pending
  if (kind === 'workspace' && response) response = { ...response, batch }
  let withinBudget = true
  const inference = kind === 'model' || kind === 'external'
  const sandbox = kind === 'verification' || kind === 'recipe'
  if (inference && response) {
    if (kind === 'external') run.usage.modelCalls += response.usage.modelCalls
    withinBudget = record(run, response.usage, route)
    if (!response.failure) emit(run, 'model.completed', {
      call: run.usage.modelCalls, model: response.reported,
      inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens,
      ...(response.usage.cachedInputTokens !== undefined && { cachedInputTokens: response.usage.cachedInputTokens }),
      ...(response.refused && { rateLimited: response.refused })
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
    const reason = { model: 'inference_uncertain', external: 'harness_uncertain', reads: 'read_failed', external_tool: 'external_tool_failed', hook: 'hook_failed' }[kind]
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
  if (kind === 'hook') return settleHook(run, response.decision)
  if (response.workspaceError) {
    if (response.cleanup !== 'not_started') run.cleanup = response.cleanup
    return finish(run, response.workspaceError === 'workspace_unavailable' ? 'failed' : 'interrupted', response.workspaceError)
  }
  if (kind === 'workspace') return settleWorkspaceTools(run, response.results, response.batch)
  if (kind === 'workspace_export') return settleExport(run, response.changes)
  if (kind === 'external_tool') {
    if (response.delegatedMicrosUSD) {
      run.usage.delegatedMicrosUSD = (run.usage.delegatedMicrosUSD ?? 0) + response.delegatedMicrosUSD
    }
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
    if (response.execError) {
      return finish(run, 'interrupted', response.execError === 'aborted' ? 'exec_aborted' : response.execError)
    }
    if (route.workspace) run.workspace = { ...run.workspace, open: true, exported: false }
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
    // A run that owes a structured result has not succeeded without one.
    const complete = passed && (!route.resultSchema || run.data !== undefined)
    return finish(run, complete ? 'succeeded' : 'budget_exhausted', complete ? 'verified' : 'budget_exhausted', response.verification)
  }
  if (!passed && (run.repairRounds ?? 0) < (route.maxRepairRounds ?? 0) &&
      run.usage.modelCalls < route.spec.limits.modelCalls && !route.external) {
    run.repairRounds = (run.repairRounds ?? 0) + 1
    run.phase = 'running'
    // Remove the trailing `done` fact and append a bounded verification-failure
    // feedback turn so the agent can repair and retry cleanly.
    if (cycling(run, route)) {
      // No model turn ended here. Charging a synthetic model_error would
      // consume one of the remaining repair calls in the reducer.
      run.facts.push({
        kind: 'steer', callId: '', name: '',
        args: `The final check failed (exit ${response.verification.exitCode}) after repeated edit/test cycles. Try a different repair, then finish.`
      })
      return
    }
    if (run.facts.at(-1)?.kind === 'done') run.facts.pop()
    delete run.data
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
