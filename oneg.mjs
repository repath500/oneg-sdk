import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { launch } from './host/launch.mjs'
import { createProvider } from './providers/index.mjs'
import { createSandboxDriver, parseSandboxShorthand } from './sandboxes/index.mjs'

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.turbo', '.cache'])

const PROVIDER_ENV_MAP = Object.freeze({
  openrouter: ['OPENROUTER_API_KEY'],
  'openai-direct': ['OPENAI_API_KEY'],
  'openai-responses': ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
  'vercel-gateway': ['AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN'],
  'openai-compatible': ['OPENAI_COMPATIBLE_API_KEY'],
  groq: ['GROQ_API_KEY'],
  together: ['TOGETHER_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  xai: ['XAI_API_KEY'],
  fireworks: ['FIREWORKS_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  cerebras: ['CEREBRAS_API_KEY'],
  ollama: ['OLLAMA_API_KEY'],
  lmstudio: ['LMSTUDIO_API_KEY']
})

const NO_KEY_PROVIDERS = new Set(['ollama', 'lmstudio'])

const AUTO_PROVIDER_ORDER = [
  'openrouter', 'anthropic', 'openai-responses', 'openai-direct', 'google',
  'groq', 'deepseek', 'together', 'xai', 'fireworks', 'mistral', 'cerebras',
  'vercel-gateway', 'openai-compatible'
]

const AUTO_SANDBOX_ORDER = ['boat', 'vercel', 'e2b', 'daytona', 'fly', 'modal', 'docker']

const KNOWN_PROVIDER_PREFIXES = new Set([
  ...Object.keys(PROVIDER_ENV_MAP),
  'openai'
])

function splitCommand(cmd) {
  if (Array.isArray(cmd)) return cmd.map(String)
  if (typeof cmd !== 'string' || !cmd.trim()) return ['true']
  // Simple quote-aware argv splitter (no shell execution).
  const out = []
  let cur = ''
  let quote = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = '' }
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out.length ? out : ['true']
}

function readDirectoryFiles(dirPath, { maxFiles = 200, maxTotalBytes = 3 * 1024 * 1024 } = {}) {
  const root = path.resolve(dirPath)
  const files = {}
  let count = 0
  let totalBytes = 0

  function walk(absDir, relPrefix) {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (count >= maxFiles) return
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(path.join(absDir, entry.name), relPrefix ? `${relPrefix}/${entry.name}` : entry.name)
        continue
      }
      if (!entry.isFile()) continue
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      const abs = path.join(absDir, entry.name)
      const st = statSync(abs)
      if (st.size > 1024 * 1024 || totalBytes + st.size > maxTotalBytes) continue
      const buf = readFileSync(abs)
      if (buf.includes(0)) continue // skip binary files
      const text = buf.toString('utf8')
      if (!text.isWellFormed()) continue
      files[rel] = text
      count += 1
      totalBytes += st.size
    }
  }

  walk(root, '')
  return files
}

function firstEnv(env, keys) {
  for (const k of keys) {
    const v = env?.[k]?.trim()
    if (v) return v
  }
  return undefined
}

/**
 * Parse compact model strings like:
 * - "openrouter/tencent/hy4.1-flash" -> { providerId: "openrouter", model: "tencent/hy4.1-flash", upstream: "tencent" }
 * - "anthropic/claude-sonnet-4-6"    -> { providerId: "anthropic", model: "claude-sonnet-4-6" }
 * - "groq/llama-3.3-70b-versatile"   -> { providerId: "groq", model: "llama-3.3-70b-versatile" }
 * - "openai/gpt-4.1-mini"            -> { providerId: "openai-responses", model: "gpt-4.1-mini" }
 */
export function parseModelString(spec) {
  if (typeof spec !== 'string' || !spec.trim()) {
    throw new TypeError('model must be a non-empty string')
  }
  const trimmed = spec.trim()
  const slash = trimmed.indexOf('/')
  if (slash <= 0) return { providerId: undefined, model: trimmed }
  const prefix = trimmed.slice(0, slash)
  const rest = trimmed.slice(slash + 1)
  if (!KNOWN_PROVIDER_PREFIXES.has(prefix) || !rest) {
    return { providerId: undefined, model: trimmed }
  }
  if (prefix === 'openai') {
    return { providerId: 'openai-responses', model: rest }
  }
  if (prefix === 'openrouter') {
    const subSlash = rest.indexOf('/')
    const upstream = subSlash > 0 ? rest.slice(0, subSlash) : undefined
    return { providerId: 'openrouter', model: rest, ...(upstream ? { upstream } : {}) }
  }
  return { providerId: prefix, model: rest }
}

