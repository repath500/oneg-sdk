import { randomUUID } from 'node:crypto'
import { createClient } from '../client/index.mjs'
import { createProvider } from '../providers/index.mjs'
import { createSandboxDriver } from '../sandboxes/index.mjs'
import { createExternalToolRegistry } from '../tools/index.mjs'
import { createCloudHost } from './cloud.mjs'
import { readGitSource } from './git.mjs'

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

  let files = rawFiles
  let resolvedCommit = commit
  if (git) {
    const loaded = readGitSource(git)
    files = loaded.files
    resolvedCommit = loaded.commit
  }
  if (!files || typeof files !== 'object') throw new TypeError('launch() requires files or git')
  const editable = writable ?? Object.keys(files)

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
          pricing, rateLimitRetries
        }),
    modelCalls,
    maxOutputTokens,
    wallSeconds
  }

  let host
  let handle
  try {
    host = createCloudHost({ database, routes: [route], onDelta })
    const client = createClient({ baseUrl: 'https://embedded.invalid/v1', fetch: host.fetch })
    handle = await client.run(host.specs[0], { idempotencyKey, signal })
  } catch (err) {
    if (host) await host.shutdown().catch(() => {})
    if (ownedRegistry) await ownedRegistry.close().catch(() => {})
    throw err
  }

  if (signal) {
    if (signal.aborted) await handle.cancel()
    else signal.addEventListener('abort', () => { void handle.cancel() }, { once: true })
  }

  const draining = host.drain(handle.id)
  let closed = false

  async function close() {
    if (closed) return
    closed = true
    await draining.catch(() => {})
    await host.shutdown()
    if (ownedRegistry) await ownedRegistry.close().catch(() => {})
  }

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
    stream: streamEvents,
    async wait() {
      await draining
      return handle.result()
    },
    result: () => handle.result(),
    files: () => host.getFiles(handle.id),
    baseFiles: () => host.getBaseFiles(handle.id),
    cancel: () => handle.cancel(),
    close,
    [Symbol.asyncDispose]: close
  }
}
