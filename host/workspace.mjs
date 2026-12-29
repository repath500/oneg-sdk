import { priceCard } from './meter.mjs'
import { createHash } from 'node:crypto'
import { exportUnifiedDiff } from './git.mjs'
import { validateHooks } from './hooks.mjs'
import { broker, resolveChoice } from './native.mjs'
import { assertSchema } from '../providers/json-schema.mjs'
import { buildRepoMap } from '../providers/repo-map.mjs'
import { RESULT_TOOL } from '../providers/schema.mjs'

export const digest = value => createHash('sha256').update(value).digest('hex')

export const MAX_WORKSPACE_FILES = 500
export const MAX_WORKSPACE_FILE_BYTES = 1024 * 1024 // 1 MiB
export const MAX_WORKSPACE_SNAPSHOT_BYTES = 4 * 1024 * 1024 // 4 MiB

/** A path that a snapshot can hold. Others need a sandbox workspace. */
export const isSnapshotPath = path => typeof path === 'string' && path.length <= 256 &&
  path.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))

function requireValid(condition, field) {
  if (!condition) throw new TypeError('Invalid route ' + field)
}

const text = (value, limit) => typeof value === 'string' && value.isWellFormed() &&
  !value.includes('\0') && Buffer.byteLength(value) <= limit
const within = (value, limit) => Number.isInteger(value) && value >= 1 && value <= limit

export function snapshot(files, writable, { allowEmptyWritable = false } = {}) {
  const paths = Object.keys(files).sort()
  requireValid(
    within(paths.length, MAX_WORKSPACE_FILES) &&
    (allowEmptyWritable || writable.length > 0) &&
    writable.every(path => allowEmptyWritable || Object.hasOwn(files, path)),
    'file selection'
  )
  const folded = paths.map(path => path.toLowerCase())
  requireValid(new Set(folded).size === paths.length, 'ambiguous filenames')
  const entries = paths.map(path => {
    requireValid(isSnapshotPath(path) && !folded.some(other => other.startsWith(path.toLowerCase() + '/')), 'file path')
    requireValid(text(files[path], MAX_WORKSPACE_FILE_BYTES), 'file contents')
    return { path, text: files[path], digest: digest(files[path]), writable: writable.includes(path) }
  })
  requireValid(Buffer.byteLength(JSON.stringify(entries)) <= MAX_WORKSPACE_SNAPSHOT_BYTES, 'snapshot size')
  return entries
}

function validateExec(exec) {
  if (exec === undefined) return null
  requireValid(exec && typeof exec === 'object' && !Array.isArray(exec), 'exec')
  const { allow, timeoutMs = 15000, maxOutputBytes = 8192 } = exec
  requireValid(Array.isArray(allow) && within(allow.length, 16) && allow.every(cmd =>
    typeof cmd === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(cmd) && cmd !== '.' && cmd !== '..'
  ), 'exec.allow')
  requireValid(Number.isInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 60000, 'exec.timeoutMs')
  requireValid(Number.isInteger(maxOutputBytes) && maxOutputBytes >= 256 && maxOutputBytes <= 65536, 'exec.maxOutputBytes')
  return { allow: [...new Set(allow)].sort(), timeoutMs, maxOutputBytes }
}

const CAPABILITY_FLAGS = [
  'stream', 'parallelReads', 'preserveReasoning', 'writeFile', 'deleteFile',
  'glob', 'lineReads', 'optionalPatchDigest', 'multiTool', 'recoverableErrors', 'allowCreate', 'compactHistory',
  'enhancedTools', 'compactLarge', 'concisePrompt', 'promptCache', 'repoMap'
]