/**
 * Parse compact sandbox strings like "boat:small", "vercel:medium", "daytona:large", "docker".
 */
export function parseSandboxString(spec) {
  if (typeof spec !== 'string' || !spec.trim()) return { id: 'auto' }
  const trimmed = spec.trim()
  if (trimmed === 'auto' || trimmed.startsWith('auto:')) {
    const [, rawTier] = trimmed.split(':')
    return { id: 'auto', ...(rawTier ? { tier: rawTier } : {}) }
  }
  try {
    const parsed = parseSandboxShorthand(trimmed)
    return { id: parsed.id, ...(parsed.tier ? { tier: parsed.tier } : {}) }
  } catch {
    const [rawId, rawTier] = trimmed.split(':')
    return { id: rawId || 'auto', ...(rawTier ? { tier: rawTier } : {}) }
  }
}

function resolveProviderOption(providerInput, parsedModel, env) {
  if (typeof providerInput?.complete === 'function') return providerInput
  let id = typeof providerInput === 'string' ? providerInput : providerInput?.id ?? parsedModel.providerId
  if (!id || id === 'auto') {
    id = AUTO_PROVIDER_ORDER.find(candidate => Boolean(firstEnv(env, PROVIDER_ENV_MAP[candidate] ?? [])))
    if (!id) {
      throw new Error('No model provider API key found in env. Pass provider or set OPENROUTER_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY / GROQ_API_KEY / etc.')
    }
  }
  const base = typeof providerInput === 'object' && providerInput ? { ...providerInput, id } : { id }
  if (id === 'openrouter' && !base.upstream && parsedModel.upstream) {
    base.upstream = parsedModel.upstream
  }
  if (!base.apiKey && !NO_KEY_PROVIDERS.has(id)) {
    const key = firstEnv(env, PROVIDER_ENV_MAP[id] ?? [])
    if (!key) throw new Error(`Missing API key in environment for provider '${id}'`)
    base.apiKey = key
  }
  if (id === 'openai-compatible' && !base.baseUrl && env?.OPENAI_BASE_URL) {
    base.baseUrl = env.OPENAI_BASE_URL.trim()
  }
  return createProvider(base)
}

