import { randomUUID } from 'node:crypto'
import { createClient } from '../client/index.mjs'
import { createProvider } from '../providers/index.mjs'
import { createSandboxDriver } from '../sandboxes/index.mjs'
import { createExternalToolRegistry } from '../tools/index.mjs'
import { createCloudHost } from './cloud.mjs'
import { readGitSource } from './git.mjs'
import { prepareWorkspaceSource } from './sandbox-workspace.mjs'

// High-level ergonomic entry point for launching a single cloud agent run with
// sensible defaults while preserving all Turnkeep durability, verification and
// isolation guarantees.
export async function launch({
  files: rawFiles,
  git,
  repository = 'workspace',
  commit,
  writable,
  task,
  model,
  provider,
  sandbox,
  sandboxTier,
  sandboxSpec,
  strictSandboxSpec = false,
  verify = { cmd: 'true', args: [] },
  exec,
  harness,
  mcpServers,
  github,
  tools: customTools,
  toolRegistry: providedToolRegistry,
  revision = 'launch-1',
  database = ':memory:',
  idempotencyKey = 'launch-' + randomUUID(),
  stream = true,
  parallelReads = true,
  preserveReasoning = false,
  writeFile = true,
  deleteFile = false,
  glob = true,
  lineReads = true,
  optionalPatchDigest = true,
  multiTool = false,
  recoverableErrors = true,
  allowCreate = false,
  compactHistory = !preserveReasoning,
  compactAboveBytes,
  finalOnly = true,
  verifyMode = 'fresh',
  verifyReadback = true,
  prewarmSandbox = false,
  enhancedTools = false,
  compactLarge = false,
  concisePrompt = false,
  promptCache = false,
  repoMap = false,
  skills = false,
  skillFiles,
  syncMode = 'full',
  synchronous,
  readOnly = false,
  schema,
  hooks,
  telemetry,
  workspaceMode = 'snapshot',
  workspaceSource,
  repo,
  ref,
  repoToken,
  gitBaseUrl,
  dir,
  maxWorkspaceBytes,
  maxWorkspaceFiles,
  fork,
  onExecOutput,
  maxRepairRounds = 0,
  modelCalls = 24,
  maxOutputTokens = 8192,
  wallSeconds = 300,
  rateLimitRetries = 2,
  pricing,
  onDelta,
  signal
}) {
  if (!task || typeof task !== 'string') throw new TypeError('launch() requires a task string')
  if (!model || typeof model !== 'string') throw new TypeError('launch() requires a model string')

  if (!['snapshot', 'sandbox'].includes(workspaceMode)) throw new TypeError("workspaceMode must be 'snapshot' or 'sandbox'")
  if (workspaceMode === 'snapshot' && (repo !== undefined || dir !== undefined || workspaceSource)) {
    throw new TypeError("repo and dir need workspaceMode 'sandbox'. Pass files or git otherwise")
  }
  if (harness && skills) throw new TypeError('An external harness has no support for skills')
  if (harness && (readOnly || schema || hooks || fork || workspaceMode === 'sandbox')) {
    throw new TypeError('An external harness has no support for readOnly, schema, hooks, fork or sandbox workspaces')
  }
  if (fork && database === ':memory:') throw new TypeError('A fork needs the database file that holds the original run')

  let files = rawFiles
  let resolvedCommit = commit
  if (git) {
    const loaded = readGitSource(git)
    files = loaded.files
    resolvedCommit = loaded.commit
  }
  let workspace = null
  if (workspaceMode === 'sandbox') {
    workspace = workspaceSource ?? await prepareWorkspaceSource({
      repo, ref, token: repoToken, dir, files, signal,
      ...(gitBaseUrl && { gitBaseUrl }),
      ...(maxWorkspaceBytes !== undefined && { maxBytes: maxWorkspaceBytes }),
      ...(maxWorkspaceFiles !== undefined && { maxFiles: maxWorkspaceFiles })
    })
    files = {}
    resolvedCommit = workspace.commit ?? resolvedCommit
    repository = workspace.repository ?? repository
  }
  if (!files || typeof files !== 'object') throw new TypeError('launch() requires files or git')
  if (readOnly) {
    if (exec) throw new TypeError('readOnly excludes exec')
    writeFile = deleteFile = allowCreate = prewarmSandbox = false
    verifyMode = 'none'
    maxRepairRounds = 0
  }
  const editable = readOnly ? [] : writable ?? (workspace ? ['**'] : Object.keys(files))

  const resolvedProvider = typeof provider?.complete === 'function' ? provider : createProvider(provider)
  const resolvedSandbox =
    typeof sandbox?.create === 'function'
      ? sandbox
      : createSandboxDriver({
          ...sandbox,
          ...(sandboxTier !== undefined && sandbox?.tier === undefined ? { tier: sandboxTier } : {}),
          ...(sandboxSpec !== undefined && sandbox?.spec === undefined ? { spec: sandboxSpec } : {}),
          ...(strictSandboxSpec ? { strictSpec: true } : {})
        })
  const recipe = Array.isArray(verify)
    ? { cmd: verify[0], args: verify.slice(1) }
    : typeof verify === 'string'
      ? (() => {
          const parts = verify.trim().split(/\s+/).filter(Boolean)
          return { cmd: parts[0] ?? 'true', args: parts.slice(1) }
        })()
      : verify
  const ownedRegistry =
    !providedToolRegistry && (mcpServers?.length || github || customTools?.length)
      ? await createExternalToolRegistry({ mcpServers, github, custom: customTools })
      : null
  const activeToolRegistry = providedToolRegistry ?? ownedRegistry

  const isExternal = !!harness
  const route = {
    revision,
    repository,
    ...(resolvedCommit && { commit: resolvedCommit }),
    files,
    writable: editable,
    task,
    provider: resolvedProvider,
    sandbox: resolvedSandbox,
    model,
    recipe,
    ...(isExternal
      ? { harness, finalOnly, verifyMode, verifyReadback }
      : {
          exec, ...(activeToolRegistry ? { toolRegistry: activeToolRegistry } : {}),
          finalOnly, verifyMode, verifyReadback, prewarmSandbox,
          ...(compactAboveBytes !== undefined ? { compactAboveBytes } : {}),
          ...(onExecOutput ? { onExecOutput } : {}),
          stream, parallelReads, preserveReasoning,
          writeFile, deleteFile, glob, lineReads, optionalPatchDigest,
          multiTool, recoverableErrors, allowCreate, compactHistory, maxRepairRounds,
          enhancedTools, compactLarge, concisePrompt, promptCache, repoMap, skills, ...(skillFiles && { skillFiles }), syncMode,
          readOnly, ...(schema && { schema }), ...(hooks && { hooks }), ...(workspace && { workspace }),
          pricing, rateLimitRetries
        }),
    modelCalls,
    maxOutputTokens,
    wallSeconds
  }

  let host
  let handle
  let client
  try {
    host = createCloudHost({
      database, routes: [route], onDelta, ...(synchronous && { synchronous }), ...(telemetry && { telemetry })
    })
    client = createClient({ baseUrl: 'https://embedded.invalid/v1', fetch: host.fetch })
    if (fork) {
      const { runId, ...at } = fork
      handle = await client.runs.get(host.fork(runId, { ...at, spec: host.specs[0], idempotencyKey }).id)
    } else handle = await client.run(host.specs[0], { idempotencyKey, signal })
  } catch (err) {
    if (host) await host.shutdown().catch(() => {})
    if (ownedRegistry) await ownedRegistry.close().catch(() => {})
    throw err
  }

  // Every run on this host, so that nothing closes under one that is still going.
  const running = new Set()
  let closed = false

  async function close() {
    if (closed) return
    closed = true
    await Promise.allSettled(running)
    await host.shutdown()
    if (ownedRegistry) await ownedRegistry.close().catch(() => {})
  }

  async function follow(handle, signal, close) {
    const cancel = () => { handle.cancel().catch(() => {}) }
    if (signal?.aborted) await handle.cancel()
    else signal?.addEventListener('abort', cancel, { once: true })

    const draining = host.drain(handle.id)
    running.add(draining)
    draining.catch(() => {}).finally(() => signal?.removeEventListener('abort', cancel))

    async function* streamEvents() {
      const queue = []
      let wake = null
      let done = false
      const push = evt => {
        queue.push(evt)
        if (evt.kind === 'run.finished') done = true
        if (wake) { const r = wake; wake = null; r() }
      }
      const unsub = host.subscribe(handle.id, push)
      try {
        let lastSeq = 0
        for await (const evt of handle.events()) {
          lastSeq = evt.sequence
          yield evt
          if (evt.kind === 'run.finished') return
        }
        draining.finally(() => { done = true; if (wake) { const r = wake; wake = null; r() } })
        while (!done || queue.length > 0) {
          if (!queue.length) {
            await new Promise(resolve => { wake = resolve })
            continue
          }
          const evt = queue.shift()
          if (typeof evt.sequence === 'number' && evt.sequence <= lastSeq) continue
          if (typeof evt.sequence === 'number') lastSeq = evt.sequence
          yield evt
          if (evt.kind === 'run.finished') return
        }
      } finally {
        unsub()
      }
    }

    return {
      id: handle.id,
      run: handle,
      host,
      ...(workspace && { workspace }),
      stream: streamEvents,
      async wait() {
        await draining
        return handle.result()
      },
      result: () => handle.result(),
      files: () => host.getFiles(handle.id),
      baseFiles: () => host.getBaseFiles(handle.id),
      /** A new run on the same route, from any point of this one. The first run's close() ends both. */
      async fork({ atStep, atFactIndex, hint, idempotencyKey = 'fork-' + randomUUID(), signal } = {}) {
        if (closed) throw new Error('The run is closed')
        const { id } = host.fork(handle.id, { atStep, atFactIndex, hint, idempotencyKey })
        return follow(await client.runs.get(id), signal, async () => {})
      },
      cancel: () => handle.cancel(),
      close,
      [Symbol.asyncDispose]: close
    }
  }

  return follow(handle, signal, close)
}
