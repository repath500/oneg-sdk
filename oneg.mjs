import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { launch } from './host/launch.mjs'
import { readableFiles, skippedMatcher } from './host/local-files.mjs'
import { cacheReport } from './host/meter.mjs'
import { preparePullRequest } from './host/pull-request.mjs'
import { readStoredRun } from './host/store.mjs'
import { createDelegateTool, validateSubagents } from './host/subagents.mjs'
import { isSnapshotPath } from './host/workspace.mjs'
import { readSkillFiles, splitSkillFiles } from './host/skills.mjs'
import { createProvider, createProviderRouter } from './providers/index.mjs'
import { autoSandboxes } from './sandboxes/auto.mjs'
import { createSandboxDriver, createSandboxPool, parseSandboxShorthand } from './sandboxes/index.mjs'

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

const KNOWN_PROVIDER_PREFIXES = new Set([
  ...Object.keys(PROVIDER_ENV_MAP),
  'openai'
])

function globToRegExp(pattern) {
  let out = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += '\\' + ch
    } else {
      out += ch
    }
  }
  return new RegExp(out + '$')
}

function compileGlobs(patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return null
  return patterns.map(p => globToRegExp(String(p)))
}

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

/** Enough to say what is missing without walking a huge folder to its end. */
const MAX_SKIPPED = 1000

/**
 * The text files of a folder. In a Git repository, ignored files are left out, and
 * untracked secrets always are. onSkip gets each of them, and 'name/' for a folder.
 */
export function readDirectoryFiles(dirPath, { maxFiles = 500, maxTotalBytes = 4 * 1024 * 1024, include, exclude, onSkip } = {}) {
  const root = path.resolve(dirPath)
  const includeRe = compileGlobs(include)
  const excludeRe = compileGlobs(exclude)
  const readable = readableFiles(root)
  const files = {}
  let count = 0
  let totalBytes = 0
  let skipped = 0
  const skip = rel => { skipped += 1; onSkip?.(rel) }

  function walk(absDir, relPrefix) {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (count >= maxFiles && (!onSkip || skipped >= MAX_SKIPPED)) return
      if (entry.isSymbolicLink()) continue
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if (excludeRe && excludeRe.some(re => re.test(rel) || re.test(rel + '/'))) continue
        if (!readable.folder(rel)) { skip(rel + '/'); continue }
        walk(path.join(absDir, entry.name), rel)
        continue
      }
      if (!entry.isFile()) continue
      if (includeRe && !includeRe.some(re => re.test(rel))) continue
      if (excludeRe && excludeRe.some(re => re.test(rel))) continue
      if (count >= maxFiles || !readable.file(rel)) { skip(rel); continue }
      const abs = path.join(absDir, entry.name)
      const st = statSync(abs)
      if (st.size > 1024 * 1024 || totalBytes + st.size > maxTotalBytes) { skip(rel); continue }
      const buf = readFileSync(abs)
      const text = buf.toString('utf8')
      // Binary files, and text in another encoding, which would not survive a write.
      if (buf.includes(0) || !buf.equals(Buffer.from(text))) { skip(rel); continue }
      files[rel] = text
      count += 1
      totalBytes += st.size
    }
  }

  walk(root, '')
  return files
}

function diffFileSets(before = {}, after = {}) {
  const changed = []
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const k of [...keys].sort()) {
    const inBefore = Object.hasOwn(before, k)
    const inAfter = Object.hasOwn(after, k)
    if (!inBefore && inAfter) changed.push(k)
    else if (inBefore && !inAfter) changed.push(k)
    else if (before[k] !== after[k]) changed.push(k)
  }
  return changed
}

// Refuses a path that leaves the folder, also through a link, before anything is written.
function resolveTarget(rootReal, rel) {
  let current = rootReal
  for (const part of rel.split('/')) {
    current = path.join(current, part)
    let stat
    try { stat = lstatSync(current) } catch (error) {
      if (error?.code === 'ENOENT') break
      throw error
    }
    if (stat.isSymbolicLink()) throw new Error(`Refusing to write through the symbolic link at '${rel}'`)
  }
  return path.join(rootReal, rel)
}