function resolveSandboxOption(sandboxInput, tierInput, specInput, env) {
  if (typeof sandboxInput?.create === 'function') return sandboxInput
  const parsed = typeof sandboxInput === 'string' ? parseSandboxString(sandboxInput) : sandboxInput ?? { id: 'auto' }
  let id = parsed.id
  const tier = tierInput ?? parsed.tier
  const spec = specInput ?? parsed.spec

  if (!id || id === 'auto') {
    id = AUTO_SANDBOX_ORDER.find(candidate => {
      if (candidate === 'boat') return Boolean(env?.BOAT_API_KEY?.trim())
      if (candidate === 'vercel') return Boolean((env?.VERCEL_TOKEN || env?.VERCEL_OIDC_TOKEN)?.trim() && env?.VERCEL_PROJECT_ID?.trim())
      if (candidate === 'e2b') return Boolean(env?.E2B_API_KEY?.trim())
      if (candidate === 'daytona') return Boolean(env?.DAYTONA_API_KEY?.trim())
      if (candidate === 'fly') return Boolean(env?.FLY_API_TOKEN?.trim() && env?.FLY_APP_NAME?.trim())
      if (candidate === 'modal') return Boolean(env?.MODAL_TOKEN_ID?.trim() && env?.MODAL_TOKEN_SECRET?.trim() && env?.MODAL_BASE_URL?.trim())
      if (candidate === 'docker') return true
      return false
    }) ?? 'docker'
  }

  const base = typeof parsed === 'object' ? { ...parsed, id } : { id }
  if (!base.credentials) {
    if (id === 'boat') {
      const apiKey = env?.BOAT_API_KEY?.trim()
      if (!apiKey) throw new Error('Missing BOAT_API_KEY in environment')
      base.credentials = { apiKey, ...(env?.BOAT_BASE_URL ? { baseUrl: env.BOAT_BASE_URL.trim() } : {}) }
    } else if (id === 'vercel') {
      const token = (env?.VERCEL_TOKEN || env?.VERCEL_OIDC_TOKEN)?.trim()
      const projectId = env?.VERCEL_PROJECT_ID?.trim()
      const teamId = env?.VERCEL_TEAM_ID?.trim()
      if (!token || !projectId) throw new Error('Missing VERCEL_TOKEN/VERCEL_OIDC_TOKEN and VERCEL_PROJECT_ID in environment')
      base.credentials = { token, projectId, ...(teamId ? { teamId } : {}) }
    } else if (id === 'e2b') {
      const apiKey = env?.E2B_API_KEY?.trim()
      if (!apiKey) throw new Error('Missing E2B_API_KEY in environment')
      base.credentials = { apiKey }
    } else if (id === 'daytona') {
      const apiKey = env?.DAYTONA_API_KEY?.trim()
      if (!apiKey) throw new Error('Missing DAYTONA_API_KEY in environment')
      base.credentials = { apiKey, ...(env?.DAYTONA_BASE_URL ? { baseUrl: env.DAYTONA_BASE_URL.trim() } : {}) }
    } else if (id === 'fly') {
      const apiToken = env?.FLY_API_TOKEN?.trim()
      const appName = env?.FLY_APP_NAME?.trim()
      if (!apiToken || !appName) throw new Error('Missing FLY_API_TOKEN and FLY_APP_NAME in environment')
      base.credentials = { apiToken, appName, ...(env?.FLY_BASE_URL ? { baseUrl: env.FLY_BASE_URL.trim() } : {}) }
    } else if (id === 'modal') {
      const tokenId = env?.MODAL_TOKEN_ID?.trim()
      const tokenSecret = env?.MODAL_TOKEN_SECRET?.trim()
      const baseUrl = env?.MODAL_BASE_URL?.trim()
      if (!tokenId || !tokenSecret || !baseUrl) throw new Error('Missing MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_BASE_URL in environment')
      base.credentials = { tokenId, tokenSecret, baseUrl }
    }
  }

  return createSandboxDriver({
    ...base,
    ...(tier !== undefined ? { tier } : {}),
    ...(spec !== undefined ? { spec } : {})
  })
}

function normalizeGitHubOption(github, env) {
  if (!github) return undefined
  if (typeof github === 'string') {
    const write = github.endsWith(':write')
    const repo = write ? github.slice(0, -6) : github
    const token = (env?.GITHUB_TOKEN || env?.GH_TOKEN)?.trim()
    if (!token) throw new Error('GitHub shorthand requires GITHUB_TOKEN or GH_TOKEN in environment')
    return { token, allowedRepos: [repo], allowWrite: write }
  }
  if (Array.isArray(github)) {
    const token = (env?.GITHUB_TOKEN || env?.GH_TOKEN)?.trim()
    if (!token) throw new Error('GitHub shorthand requires GITHUB_TOKEN or GH_TOKEN in environment')
    return { token, allowedRepos: github, allowWrite: false }
  }
  return github
}

function normalizeBudgetPricing(budget, pricing) {
  if (pricing) return pricing
  if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) return undefined
  const inferenceMicrosUSD = Math.max(1_000, Math.round(budget * 1_000_000))
  // Realistic default price card for USD budget caps when caller doesn't pass exact vendor rates.
  return {
    inputMicrosPerMillion: 150_000,
    outputMicrosPerMillion: 600_000,
    maxInputTokens: 32_768,
    inferenceMicrosUSD
  }
}

/**
 * Clean, zero-boilerplate entry point to run a verified cloud coding agent in one call.
 * Handles auto provider/sandbox env wiring, directory/git loading, pre-warmed sandboxes,
 * and automatic resource cleanup.
 */