// Registration is a trusted host action. Neither the command nor adapter handles
// are accepted from a plan request, persisted in SQLite or sent to inference.
//
// `workspace` is a source from prepareWorkspaceSource(). The files then live in the
// sandbox, `files` stays empty, and `writable` holds glob patterns.
export function registerRoute({
  revision, repository, commit, files, writable, task, provider, sandbox, model, slot = 'M1',
  recipe, harness, exec, toolRegistry, finalOnly = false, prewarmSandbox = false,
  verifyMode = 'fresh', verifyReadback = true, compactAboveBytes, onExecOutput,
  stream = false, parallelReads = false, preserveReasoning = false,
  writeFile = false, deleteFile = false, glob = false, lineReads = false,
  optionalPatchDigest = false, multiTool = false, recoverableErrors = false, allowCreate = false,
  compactHistory = false, enhancedTools = false, compactLarge = false, concisePrompt = false,
  promptCache = false, repoMap = false, syncMode = 'full',
  readOnly = false, schema, hooks: rawHooks, workspace = null,
  maxRepairRounds = 0, pricing: rates, modelCalls = 8, maxOutputTokens = 2048, wallSeconds = 120, rateLimitRetries = 0
}) {
  for (const [field, value] of Object.entries({ revision, repository, model, task })) {
    requireValid(text(value, field === 'task' ? 32768 : 256) && value.trim(), field)
  }
  requireValid(typeof provider?.complete === 'function' && typeof sandbox?.create === 'function', 'adapters')
  requireValid(['fresh', 'reuse', 'none'].includes(verifyMode), 'verifyMode')
  requireValid(typeof verifyReadback === 'boolean', 'verifyReadback')
  requireValid(compactAboveBytes === undefined || (Number.isInteger(compactAboveBytes) && compactAboveBytes >= 1024), 'compactAboveBytes')
  requireValid(onExecOutput === undefined || typeof onExecOutput === 'function', 'onExecOutput')
  if (provider.id === 'openrouter') {
    requireValid(text(provider.upstream, 128) && provider.upstream.trim(), 'pinned upstream')
  }
  requireValid(within(modelCalls, 200) && within(maxOutputTokens, 65536) && within(wallSeconds, 3600) &&
    (rateLimitRetries === 0 || within(rateLimitRetries, 10)), 'limits')
  requireValid(Number.isInteger(maxRepairRounds) && maxRepairRounds >= 0 && maxRepairRounds <= 3, 'maxRepairRounds')
  requireValid(text(recipe?.cmd, 128) && recipe.cmd.trim() && Array.isArray(recipe.args) &&
    recipe.args.length <= 64 && recipe.args.every(arg => text(arg, 32768)), 'recipe')
  const pricing = priceCard(rates, maxOutputTokens)
  const execPolicy = validateExec(exec)
  let externalToolNames = []
  if (toolRegistry !== undefined && toolRegistry !== null) {
    requireValid(
      typeof toolRegistry.execute === 'function' &&
      typeof toolRegistry.has === 'function' &&
      Array.isArray(toolRegistry.definitions) &&
      toolRegistry.names instanceof Set,
      'toolRegistry'
    )
    externalToolNames = [...toolRegistry.names].sort()
    requireValid(externalToolNames.length <= 128, 'toolRegistry count')
    requireValid(!(enhancedTools && toolRegistry.names.has('move_file')), 'toolRegistry: move_file is a built-in tool')
  }
  const caps = {
    stream, parallelReads, preserveReasoning, writeFile, deleteFile,
    glob, lineReads, optionalPatchDigest, multiTool, recoverableErrors, allowCreate, compactHistory,
    enhancedTools, compactLarge, concisePrompt, promptCache, repoMap
  }
  requireValid(CAPABILITY_FLAGS.every(flag => typeof caps[flag] === 'boolean'), 'capabilities')
  if (harness) {
    requireValid(
      ['opencode', 'codex', 'claude-code', 'critique-code', 'aider', 'goose', 'amp', 'custom'].includes(harness.id) &&
      typeof harness.run === 'function',
      'harness'
    )
    requireValid(
      !pricing && !rateLimitRetries && !execPolicy && !toolRegistry && maxRepairRounds === 0 &&
      CAPABILITY_FLAGS.every(flag => !caps[flag]),
      'external harness capabilities'
    )
  }
  requireValid(['full', 'delta'].includes(syncMode), 'syncMode')
  // A rename creates one path and deletes another.
  caps.moveFile = enhancedTools && allowCreate && deleteFile
  requireValid(typeof readOnly === 'boolean', 'readOnly')
  if (readOnly) {
    requireValid(!harness && !execPolicy && verifyMode === 'none' && writable.length === 0 &&
      !writeFile && !deleteFile && !allowCreate, 'readOnly: it excludes edits, exec, verification and external harnesses')
  }
  const hooks = validateHooks(rawHooks)
  let resultSchema = null
  if (schema !== undefined && schema !== null) {
    assertSchema(schema)
    requireValid(!externalToolNames.includes(RESULT_TOOL), `toolRegistry: ${RESULT_TOOL} is a built-in tool`)
    // Tool arguments are always an object, so any other kind of result is wrapped in one.
    const wrapped = schema.type !== 'object'
    resultSchema = {
      schema: structuredClone(schema), wrapped,
      parameters: wrapped ? { type: 'object', properties: { result: schema }, required: ['result'], additionalProperties: false } : schema
    }
  }
  requireValid(!harness || (!hooks && !resultSchema && !workspace), 'external harness: it excludes hooks, schema and sandbox workspaces')
  let entries = []
  if (workspace) {
    requireValid(typeof workspace.open === 'function' && Array.isArray(writable) && writable.length <= 64 &&
      writable.every(pattern => text(pattern, 256) && pattern), 'workspace')
    requireValid(verifyMode !== 'fresh' && finalOnly, "workspace: it needs verifyMode 'reuse' or 'none', and finalOnly")
  } else {
    entries = snapshot(files, writable, { allowEmptyWritable: readOnly })
    const check = broker(entries, { name: 'list', args: '{}' })
    requireValid(check.kind === 'result', 'broker policy')
  }
  const matrix = resolveChoice({
    harness: harness?.id ?? 'blood', sandbox: sandbox.id, provider: provider.id, model: slot, maxCalls: modelCalls
  })
  // Only an explicitly installed route may opt into an experimental native row.
  requireValid((harness ? matrix.externalCandidate : matrix.nativeCandidate) === true, 'matrix row')
  const source = Object.fromEntries(entries.map(file => [file.path, file.text]))
  const tree = workspace ? workspace.tree : digest(JSON.stringify(source))
  requireValid(commit === undefined || (typeof commit === 'string' &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)), 'commit')
  const command = { cmd: recipe.cmd, args: [...recipe.args] }
  const harnessSpec = {
    id: harness?.id ?? 'blood',
    ...(parallelReads && { parallelReads }),
    ...(writeFile && { writeFile }),
    ...(deleteFile && { deleteFile }),
    ...(glob && { glob }),
    ...(lineReads && { lineReads }),
    ...(optionalPatchDigest && { optionalPatchDigest }),
    ...(multiTool && { multiTool }),
    ...(recoverableErrors && { recoverableErrors }),
    ...(compactHistory && { compactHistory }),
    ...(enhancedTools && { enhancedTools }),
    ...(compactLarge && { compactLarge }),
    ...(concisePrompt && { concisePrompt }),
    ...(promptCache && { promptCache }),
    ...(repoMap && { repoMap }),
    ...(readOnly && { readOnly }),
    ...(workspace && { workspaceMode: 'sandbox' }),
    ...(resultSchema && { resultSchema: digest(JSON.stringify(schema)) })
  }
  const spec = {
    harness: harnessSpec, sandbox: { id: sandbox.id },
    provider: provider.id === 'openrouter' ? { id: provider.id, upstream: provider.upstream } : { id: provider.id },
    model: { id: model, maxOutputTokens, ...(stream && { stream }), ...(preserveReasoning && { preserveReasoning }) },
    source: { repository, commit: commit ?? tree, tree },
    task: { text: task },
    policy: {
      profile: allowCreate ? 'workspace-edit' : 'patch-only',
      allowedPaths: [...new Set(writable)].sort(),
      ...(allowCreate && { allowCreate: true }),
      ...(execPolicy && { exec: execPolicy }),
      ...(externalToolNames.length > 0 && { externalTools: externalToolNames })
    },
    verification: {
      suite: 'verify', required: verifyMode !== 'none',
      ...(verifyMode !== 'fresh' && { mode: verifyMode }),
      ...(finalOnly && { finalOnly: true }),
      ...(maxRepairRounds > 0 && { maxRepairRounds })
    },
    limits: { modelCalls, wallSeconds, ...(rateLimitRetries && { rateLimitRetries }) }
  }
  if (pricing) {
    spec.limits.inferenceMicrosUSD = pricing.inferenceMicrosUSD
    spec.pricing = pricing
  }
  const hash = digest(JSON.stringify([revision, matrix.row, spec, command]))
  return {
    spec, source, baseSnapshot: entries, command, hash, row: matrix.row, pricing, exec: execPolicy,
    // The reducer treats a submitted result like any other tool it does not know.
    toolRegistry: toolRegistry ?? null, externalToolNames: resultSchema ? [...externalToolNames, RESULT_TOOL].sort() : externalToolNames,
    readOnly, resultSchema, hooks, workspace,
    repoMapText: repoMap && !harness ? (workspace ? workspace.repoMap(task) : buildRepoMap(source, { task })) : undefined,
    caps, allowCreate, maxRepairRounds, prewarmSandbox: !!prewarmSandbox,
    verifyMode, verifyReadback, compactAboveBytes, onExecOutput, syncMode,
    external: harness?.run.bind(harness),
    complete: provider.complete.bind(provider), create: sandbox.create.bind(sandbox)
  }
}