function applyFileChanges(targetDir, before = {}, after = {}, { unseen = [], binary = [] } = {}) {
  if (!targetDir || typeof targetDir !== 'string') {
    throw new TypeError('apply(targetDir) requires a target directory path')
  }
  const rootReal = realpathSync(path.resolve(targetDir))
  const written = []
  const deleted = []
  const changed = diffFileSets(before, after)

  const wasSkipped = skippedMatcher(unseen)
  const targets = changed.map(rel => {
    if (!rel || path.isAbsolute(rel) || rel.split('/').some(seg => !seg || seg === '.' || seg === '..')) {
      throw new Error(`Unsafe relative path '${rel}'`)
    }
    const dest = resolveTarget(rootReal, rel)
    if (wasSkipped(rel) && !Object.hasOwn(before, rel) && existsSync(dest)) {
      throw new Error(`'${rel}' exists but was not loaded, so the agent did not see what it would replace`)
    }
    return [rel, dest]
  })

  for (const [rel, dest] of targets) {
    if (Object.hasOwn(after, rel)) {
      mkdirSync(path.dirname(dest), { recursive: true })
      writeFileSync(dest, after[rel], 'utf8')
      written.push(rel)
    } else {
      rmSync(dest, { force: true })
      deleted.push(rel)
    }
  }
  // Their content is only in the patch.
  if (binary.length) return { written, deleted, skipped: [...binary] }
  return { written, deleted }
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
 * parseModelString() for a provider that is given separately. OpenRouter and gateways
 * name models vendor/model, so 'anthropic/claude' on OpenRouter keeps its prefix.
 */
export function parseModelFor(spec, provider) {
  const parsed = parseModelString(spec)
  const id = typeof provider === 'string' ? provider : provider?.id
  const other = parsed.providerId && KNOWN_PROVIDER_PREFIXES.has(id) && id !== parsed.providerId &&
    !(id.startsWith('openai') && parsed.providerId.startsWith('openai'))
  if (!other) {
    if (id === 'openrouter' && !parsed.providerId && parsed.model.includes('/')) return { ...parsed, upstream: parsed.model.split('/')[0] }
    return parsed
  }
  const model = spec.trim()
  return { providerId: id, model, ...(id === 'openrouter' && { upstream: model.split('/')[0] }) }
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

export function resolveProviderOption(providerInput, parsedModel = {}, env = process.env) {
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

export function resolveSandboxOption(sandboxInput, tierInput, specInput, env = process.env) {
  if (typeof sandboxInput?.create === 'function') return sandboxInput
  const parsed = typeof sandboxInput === 'string' ? parseSandboxString(sandboxInput) : sandboxInput ?? { id: 'auto' }
  let id = parsed.id
  const tier = tierInput ?? parsed.tier
  const spec = specInput ?? parsed.spec

  if (!id || id === 'auto') {
    id = autoSandboxes(env)[0]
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
  if (pricing) {
    if (!(Number.isFinite(budget) && budget > 0)) return pricing
    // Both given: the lower limit holds.
    const limit = Math.max(1, Math.round(budget * 1e6))
    return { ...pricing, inferenceMicrosUSD: Math.min(pricing.inferenceMicrosUSD ?? limit, limit) }
  }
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

/** How deep in a chain of delegated runs this one is. Callers cannot set it by accident. */
const DEPTH = Symbol('oneg.depth')

function buildLaunchSpec(task, options = {}) {
  const {
    files: rawFiles,
    dir,
    include,
    exclude,
    git,
    writable,
    model: rawModel = process.env.ONEG_MODEL ?? process.env.TURNKEEP_MODEL,
    provider: rawProvider,
    sandbox: rawSandbox = process.env.ONEG_SANDBOX ?? process.env.TURNKEEP_SANDBOX ?? 'auto',
    tier,
    spec,
    test: testCmd,
    verify: rawVerify,
    verifyMode: rawVerifyMode,
    verifyReadback = false,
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
    deleteFile = true,
    compactAboveBytes = 32 * 1024,
    database = ':memory:',
    synchronous,
    idempotencyKey,
    onDelta,
    onExecOutput,
    signal,
    env = process.env,
    harness,
    readOnly = false,
    schema,
    hooks,
    telemetry,
    subagents,
    maxDepth = 2,
    repo,
    ref,
    repoToken,
    gitBaseUrl,
    workspaceSource,
    workspaceMode = repo !== undefined || workspaceSource ? 'sandbox' : 'snapshot',
    maxWorkspaceBytes,
    maxWorkspaceFiles,
    enhancedTools = true,
    compactLarge = true,
    concisePrompt = true,
    promptCache = true,
    repoMap = true,
    skills = 'auto',
    skillFiles: rawSkillFiles,
    syncMode = 'delta',
    maxOutputTokens,
    fork,
    launchFn = launch
  } = options

  if (!task || typeof task !== 'string') throw new TypeError('oneg(task, options) requires a task string')
  if (!rawModel) throw new TypeError('oneg() requires options.model (or ONEG_MODEL env var)')

  const parsedModel = parseModelFor(rawModel, rawProvider)
  const inSandbox = workspaceMode === 'sandbox'
  if (inSandbox && (include || exclude)) throw new TypeError("include and exclude have no effect with workspaceMode 'sandbox'")
  if (readOnly && rawExec) throw new TypeError('readOnly excludes exec')
  if (readOnly && (testCmd || rawVerify)) throw new TypeError('A readOnly run changes nothing, so there is nothing to test or verify')
  const provider = resolveProviderOption(rawProvider, parsedModel, env)
  const sandbox = resolveSandboxOption(rawSandbox, tier, spec, env)

  // A snapshot refuses some names, such as .github/x or app/[id]/page.tsx. The run
  // goes on without those files and names them in skippedFiles.
  const skippedFiles = []
  let files = rawFiles
  if (!files && dir && !inSandbox) {
    const loaded = readDirectoryFiles(dir, { include, exclude, onSkip: rel => skippedFiles.push(rel) })
    files = {}
    for (const [rel, text] of Object.entries(loaded)) {
      if (isSnapshotPath(rel)) files[rel] = text
      else skippedFiles.push(rel)
    }
  }
  // A snapshot also refuses .claude/skills and its like, so they travel beside the files.
  // Taken out here, so that subagents get them too and no result counts them as files.
  let skillFiles
  if (skills && !harness && !inSandbox) {
    const given = files && splitSkillFiles(files)
    files = given?.files
    skillFiles = {
      ...(dir && readSkillFiles(dir, { skip: rel => compileGlobs(exclude)?.some(re => re.test(rel)) })),
      ...given?.skillFiles,
      ...rawSkillFiles
    }
  }
  const normalizedGit =
    typeof git === 'string' ? { cwd: path.resolve(git), commit: 'HEAD' } : git

  const hasVerifyCommand = rawVerify !== undefined && rawVerify !== false || Boolean(testCmd)
  const verifyArgv =
    rawVerify === false
      ? ['true']
      : rawVerify ?? (testCmd ? splitCommand(testCmd) : ['true'])
  const verifyBin = Array.isArray(verifyArgv) ? verifyArgv[0] : verifyArgv?.cmd
  const execPolicy =
    rawExec !== undefined
      ? rawExec
      : hasVerifyCommand && verifyBin && verifyBin !== 'true' && /^[A-Za-z0-9._-]{1,64}$/.test(verifyBin)
        ? { allow: [verifyBin] }
        : undefined

  // Verification defaults:
  // - No test/verify requested -> 'none' (0 wasted VMs!)
  // - test/verify -> 'fresh', because the agent's commands could have changed anything in the
  //   dev VM, including the test runner. 'reuse' saves that VM for a caller who accepts this.
  const verifyMode = rawVerifyMode ?? (hasVerifyCommand ? 'fresh' : 'none')

  const github = normalizeGitHubOption(rawGithub, env)
  if (github && readOnly) github.allowWrite = false
  const pricing = normalizeBudgetPricing(budget, rawPricing)

  const depth = options[DEPTH] ?? 0
  let delegate
  if (subagents) {
    validateSubagents(subagents, maxDepth)
    if (harness) throw new TypeError('An external harness has no support for subagents')
    // A run at the last level keeps the setting but gets no tool for it.
    if (depth < maxDepth) {
      delegate = createDelegateTool({
        subagents, budgeted: !!pricing, inSandbox,
        runChild: (childTask, child) => oneg(childTask, {
          // A child without a model of its own uses the parent's, at the parent's price.
          ...(!child.model && { model: rawModel, provider, ...(rawPricing && { pricing: rawPricing }) }),
          sandbox, env, hooks, telemetry, launchFn,
          ...(skillFiles && { skillFiles }),
          ...child,
          readOnly: readOnly || !!child.readOnly,
          subagents: child.subagents === true ? subagents : child.subagents || undefined,
          maxDepth, [DEPTH]: depth + 1
        })
      })
    }
  }
  // The token of the environment is for github.com. Another host needs its own.
  const token = repoToken ?? (repo !== undefined && !gitBaseUrl ? firstEnv(env, ['GITHUB_TOKEN', 'GH_TOKEN']) : undefined)

  return {
    launchFn,
    provider,
    sandbox,
    parsedModel,
    initialFiles: files,
    dir,
    pricing,
    skippedFiles,
    launchOptions: {
      task,
      ...(files && !workspaceSource ? { files } : {}),
      ...(inSandbox && {
        workspaceMode,
        ...(workspaceSource && { workspaceSource }),
        ...(repo !== undefined && { repo }),
        ...(ref !== undefined && { ref }),
        ...(token !== undefined && { repoToken: token }),
        ...(gitBaseUrl !== undefined && { gitBaseUrl }),
        ...(dir !== undefined && !files && repo === undefined && !workspaceSource && !normalizedGit && { dir }),
        ...(maxWorkspaceBytes !== undefined && { maxWorkspaceBytes }),
        ...(maxWorkspaceFiles !== undefined && { maxWorkspaceFiles })
      }),
      ...(normalizedGit ? { git: normalizedGit } : {}),
      ...(writable ? { writable } : {}),
      model: parsedModel.model,
      provider,
      sandbox,
      verify: verifyArgv,
      verifyMode,
      verifyReadback,
      ...(execPolicy ? { exec: execPolicy } : {}),
      ...(github ? { github } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      ...(tools || delegate ? { tools: [...tools ?? [], ...delegate ? [delegate] : []] } : {}),
      ...(harness ? { harness } : {}),
      ...(readOnly && { readOnly }),
      ...(schema && { schema }),
      ...(hooks && { hooks }),
      ...(telemetry && { telemetry }),
      ...(synchronous && { synchronous }),
      ...(idempotencyKey && { idempotencyKey }),
      ...(maxOutputTokens && { maxOutputTokens }),
      ...(fork && { fork }),
      enhancedTools, compactLarge, concisePrompt, promptCache, repoMap, skills: !harness && skills, syncMode,
      ...(skillFiles && Object.keys(skillFiles).length > 0 && { skillFiles }),
      ...(pricing ? { pricing } : {}),
      modelCalls: maxCalls,
      maxRepairRounds: verifyMode === 'none' ? 0 : maxRepairRounds,
      wallSeconds,
      prewarmSandbox: prewarm && !readOnly && (inSandbox || Boolean(execPolicy) || verifyMode === 'reuse'),
      multiTool,
      allowCreate,
      deleteFile,
      compactAboveBytes,
      database,
      onDelta,
      ...(onExecOutput ? { onExecOutput } : {}),
      signal
    }
  }
}

function formatOnegResult(result, { job, initialFiles, dir, provider, sandbox, parsedModel, pricing, skippedFiles, startedAt }) {
  const durationMs = Math.round(performance.now() - startedAt)
  const { inferenceMicrosUSD, delegatedMicrosUSD = 0 } = result.usage ?? {}
  const costUSD =
    typeof inferenceMicrosUSD === 'number'
      ? Number(((inferenceMicrosUSD + delegatedMicrosUSD) / 1_000_000).toFixed(6))
      : null
  const finalFiles = job.files?.() ?? {}
  const baseFiles = job.baseFiles?.() ?? initialFiles ?? {}
  const { workspace } = result
  const skipped = job.workspace?.skippedFiles ?? skippedFiles
  return {
    ok: result.outcome === 'succeeded',
    runId: result.runId,
    outcome: result.outcome,
    reason: result.reason,
    ...(result.summary !== undefined && { summary: result.summary }),
    ...(result.data !== undefined && { data: result.data }),
    verified: result.verification?.status === 'passed',
    verification: result.verification,
    patch: result.patch,
    files: finalFiles,
    changedFiles: workspace?.changedFiles ?? diffFileSets(baseFiles, finalFiles),
    skippedFiles: [...skipped],
    apply(targetDir = dir) {
      return applyFileChanges(targetDir, baseFiles, finalFiles, { unseen: skipped, binary: workspace?.binaryFiles })
    },
    usage: result.usage,
    costUSD,
    ...cacheReport(result.usage, pricing),
    cleanup: result.cleanup,
    durationMs,
    provider: provider.id,
    sandbox: sandbox.id,
    model: parsedModel.model,
    raw: result
  }
}

/**
 * Clean, zero-boilerplate entry point to run a fast, efficient cloud coding agent in one call.
 * Skips wasted verification VMs when no test/verify command is requested, reuses pre-warmed
 * dev VMs for fast verification, supports live event/tool/exec streaming, and can apply edits
 * straight back to disk via `res.apply()` or `apply: true`.
 */
export async function oneg(task, options = {}) {
  return (await runOneg(task, options)).result
}

// Also gives the files as they were, for a pull request.
async function runOneg(task, options) {
  const startedAt = performance.now()
  const { onTool, onEvent, apply = false } = options
  const ctx = buildLaunchSpec(task, options)
  const job = await ctx.launchFn(ctx.launchOptions)

  let unsub = null
  if ((onTool || onEvent) && typeof job.host?.subscribe === 'function') {
    unsub = job.host.subscribe(job.id, evt => {
      if (onEvent) { try { onEvent(evt) } catch {} }
      if (onTool && (evt.kind === 'tool.started' || evt.kind === 'tool.finished' || evt.kind === 'tool.rejected')) {
        try { onTool(evt) } catch {}
      }
    })
  }

  try {
    const result = await job.wait()
    const formatted = formatOnegResult(result, { ...ctx, job, startedAt })
    if (apply && formatted.ok && ctx.dir) {
      formatted.apply(ctx.dir)
    }
    return { result: formatted, baseFiles: job.baseFiles?.() ?? {}, source: job.workspace }
  } finally {
    unsub?.()
    await job.close()
  }
}

/**
 * Stream live events (token deltas, tool calls, journal commits) from a cloud agent run,
 * ending with `{ kind: 'oneg.result', result }`. Automatically cleans up on exit or break.
 */
oneg.stream = async function* streamOneg(task, options = {}) {
  const startedAt = performance.now()
  const ctx = buildLaunchSpec(task, options)
  const job = await ctx.launchFn(ctx.launchOptions)
  try {
    for await (const evt of job.stream()) {
      yield evt
    }
    const result = await job.wait()
    const formatted = formatOnegResult(result, { ...ctx, job, startedAt })
    if (options.apply && formatted.ok && ctx.dir) {
      formatted.apply(ctx.dir)
    }
    yield { kind: 'oneg.result', result: formatted }
  } finally {
    await job.close()
  }
}

/**
 * Start again from any point of an earlier run, with the same files and conversation.
 * Another model, provider or sandbox may continue it, and a hint can redirect it.
 * Example: `await oneg.fork(res.runId, { database: 'runs.db', atStep: 3, hint: 'Keep the old API.' })`
 */
oneg.fork = async function forkRun(runId, { database, atStep, atFactIndex, hint, ...options } = {}) {
  if (typeof runId !== 'string' || !runId) throw new TypeError('oneg.fork(runId, options) requires a run ID')
  if (typeof database !== 'string' || !database || database === ':memory:') {
    throw new TypeError('oneg.fork() requires the database file that holds the original run')
  }
  if (!existsSync(database)) throw new Error(`No database at '${database}'`)
  for (const name of ['files', 'git', 'repo', 'workspaceSource', 'workspaceMode', 'harness']) {
    if (options[name] !== undefined) throw new TypeError(`oneg.fork() continues from the original files and takes no ${name}`)
  }
  const stored = readStoredRun(database, runId)
  if (!stored?.engine) throw new Error(`No run '${runId}' that can be forked`)
  if (stored.workspace) throw new Error('A run whose files live in a sandbox cannot be forked')
  const { scope, engine, files } = stored
  const { allowedPaths, allowCreate = false } = scope.policy
  return oneg(scope.task.text, {
    // Another provider gets the model name as it is.
    model: KNOWN_PROVIDER_PREFIXES.has(engine.provider) && [undefined, engine.provider].includes(options.provider?.id ?? options.provider)
      ? `${engine.provider}/${engine.model}` : engine.model,
    sandbox: engine.sandbox,
    allowCreate,
    ...(allowedPaths.length ? { writable: allowedPaths } : { readOnly: true }),
    ...options,
    database, files, fork: { runId, atStep, atFactIndex, hint }
  })
}

/**
 * Run an agent on a GitHub repository and open a pull request with what it changed.
 * The token stays on this machine: neither the model nor the sandbox can see it.
 * Example: `await oneg.pr('Fix the flaky date test', { repo: 'owner/repo', test: 'npm test' })`
 */
oneg.pr = async function openPullRequest(task, options = {}) {
  const { repo, base, branch, title, draft = true, token, github, allowCiChanges, apiBaseUrl, fetch, ...rest } = options
  const { env = process.env, signal, readOnly, files, dir } = rest
  if (readOnly) throw new TypeError('oneg.pr() needs a run that may edit files')
  const pull = await preparePullRequest({
    repo, base, branch, title, draft, allowCiChanges, apiBaseUrl, fetch, signal,
    token: token ?? firstEnv(env, ['GITHUB_TOKEN', 'GH_TOKEN'])
  })
  const own = files === undefined && dir === undefined && rest.git === undefined
  const { result, baseFiles } = await runOneg(task, {
    ...rest,
    ...(github && { github }),
    // Exactly the commit that the pull request will build on.
    ...(own && { repo, ref: pull.baseSha, repoToken: rest.repoToken ?? (rest.gitBaseUrl ? undefined : pull.token) })
  })
  return { ...result, ...await pull.publish(task, result, baseFiles) }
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
    stream(task, overrides = {}) {
      return oneg.stream(task, { ...defaults, ...overrides })
    },
    fork(runId, overrides = {}) {
      return oneg.fork(runId, { ...defaults, ...overrides })
    },
    pr(task, overrides = {}) {
      return oneg.pr(task, { ...defaults, ...overrides })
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

/**
 * Create a warm sandbox pool (0 ms VM acquisition) from any sandbox shorthand or driver.
 * Example: `const pool = oneg.pool('boat:small', { minWarm: 2 })`
 */
oneg.pool = function createPool(sandboxInput, options = {}) {
  const { env = process.env, tier, spec, ...poolOptions } = options
  const driver = resolveSandboxOption(sandboxInput, tier, spec, env)
  return createSandboxPool(driver, poolOptions)
}

/**
 * Boot a persistent cloud sandbox session (run setup once, reuse across multiple agent runs).
 * Example: `const box = await oneg.sandbox('boat:small', { dir: './app', setup: 'npm ci' })`
 */
oneg.sandbox = async function openSandbox(sandboxInput, options = {}) {
  const { createSandboxSession } = await import('./session.mjs')
  return createSandboxSession({ sandbox: sandboxInput, ...options })
}

/**
 * Create a smart multi-provider failover / latency / cost router.
 * Example: `const router = oneg.router({ routes: [...], strategy: 'fastest' })`
 */
oneg.router = function createRouter(options) {
  return createProviderRouter(options)
}

export default oneg