export async function oneg(task, options = {}) {
  const {
    files: rawFiles,
    dir,
    git,
    writable,
    model: rawModel = process.env.ONEG_MODEL ?? process.env.TURNKEEP_MODEL,
    provider: rawProvider,
    sandbox: rawSandbox = process.env.ONEG_SANDBOX ?? process.env.TURNKEEP_SANDBOX ?? 'auto',
    tier,
    spec,
    test: testCmd,
    verify: rawVerify,
    exec: rawExec,
    github: rawGithub,
    mcp: mcpServers,
    tools,
    budget,
    pricing: rawPricing,
    maxCalls = 24,
    maxRepairRounds = 1,
    wallSeconds = 300,
    prewarm = true,
    multiTool = true,
    allowCreate = true,
    database = ':memory:',
    onDelta,
    signal,
    env = process.env,
    harness,
    launchFn = launch
  } = options

  if (!task || typeof task !== 'string') throw new TypeError('oneg(task, options) requires a task string')
  if (!rawModel) throw new TypeError('oneg() requires options.model (or ONEG_MODEL env var)')

  const parsedModel = parseModelString(rawModel)
  const provider = resolveProviderOption(rawProvider, parsedModel, env)
  const sandbox = resolveSandboxOption(rawSandbox, tier, spec, env)

  const files = rawFiles ?? (dir ? readDirectoryFiles(dir) : undefined)
  const normalizedGit =
    typeof git === 'string' ? { cwd: path.resolve(git), commit: 'HEAD' } : git

  const verifyArgv = rawVerify ?? (testCmd ? splitCommand(testCmd) : ['true'])
  const verifyBin = Array.isArray(verifyArgv) ? verifyArgv[0] : verifyArgv?.cmd
  const execPolicy =
    rawExec !== undefined
      ? rawExec
      : verifyBin && verifyBin !== 'true' && /^[A-Za-z0-9._-]{1,64}$/.test(verifyBin)
        ? { allow: [verifyBin] }
        : undefined

  const github = normalizeGitHubOption(rawGithub, env)
  const pricing = normalizeBudgetPricing(budget, rawPricing)
  const startedAt = performance.now()

  const job = await launchFn({
    task,
    ...(files ? { files } : {}),
    ...(normalizedGit ? { git: normalizedGit } : {}),
    ...(writable ? { writable } : {}),
    model: parsedModel.model,
    provider,
    sandbox,
    verify: verifyArgv,
    ...(execPolicy ? { exec: execPolicy } : {}),
    ...(github ? { github } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(tools ? { tools } : {}),
    ...(harness ? { harness } : {}),
    ...(pricing ? { pricing } : {}),
    modelCalls: maxCalls,
    maxRepairRounds,
    wallSeconds,
    prewarmSandbox: prewarm && Boolean(execPolicy),
    multiTool,
    allowCreate,
    database,
    onDelta,
    signal
  })

  try {
    const result = await job.wait()
    const durationMs = Math.round(performance.now() - startedAt)
    const costUSD =
      typeof result.usage?.inferenceMicrosUSD === 'number'
        ? Number((result.usage.inferenceMicrosUSD / 1_000_000).toFixed(6))
        : null
    return {
      ok: result.outcome === 'succeeded',
      runId: result.runId,
      outcome: result.outcome,
      reason: result.reason,
      verified: result.verification?.status === 'passed',
      verification: result.verification,
      patch: result.patch,
      usage: result.usage,
      costUSD,
      cleanup: result.cleanup,
      durationMs,
      provider: provider.id,
      sandbox: sandbox.id,
      model: parsedModel.model,
      raw: result
    }
  } finally {
    await job.close()
  }
}

/**
 * Create a reusable, pre-configured ONeg agent launcher.
 * Example: `const coder = oneg.agent({ model: 'groq/llama-3.3-70b-versatile', sandbox: 'boat:small' })`
 */
oneg.agent = function createAgent(defaults = {}) {
  return Object.freeze({
    defaults: Object.freeze({ ...defaults }),
    run(task, overrides = {}) {
      return oneg(task, { ...defaults, ...overrides })
    },
    parallel(tasks, opts = {}) {
      return oneg.parallel(tasks, { ...defaults, ...opts })
    }
  })
}

/**
 * Fan out multiple isolated cloud coding agents in parallel with bounded concurrency.
 */
oneg.parallel = async function runParallel(tasks, options = {}) {
  if (!Array.isArray(tasks)) throw new TypeError('oneg.parallel(tasks, options) requires an array of tasks')
  const { concurrency = 4, ...shared } = options
  const limit = Math.max(1, Math.min(32, Math.floor(concurrency)))
  const results = new Array(tasks.length)
  let nextIndex = 0

  async function worker() {
    while (nextIndex < tasks.length) {
      const idx = nextIndex++
      const item = tasks[idx]
      const taskText = typeof item === 'string' ? item : item.task
      const itemOpts = typeof item === 'string' ? {} : item
      try {
        results[idx] = await oneg(taskText, { ...shared, ...itemOpts })
      } catch (err) {
        results[idx] = { ok: false, outcome: 'error', reason: err?.message ?? String(err), error: err }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()))
  return results
}

export default oneg