// Register a reusable policy template so callers can launch dynamic per-run
// tasks and files without pre-registering every task at host boot.
export function registerTemplate({
  id, revision = 'template-1', provider, sandbox, model, slot = 'M1',
  harness, exec, toolRegistry, recipe, allowedRepositories,
  finalOnly = true, verifyMode = 'fresh', verifyReadback = true, compactAboveBytes, onExecOutput,
  stream = true, parallelReads = true, preserveReasoning = false,
  writeFile = true, deleteFile = false, glob = true, lineReads = true,
  optionalPatchDigest = true, multiTool = false, recoverableErrors = true, allowCreate = false,
  compactHistory = !harness && !preserveReasoning, enhancedTools = false, compactLarge = false,
  concisePrompt = false, promptCache = false, repoMap = false, syncMode = 'full', hooks, maxRepairRounds = 0, pricing, maxModelCalls = 40, maxOutputTokens = 8192, maxWallSeconds = 600, rateLimitRetries = 2
}) {
  requireValid(text(id, 128) && /^[A-Za-z0-9._-]+$/.test(id), 'template id')
  requireValid(text(revision, 256) && revision.trim(), 'template revision')
  requireValid(typeof provider?.complete === 'function' && typeof sandbox?.create === 'function', 'template adapters')
  requireValid(text(model, 256) && model.trim(), 'template model')
  requireValid(within(maxModelCalls, 200) && within(maxOutputTokens, 65536) && within(maxWallSeconds, 3600), 'template limits')
  if (allowedRepositories !== undefined) {
    requireValid(Array.isArray(allowedRepositories) && allowedRepositories.length > 0 &&
      allowedRepositories.every(r => text(r, 256) && r.trim()), 'template allowedRepositories')
  }
  const defaults = {
    revision, provider, sandbox, model, slot, harness, exec, toolRegistry, recipe, finalOnly,
    verifyMode, verifyReadback, compactAboveBytes, onExecOutput, hooks,
    stream, parallelReads, preserveReasoning, writeFile, deleteFile, glob, lineReads,
    optionalPatchDigest, multiTool, recoverableErrors, allowCreate, compactHistory, maxRepairRounds,
    enhancedTools, compactLarge, concisePrompt, promptCache, repoMap, syncMode,
    pricing, modelCalls: maxModelCalls, maxOutputTokens, wallSeconds: maxWallSeconds, rateLimitRetries
  }
  return {
    id,
    allowedRepositories: allowedRepositories ? new Set(allowedRepositories) : null,
    materialize(spec) {
      if (!spec || typeof spec !== 'object' || spec.template !== id) return null
      const repo = spec.source?.repository
      if (this.allowedRepositories && !this.allowedRepositories.has(repo)) return null
      const files = spec.source?.files
      const writable = spec.policy?.allowedPaths
      const task = spec.task?.text
      const runRecipe = defaults.recipe ?? spec.verification?.command
      if (!files || !writable || !task || !runRecipe) return null
      const requestedCalls = spec.limits?.modelCalls ?? defaults.modelCalls
      const requestedWall = spec.limits?.wallSeconds ?? defaults.wallSeconds
      if (requestedCalls > maxModelCalls || requestedWall > maxWallSeconds) return null
      return registerRoute({
        ...defaults,
        repository: repo,
        commit: spec.source?.commit,
        files,
        writable,
        task,
        recipe: runRecipe,
        model: spec.model?.id ?? defaults.model,
        modelCalls: requestedCalls,
        wallSeconds: requestedWall
      })
    }
  }
}

// Hunk-based unified diff supporting edits, created files, deleted files,
// empty files, Unicode, and missing trailing newlines.
export function exportChanges(base, files) {
  return exportUnifiedDiff(base, files)
}
