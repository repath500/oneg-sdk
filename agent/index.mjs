import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { createClient } from '../client/index.mjs'
import { launch } from '../host/launch.mjs'
import { createProvider } from '../providers/index.mjs'
import { validateSchema } from '../providers/json-schema.mjs'
import { oneg, parseModelFor, parseModelString } from '../oneg.mjs'
import { autoSandboxes, configuredSandboxes } from '../sandboxes/auto.mjs'
import {
  DEFAULT_SANDBOX_TIER,
  SANDBOX_TIERS,
  SUPPORTED_SANDBOX_DRIVERS,
  createSandboxDriver,
  getSandboxCatalog,
  resolveSandboxSpec,
  selectSandboxProvider
} from '../sandboxes/index.mjs'

export const SDK_VERSION = '0.4.0'

/** A setting of this SDK. TURNKEEP_ is the prefix it had before 0.4.0. */
export const settingFrom = (env, name) => env?.[`ONEG_${name}`]?.trim() || env?.[`TURNKEEP_${name}`]?.trim() || undefined

const PROVIDER_CATALOG = Object.freeze([
  {
    id: 'openrouter',
    envVars: ['OPENROUTER_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: true,
    notes: 'Routes 300+ models via OpenRouter Chat Completions API'
  },
  {
    id: 'openai-direct',
    envVars: ['OPENAI_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: true,
    notes: 'Direct OpenAI Chat Completions API'
  },
  {
    id: 'openai-responses',
    envVars: ['OPENAI_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: true,
    notes: 'OpenAI Responses API with native reasoning and tool calling'
  },
  {
    id: 'anthropic',
    envVars: ['ANTHROPIC_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: true,
    notes: 'Anthropic Messages API with prompt caching and extended thinking'
  },
  {
    id: 'google',
    envVars: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: false,
    notes: 'Google Gemini generateContent / streamGenerateContent API'
  },
  {
    id: 'vercel-gateway',
    envVars: ['AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN'],
    streaming: true,
    multiTool: true,
    promptCaching: true,
    notes: 'Vercel AI Gateway (pairs with Vercel Sandbox or OIDC auth)'
  },
  {
    id: 'groq',
    envVars: ['GROQ_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: false,
    notes: 'Groq fast inference preset (api.groq.com/openai/v1)'
  },
  {
    id: 'together',
    envVars: ['TOGETHER_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: false,
    notes: 'Together AI open-weights preset (api.together.xyz/v1)'
  },
  {
    id: 'deepseek',
    envVars: ['DEEPSEEK_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: true,
    notes: 'DeepSeek Chat Completions preset (api.deepseek.com/v1)'
  },
  {
    id: 'xai',
    envVars: ['XAI_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: false,
    notes: 'xAI Grok preset (api.x.ai/v1)'
  },
  {
    id: 'fireworks',
    envVars: ['FIREWORKS_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: false,
    notes: 'Fireworks AI preset (api.fireworks.ai/inference/v1)'
  },
  {
    id: 'mistral',
    envVars: ['MISTRAL_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: false,
    notes: 'Mistral AI preset (api.mistral.ai/v1)'
  },
  {
    id: 'cerebras',
    envVars: ['CEREBRAS_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: false,
    notes: 'Cerebras ultra-fast inference preset (api.cerebras.ai/v1)'
  },
  {
    id: 'ollama',
    envVars: ['OLLAMA_BASE_URL', 'OLLAMA_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: false,
    notes: 'Local Ollama OpenAI-compatible server (default http://127.0.0.1:11434/v1, no key required)'
  },
  {
    id: 'lmstudio',
    envVars: ['LMSTUDIO_BASE_URL', 'LMSTUDIO_API_KEY'],
    streaming: true,
    multiTool: true,
    promptCaching: false,
    notes: 'Local LM Studio OpenAI-compatible server (default http://127.0.0.1:1234/v1, no key required)'
  },
  {
    id: 'openai-compatible',
    envVars: ['OPENAI_COMPATIBLE_API_KEY', 'OPENAI_BASE_URL'],
    streaming: true,
    multiTool: true,
    promptCaching: false,
    notes: 'Any OpenAI-compatible inference endpoint (vLLM, LiteLLM, custom gateways)'
  }
])

const HARNESS_CATALOG = Object.freeze([
  {
    id: 'blood',
    alias: 'agentred',
    kind: 'native',
    notes: 'AgentRed (native Blood) deterministic reducer + SQLite WAL journal + fresh-sandbox verification'
  },
  {
    id: 'opencode',
    kind: 'external',
    notes: 'OpenCode CLI inside isolated sandbox via host-side API key relay'
  },
  {
    id: 'codex',
    kind: 'external',
    notes: 'Codex CLI inside isolated sandbox via host-side API key relay'
  },
  {
    id: 'claude-code',
    kind: 'external',
    notes: 'Claude Code CLI adapter (host-side relay, headless JSON output)'
  },
  {
    id: 'critique-code',
    kind: 'external',
    notes: 'CritiqueCode (@critiquedotsh/harness) author that plans, edits and must pass the workspace tests (requires shell: enabled and a test script)'
  },
  {
    id: 'aider',
    kind: 'external',
    notes: 'Aider CLI adapter (--yes-always --no-git, host-side relay)'
  },
  {
    id: 'goose',
    kind: 'external',
    notes: 'Goose CLI adapter (requires explicit shell: enabled, host-side relay)'
  },
  {
    id: 'amp',
    kind: 'external',
    notes: 'Amp CLI adapter (requires explicit shell: enabled and Amp-compatible relay)'
  },
  {
    id: 'hermes',
    kind: 'external',
    notes: 'Hermes Agent by Nous Research (one-shot mode, host-side relay)'
  },
  {
    id: 'openclaw',
    kind: 'external',
    notes: 'OpenClaw CLI (agent exec without its gateway, host-side relay)'
  },
  {
    id: 'pi',
    kind: 'external',
    notes: 'Pi coding agent CLI (JSON mode, host-side relay)'
  },
  {
    id: 'custom',
    kind: 'external',
    notes: 'Bring any coding CLI via createCustomHarness({ id, buildInvocation, parseOutput })'
  }
])

const SANDBOX_ENV_HINTS = Object.freeze({
  boat: {
    envVars: ['BOAT_API_KEY'],
    isolation: 'MicroVM with confirmed delete. The driver returns a VM only once Boat reports the deny-all network policy as enforced',
    nativeSizes: ['small', 'default', 'large', 'xlarge']
  },
  vercel: {
    envVars: ['VERCEL_TOKEN', 'VERCEL_OIDC_TOKEN', 'VERCEL_PROJECT_ID', 'VERCEL_TEAM_ID'],
    isolation: 'Ephemeral Firecracker microVM with deny-all network policy',
    nativeSizes: ['2-8 vCPU']
  },
  e2b: {
    envVars: ['E2B_API_KEY'],
    isolation: 'Ephemeral Firecracker microVM with allowInternetAccess: false',
    nativeSizes: ['custom cpuCount/memoryMB']
  },
  daytona: {
    envVars: ['DAYTONA_API_KEY', 'DAYTONA_BASE_URL'],
    isolation: 'Cloud sandbox via Daytona REST API (networkBlockAll requested; tiers 1-2 org policies may allow registries)',
    nativeSizes: ['custom cpu/memoryGB/diskGB']
  },
  fly: {
    envVars: ['FLY_API_TOKEN', 'FLY_APP_NAME'],
    isolation: 'Fly Machines microVM with app network policy installed before create (use a dedicated app with no secrets)',
    nativeSizes: ['custom cpus/memoryMB']
  },
  modal: {
    envVars: ['MODAL_TOKEN_ID', 'MODAL_TOKEN_SECRET', 'MODAL_BASE_URL'],
    isolation: 'Modal sandbox via user-run gateway REST proxy (block_network: true)',
    nativeSizes: ['custom cpu/memoryMB']
  },
  docker: {
    envVars: ['DOCKER_HOST'],
    isolation: 'Local rootless/hardened container (--network=none --cap-drop=ALL --pids-limit)',
    nativeSizes: ['custom cpus/memory']
  }
})

const BUILTIN_TOOLS = Object.freeze([
  'read',
  'read_many',
  'list',
  'search',
  'glob',
  'apply_patch',
  'write_file',
  'delete_file',
  'move_file',
  'exec',
  'run_recipe'
])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function redactSecrets(message, secrets = []) {
  let out = String(message ?? 'Unknown error')
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) {
      out = out.replaceAll(s, '[REDACTED]')
    }
  }
  return out
    .replace(/\b(sk-[a-zA-Z0-9_-]{8,}|boat_[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{10,}|github_pat_[a-zA-Z0-9_]{10,}|e2b_[a-zA-Z0-9_-]{8,}|vcp_[a-zA-Z0-9_-]{8,})\b/g, '[REDACTED]')
}

export function detectEnvironment(env = process.env) {
  const has = key => typeof env?.[key] === 'string' && env[key].trim().length > 0
  return {
    providers: {
      openrouter: has('OPENROUTER_API_KEY'),
      'openai-direct': has('OPENAI_API_KEY'),
      'openai-responses': has('OPENAI_API_KEY'),
      anthropic: has('ANTHROPIC_API_KEY'),
      google: has('GOOGLE_API_KEY') || has('GEMINI_API_KEY'),
      'vercel-gateway': has('AI_GATEWAY_API_KEY') || has('VERCEL_OIDC_TOKEN'),
      groq: has('GROQ_API_KEY'),
      together: has('TOGETHER_API_KEY'),
      deepseek: has('DEEPSEEK_API_KEY'),
      xai: has('XAI_API_KEY'),
      fireworks: has('FIREWORKS_API_KEY'),
      mistral: has('MISTRAL_API_KEY'),
      cerebras: has('CEREBRAS_API_KEY'),
      ollama: has('OLLAMA_BASE_URL') || has('OLLAMA_HOST'),
      lmstudio: has('LMSTUDIO_BASE_URL'),
      'openai-compatible': has('OPENAI_COMPATIBLE_API_KEY') && has('OPENAI_BASE_URL')
    },
    sandboxes: configuredSandboxes(env),
    integrations: {
      github: has('GITHUB_TOKEN') || has('GH_TOKEN'),
      remoteServer: !!settingFrom(env, 'URL')
    }
  }
}

export function getCapabilities(options = {}) {
  const { detectEnv = true, env = process.env, sandboxCatalog = getSandboxCatalog() } = options
  return {
    sdk: {
      name: 'turnkeep',
      version: SDK_VERSION,
      tagline: 'Durable, verifiable cloud coding agents with crash recovery and cross-provider handoff'
    },
    harnesses: HARNESS_CATALOG,
    providers: PROVIDER_CATALOG,
    sandboxTiers: SANDBOX_TIERS,
    defaultSandboxTier: DEFAULT_SANDBOX_TIER,
    sandboxes: SUPPORTED_SANDBOX_DRIVERS.map(id => ({
      id,
      ...(SANDBOX_ENV_HINTS[id] ?? {}),
      ...(sandboxCatalog?.providers?.[id] ? { spec: sandboxCatalog.providers[id] } : sandboxCatalog?.[id] ? { spec: sandboxCatalog[id] } : {})
    })),
    builtinTools: BUILTIN_TOOLS,
    externalTools: {
      mcp: true,
      github: true,
      custom: true
    },
    features: {
      durableJournal: true,
      crashRecovery: true,
      crossProviderHandoff: true,
      freshSandboxVerification: true,
      spendingCaps: true,
      unifiedDiffExport: true,
      streamingSse: true,
      forking: true,
      pullRequests: true,
      structuredResults: true,
      readOnlyRuns: true,
      sandboxWorkspaces: true,
      openTelemetry: true
    },
    ...(detectEnv ? { environment: detectEnvironment(env) } : {})
  }
}

export function resolveProviderConfigFromEnv(providerArg, env = process.env, defaults = {}) {
  if (typeof providerArg?.complete === 'function') return providerArg
  const detected = detectEnvironment(env).providers
  let id = typeof providerArg === 'string' ? providerArg : providerArg?.id
  if (!id || id === 'auto') {
    const order = defaults.providerOrder ?? [
      'openrouter',
      'anthropic',
      'openai-responses',
      'openai-direct',
      'google',
      'vercel-gateway',
      'groq',
      'deepseek',
      'together',
      'xai',
      'fireworks',
      'mistral',
      'cerebras',
      'openai-compatible',
      'ollama',
      'lmstudio'
    ]
    id = order.find(candidate => detected[candidate])
    if (!id) {
      throw new Error(
        'No model provider credentials found in environment. Set OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, GROQ_API_KEY, DEEPSEEK_API_KEY, TOGETHER_API_KEY, XAI_API_KEY, FIREWORKS_API_KEY, MISTRAL_API_KEY, CEREBRAS_API_KEY, AI_GATEWAY_API_KEY, or OLLAMA_BASE_URL.'
      )
    }
  }

  const base = isPlainObject(providerArg) ? { ...providerArg, id } : { id }
  if (base.apiKey) return base

  const keyByProvider = {
    openrouter: env?.OPENROUTER_API_KEY,
    'openai-direct': env?.OPENAI_API_KEY,
    'openai-responses': env?.OPENAI_API_KEY,
    anthropic: env?.ANTHROPIC_API_KEY,
    google: env?.GOOGLE_API_KEY || env?.GEMINI_API_KEY,
    'vercel-gateway': env?.AI_GATEWAY_API_KEY || env?.VERCEL_OIDC_TOKEN,
    groq: env?.GROQ_API_KEY,
    together: env?.TOGETHER_API_KEY,
    deepseek: env?.DEEPSEEK_API_KEY,
    xai: env?.XAI_API_KEY,
    fireworks: env?.FIREWORKS_API_KEY,
    mistral: env?.MISTRAL_API_KEY,
    cerebras: env?.CEREBRAS_API_KEY,
    ollama: env?.OLLAMA_API_KEY,
    lmstudio: env?.LMSTUDIO_API_KEY,
    'openai-compatible': env?.OPENAI_COMPATIBLE_API_KEY
  }
  const apiKey = keyByProvider[id]?.trim()
  const keyOptional = id === 'ollama' || id === 'lmstudio'
  if (!apiKey && !keyOptional) {
    throw new Error(`Missing API key in environment for provider '${id}'`)
  }
  const config = { ...base, id, ...(apiKey ? { apiKey } : {}) }
  if (id === 'openai-compatible' && !config.baseUrl && env?.OPENAI_BASE_URL) {
    config.baseUrl = env.OPENAI_BASE_URL.trim()
  }
  if (id === 'ollama' && !config.baseUrl && (env?.OLLAMA_BASE_URL || env?.OLLAMA_HOST)) {
    config.baseUrl = (env.OLLAMA_BASE_URL || env.OLLAMA_HOST).trim()
  }
  if (id === 'lmstudio' && !config.baseUrl && env?.LMSTUDIO_BASE_URL) {
    config.baseUrl = env.LMSTUDIO_BASE_URL.trim()
  }
  return config
}

export function resolveSandboxConfigFromEnv(sandboxArg, env = process.env, defaults = {}, specInput = undefined) {
  if (typeof sandboxArg?.create === 'function') return sandboxArg
  let id = typeof sandboxArg === 'string' ? sandboxArg : sandboxArg?.id
  if (!id || id === 'auto') {
    const available = autoSandboxes(env, defaults.sandboxOrder)
    if (available.length === 0) {
      throw new Error(
        'No sandbox provider configured. Set BOAT_API_KEY, E2B_API_KEY, VERCEL_TOKEN+VERCEL_PROJECT_ID, DAYTONA_API_KEY, FLY_API_TOKEN+FLY_APP_NAME, MODAL_TOKEN_ID+MODAL_TOKEN_SECRET+MODAL_BASE_URL, or ensure Docker is available.'
      )
    }
    if (specInput !== undefined) {
      const picked = selectSandboxProvider(specInput, available)
      id = picked.selected ?? available[0]
    } else {
      id = available[0]
    }
  }

  const base = isPlainObject(sandboxArg) ? { ...sandboxArg, id } : { id }
  if (base.credentials) return base

  if (id === 'boat') {
    const apiKey = env?.BOAT_API_KEY?.trim()
    if (!apiKey) throw new Error('Missing BOAT_API_KEY in environment for boat sandbox')
    return {
      ...base,
      id: 'boat',
      credentials: {
        apiKey,
        ...(env?.BOAT_BASE_URL ? { baseUrl: env.BOAT_BASE_URL.trim() } : {})
      }
    }
  }
  if (id === 'e2b') {
    const apiKey = env?.E2B_API_KEY?.trim()
    if (!apiKey) throw new Error('Missing E2B_API_KEY in environment for e2b sandbox')
    return { ...base, id: 'e2b', credentials: { apiKey } }
  }
  if (id === 'vercel') {
    const token = (env?.VERCEL_TOKEN || env?.VERCEL_OIDC_TOKEN)?.trim()
    const projectId = env?.VERCEL_PROJECT_ID?.trim()
    const teamId = env?.VERCEL_TEAM_ID?.trim()
    if (!token || !projectId) {
      throw new Error('Missing VERCEL_TOKEN/VERCEL_OIDC_TOKEN or VERCEL_PROJECT_ID in environment for vercel sandbox')
    }
    return {
      ...base,
      id: 'vercel',
      credentials: { token, projectId, ...(teamId ? { teamId } : {}) }
    }
  }
  if (id === 'daytona') {
    const apiKey = env?.DAYTONA_API_KEY?.trim()
    if (!apiKey) throw new Error('Missing DAYTONA_API_KEY in environment for daytona sandbox')
    return {
      ...base,
      id: 'daytona',
      credentials: {
        apiKey,
        ...(env?.DAYTONA_BASE_URL ? { baseUrl: env.DAYTONA_BASE_URL.trim() } : {})
      }
    }
  }
  if (id === 'fly') {
    const apiToken = env?.FLY_API_TOKEN?.trim()
    const appName = env?.FLY_APP_NAME?.trim()
    if (!apiToken || !appName) {
      throw new Error('Missing FLY_API_TOKEN or FLY_APP_NAME in environment for fly sandbox')
    }
    return {
      ...base,
      id: 'fly',
      credentials: {
        apiToken,
        appName,
        ...(env?.FLY_BASE_URL ? { baseUrl: env.FLY_BASE_URL.trim() } : {})
      }
    }
  }
  if (id === 'modal') {
    const tokenId = env?.MODAL_TOKEN_ID?.trim()
    const tokenSecret = env?.MODAL_TOKEN_SECRET?.trim()
    const baseUrl = env?.MODAL_BASE_URL?.trim()
    if (!tokenId || !tokenSecret || !baseUrl) {
      throw new Error('Missing MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, or MODAL_BASE_URL in environment for modal sandbox')
    }
    return {
      ...base,
      id: 'modal',
      credentials: { tokenId, tokenSecret, baseUrl }
    }
  }
  if (id === 'docker') {
    return { ...base, id: 'docker', credentials: {} }
  }
  throw new Error(`Unsupported sandbox provider '${id}'`)
}

function summarizeRunResult(result, meta = {}) {
  if (!result) return null
  const patch = typeof result.patch === 'string' ? result.patch : ''
  const micros = result.usage?.inferenceMicrosUSD
  return {
    runId: result.runId ?? meta.runId,
    outcome: result.outcome,
    reason: result.reason,
    ...(result.summary !== undefined && { summary: result.summary }),
    ...(result.data !== undefined && { data: result.data }),
    ...(result.forkedFrom && { forkedFrom: result.forkedFrom }),
    cleanup: result.cleanup,
    verification: result.verification,
    usage: result.usage,
    // Null when the run had no price card, because the cost is then unknown.
    estimatedCostUSD: Number.isFinite(micros) ? (micros + (result.usage.delegatedMicrosUSD ?? 0)) / 1e6 : null,
    // Every line of file content in a diff starts with a space, + or -.
    changedFiles: result.workspace?.changedFiles ?? [...patch.matchAll(/^diff --git a\/(.+) b\/\1$/gm)].map(match => match[1]),
    patch: result.patch
  }
}

const PROVIDER_IDS = ['auto', ...PROVIDER_CATALOG.map(({ id }) => id)]
const SANDBOX_IDS = ['auto', 'boat', 'vercel', 'e2b', 'daytona', 'fly', 'modal', 'docker']
const TIER_IDS = ['micro', 'small', 'medium', 'large', 'xlarge']

// What a caller may ask of a sandbox. `ci` and `environment` are missing: on Boat they
// decide whether outbound traffic is blocked, which is for the operator to say.
const SANDBOX_SPEC_PROPERTIES = {
  tier: { type: 'string', enum: TIER_IDS },
  vcpus: { type: 'number', exclusiveMinimum: 0 },
  memoryMB: { type: 'integer', minimum: 1 },
  diskGB: { type: 'number', exclusiveMinimum: 0 },
  timeoutMs: { type: 'integer', minimum: 1 },
  region: { type: 'string' },
  image: { type: 'string' },
  template: { type: 'string' },
  pidsLimit: { type: 'integer', minimum: 1 },
  gpu: { type: 'boolean' }
}

export const AGENT_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'cloud_agent_capabilities',
    description:
      'Inspect available cloud agent harnesses, model providers, sandbox providers, tiers, built-in tools, and which credentials are configured in the environment (boolean status only, never exposes secrets). Call this first when unsure what providers or sandboxes are available.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'cloud_agent_select_sandbox',
    description:
      'Preview and rank which configured sandbox provider (boat, vercel, e2b, daytona, fly, modal, docker) best matches a portable tier or resource spec, including effective vCPUs, memoryMB, driver options, and any rounding/capability warnings.',
    inputSchema: {
      type: 'object',
      properties: {
        tier: { type: 'string', enum: ['micro', 'small', 'medium', 'large', 'xlarge'] },
        spec: {
          type: 'object',
          properties: SANDBOX_SPEC_PROPERTIES,
          additionalProperties: false,
          description: 'Optional fine-grained spec ({ vcpus, memoryMB, diskGB, timeoutMs, region, image, template, pidsLimit, gpu }).'
        },
        provider: {
          type: 'string',
          enum: ['boat', 'vercel', 'e2b', 'daytona', 'fly', 'modal', 'docker'],
          description: 'If provided, resolve the exact spec for this single provider.'
        },
        strict: { type: 'boolean', description: 'Reject rounding or advisory warnings as errors.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cloud_agent_launch',
    description:
      'Launch an isolated, journaled cloud coding agent run to solve a task on a workspace (inline files or pinned git repository). Returns a runId immediately (default) or waits for full verified completion when wait=true.',
    inputSchema: {
      type: 'object',
      required: ['task'],
      properties: {
        task: { type: 'string', description: 'Clear engineering task or bug description for the cloud agent.' },
        files: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Inline UTF-8 file map { "path/to/file": "content" }. Provide either files or git.'
        },
        git: {
          type: 'object',
          properties: {
            cwd: { type: 'string', description: 'Absolute path to a local git repository, inside a folder that the server may read (ONEG_GIT_ROOTS).' },
            commit: { type: 'string', description: 'Pinned git commit or ref (default HEAD).' },
            repoPath: { type: 'string', description: 'Alias for cwd.' },
            ref: { type: 'string', description: 'Alias for commit.' },
            paths: { type: 'array', items: { type: 'string' }, description: 'Optional subset of file paths.' },
            maxFiles: { type: 'integer', minimum: 1, maximum: 500 }
          },
          additionalProperties: false
        },
        github: {
          type: 'object',
          properties: {
            allowedRepos: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Which repositories the agent may read, such as ["owner/repo"] or ["owner/*"]. The server must allow each one (ONEG_REPOS).' },
            allowWrite: { type: 'boolean', description: 'Allow creating comments, branches, and pull requests (default false). The server must allow it for each repository (ONEG_PR_REPOS).' }
          },
          required: ['allowedRepos'],
          additionalProperties: false
        },
        writable: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of editable file paths (defaults to all loaded files).'
        },
        model: {
          type: 'string',
          description: 'Model ID for the chosen provider (e.g. "tencent/hy4.1-flash", "claude-sonnet-4-6", "gpt-4.1-mini"). Uses configured default if omitted.'
        },
        provider: {
          type: 'string',
          enum: PROVIDER_IDS,
          description: 'Model provider ID or "auto" to pick from configured environment credentials.'
        },
        sandbox: {
          type: 'string',
          enum: SANDBOX_IDS,
          description: 'Sandbox provider ID or "auto" to pick from configured environment credentials.'
        },
        sandboxTier: {
          type: 'string',
          enum: ['micro', 'small', 'medium', 'large', 'xlarge'],
          description: 'Portable compute tier mapped automatically to the chosen sandbox provider.'
        },
        sandboxSpec: {
          type: 'object',
          properties: SANDBOX_SPEC_PROPERTIES,
          additionalProperties: false,
          description: 'Optional fine-grained sandbox resource overrides (vcpus, memoryMB, diskGB, timeoutMs, image, region).'
        },
        verify: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional verification command argv (e.g. ["node", "--test"]). If omitted, skips spinning up a verification VM for maximum speed.'
        },
        verifyMode: {
          type: 'string',
          enum: ['none', 'reuse', 'fresh'],
          description: 'Verification VM strategy: "none" skips verify VM, "reuse" runs verify in the warm dev VM, "fresh" boots an isolated verify VM.'
        },
        prewarm: {
          type: 'boolean',
          description: 'Boot the dev sandbox in parallel with Turn 1 inference (default true when exec or reuse verify is active).'
        },
        execCommands: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional allowlist of executables the agent may run inside its dev sandbox (e.g. ["node", "npm", "python3"]).'
        },
        maxCalls: { type: 'integer', minimum: 1, maximum: 200, description: 'Max model calls (default 24).' },
        maxRepairRounds: { type: 'integer', minimum: 0, maximum: 3, description: 'Verification repair retries (default 1).' },
        wallSeconds: { type: 'integer', minimum: 10, maximum: 3600, description: 'Wall-clock timeout in seconds (default 300).' },
        skills: { type: 'boolean', description: 'Discover SKILL.md folders in the workspace and let the agent load them with a skill tool (default true).' },
        multiTool: { type: 'boolean', description: 'Allow parallel/multi-tool calls per turn (default true).' },
        allowCreate: { type: 'boolean', description: 'Allow creating new files (default true).' },
        repo: { type: 'string', description: 'GitHub repository "owner/repo" to work on inside the sandbox, for code too large to inline. Use instead of files or git. A private one must be allowed by the server (ONEG_REPOS).' },
        ref: { type: 'string', description: 'Branch, tag or commit of repo.' },
        readOnly: { type: 'boolean', description: 'Only investigate and answer. Removes every tool that edits files and uses no sandbox for files or git.' },
        schema: { type: 'object', description: 'JSON Schema that the final answer must fit. The answer is returned as data.' },
        wait: { type: 'boolean', description: 'If true, wait for the cloud agent to finish and return the verified result and unified diff.' },
        idempotencyKey: { type: 'string', description: 'Optional idempotency key for safe retries.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cloud_agent_fork',
    description:
      'Start a new run from any point of an earlier one that this server launched. It keeps the files and conversation up to that point, so a wrong turn costs only what came after it. Another model or provider needs ONEG_DATABASE on the server.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        atStep: { type: 'integer', minimum: 0, description: 'How many model turns to keep (default all).' },
        hint: { type: 'string', description: 'Guidance the agent reads before it goes on.' },
        model: { type: 'string' },
        provider: { type: 'string', enum: PROVIDER_IDS },
        sandbox: { type: 'string', enum: SANDBOX_IDS },
        wait: { type: 'boolean', description: 'If true, wait for the result.' },
        idempotencyKey: { type: 'string' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cloud_agent_pr',
    description:
      'Run an agent on a GitHub repository, then push its changes to a new branch and open a pull request. Waits for the result. Nothing is pushed when the run fails, changes nothing or changes CI configuration. Needs GITHUB_TOKEN on the server, which must allow the repository (ONEG_PR_REPOS).',
    inputSchema: {
      type: 'object',
      required: ['task', 'repo'],
      properties: {
        task: { type: 'string' },
        repo: { type: 'string', description: 'GitHub repository "owner/repo".' },
        base: { type: 'string', description: 'Branch to start from and to target (default: the default branch).' },
        title: { type: 'string', description: 'Pull request title (default: the task).' },
        draft: { type: 'boolean', description: 'Open as a draft (default true).' },
        test: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Command argv that must pass, such as ["npm", "test"].' },
        model: { type: 'string' },
        provider: { type: 'string', enum: PROVIDER_IDS },
        sandbox: { type: 'string', enum: SANDBOX_IDS },
        sandboxTier: { type: 'string', enum: ['micro', 'small', 'medium', 'large', 'xlarge'] },
        maxCalls: { type: 'integer', minimum: 1, maximum: 200 },
        wallSeconds: { type: 'integer', minimum: 10, maximum: 3600 }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cloud_agent_list',
    description: 'List active and completed cloud agent runs.',
    inputSchema: {
      type: 'object',
      properties: {
        phase: { type: 'string', enum: ['accepted', 'running', 'verifying', 'cancelling', 'finished'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cloud_agent_status',
    description: 'Get the current phase, progress, and recent event count for a cloud agent run.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cloud_agent_events',
    description: 'Read durable journal events for a cloud agent run (cursor-paginated).',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        after: { type: 'integer', minimum: 0, description: 'Sequence cursor (default 0).' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max events to return (default 50).' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cloud_agent_result',
    description: 'Retrieve the final verified result, unified diff, usage, cost, and sandbox cleanup status of a cloud agent run. Optionally wait for completion.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
        wait: { type: 'boolean', description: 'If true, wait until the run reaches a terminal state.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cloud_agent_cancel',
    description: 'Cancel an in-flight cloud agent run and tear down its sandbox.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' }
      },
      additionalProperties: false
    }
  }
])

const SCHEMAS = new Map(AGENT_TOOL_DEFINITIONS.map(({ name, inputSchema }) => [name, inputSchema]))

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }) }

// A model fills these in, so nothing outside the published schema gets through. An object
// where an ID belongs could otherwise carry a base URL or the path of a program to start.
function checkArguments(name, args) {
  const schema = SCHEMAS.get(name)
  if (!schema) throw new Error(`Unknown tool '${String(name)}'`)
  if (!isPlainObject(args)) refuse('INVALID_ARGUMENT', `${name} requires an arguments object`)
  const given = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined))
  const { valid, errors } = validateSchema(schema, given)
  if (!valid) refuse('INVALID_ARGUMENT', `Invalid arguments for ${name}: ${errors.map(error => error.replace(/^result/, 'arguments')).join('; ')}`)
  return given
}

/** 'owner/*' covers every repository of an owner, and is itself covered only by 'owner/*'. */
function covers(allowed, repo) {
  const name = String(repo).toLowerCase()
  return allowed.some(entry => [name, name.replace(/\/[^/]*$/, '/*')].includes(entry.toLowerCase()))
}

/** The real path of a folder inside one of `roots`, or an error that says how to allow it. */
function allowedFolder(folder, roots) {
  const real = place => { try { return realpathSync(place) } catch { return null } }
  const found = typeof folder === 'string' && path.isAbsolute(folder) ? real(folder) : null
  const inside = root => root !== null && (found === root || found.startsWith(root.endsWith(path.sep) ? root : root + path.sep))
  if (!found || !roots.map(real).some(inside)) {
    refuse('PATH_NOT_ALLOWED', 'git.cwd must be the absolute path of a folder that this server may read. ONEG_GIT_ROOTS lists them; without it, only the folder the server was started in')
  }
  return found
}

// A server started at / or in the home folder was not pointed at a project.
const startFolder = () => [path.parse(process.cwd()).root, homedir()].includes(process.cwd()) ? [] : [process.cwd()]

export function createAgentToolset(options = {}) {
  const {
    env = process.env,
    defaults = {},
    client: remoteClient,
    baseUrl,
    token,
    launchFn = launch,
    prFn = oneg.pr,
    sandboxCatalog,
    resolveSandboxExtra
  } = options

  // The server's token is the operator's, so the operator says where a caller may use it.
  const writableRepos = [...defaults.allowedPrRepos ?? [], ...(defaults.github?.allowWrite ? defaults.github.allowedRepos : [])]
  const readableRepos = [...defaults.allowedRepos ?? [], ...defaults.github?.allowedRepos ?? [], ...writableRepos]
  const gitRoots = defaults.gitRoots ?? startFolder()

  const activeClient =
    remoteClient ??
    (baseUrl
      ? createClient({
          baseUrl,
          ...(token ? { token } : {})
        })
      : null)

  // Map<runId, { id, job, createdAt, model, providerId, sandboxId, task, finished, result, error, waitPromise }>
  const runs = new Map()
  const byIdempotencyKey = new Map()
  // Launches that have a key but no run ID yet.
  const launching = new Map()

  const collectKnownSecrets = () => [
    env?.OPENROUTER_API_KEY,
    env?.OPENAI_API_KEY,
    env?.ANTHROPIC_API_KEY,
    env?.GOOGLE_API_KEY,
    env?.GEMINI_API_KEY,
    env?.AI_GATEWAY_API_KEY,
    env?.GROQ_API_KEY,
    env?.TOGETHER_API_KEY,
    env?.DEEPSEEK_API_KEY,
    env?.XAI_API_KEY,
    env?.FIREWORKS_API_KEY,
    env?.MISTRAL_API_KEY,
    env?.CEREBRAS_API_KEY,
    env?.OLLAMA_API_KEY,
    env?.LMSTUDIO_API_KEY,
    env?.OPENAI_COMPATIBLE_API_KEY,
    env?.VERCEL_TOKEN,
    env?.VERCEL_OIDC_TOKEN,
    env?.E2B_API_KEY,
    env?.BOAT_API_KEY,
    env?.DAYTONA_API_KEY,
    env?.FLY_API_TOKEN,
    env?.MODAL_TOKEN_ID,
    env?.MODAL_TOKEN_SECRET,
    env?.GITHUB_TOKEN,
    env?.GH_TOKEN,
    token
  ]

  // One answer for "which model where". A prefix such as anthropic/ picks the provider
  // only when none is named and there is a key for it.
  function chooseEngine(args) {
    const spec = args.model ?? defaults.model
    if (!spec || typeof spec !== 'string') {
      throw new Error('model is required (pass args.model or configure defaults.model / ONEG_MODEL)')
    }
    if (defaults.provider && !args.provider) return { model: parseModelFor(spec, defaults.provider).model, provider: defaults.provider }
    let wanted = args.provider ?? defaults.providerId ?? 'auto'
    if (wanted === 'auto') {
      const { providerId } = parseModelString(spec)
      if (providerId && (providerId === 'openrouter' || detectEnvironment(env).providers[providerId])) wanted = providerId
    }
    const provider = resolveProviderConfigFromEnv(wanted, env, defaults)
    const { model, upstream } = parseModelFor(spec, provider)
    return { model, provider: provider.id === 'openrouter' && !provider.upstream && upstream ? { ...provider, upstream } : provider }
  }

  async function runLaunch(args, signal, fork) {
    const key = typeof args.idempotencyKey === 'string' && args.idempotencyKey ? args.idempotencyKey : null
    while (key && launching.has(key)) await launching.get(key)
    if (key && byIdempotencyKey.has(key)) {
      const existing = runs.get(byIdempotencyKey.get(key))
      if (existing) {
        if (args.wait) {
          const result = await existing.waitPromise
          return {
            runId: existing.id,
            deduplicated: true,
            status: 'finished',
            result: summarizeRunResult(result, existing)
          }
        }
        return {
          runId: existing.id,
          deduplicated: true,
          status: existing.finished ? 'finished' : 'running'
        }
      }
    }

    const { model, provider: providerConfig } = chooseEngine(args)

    const effectiveTier = args.sandboxTier ?? defaults.sandboxTier
    const effectiveSpecInput =
      args.sandboxSpec !== undefined
        ? effectiveTier !== undefined && isPlainObject(args.sandboxSpec) && args.sandboxSpec.tier === undefined
          ? { tier: effectiveTier, ...args.sandboxSpec }
          : args.sandboxSpec
        : effectiveTier

    let sandboxConfig =
      defaults.sandbox && !args.sandbox
        ? defaults.sandbox
        : resolveSandboxConfigFromEnv(args.sandbox ?? defaults.sandboxId ?? 'auto', env, defaults, effectiveSpecInput)

    if (typeof sandboxConfig?.create !== 'function') {
      const extra = typeof resolveSandboxExtra === 'function'
        ? resolveSandboxExtra(sandboxConfig, { tier: effectiveTier, spec: args.sandboxSpec })
        : {}
      sandboxConfig = {
        ...sandboxConfig,
        ...(effectiveTier !== undefined ? { tier: effectiveTier } : {}),
        ...(args.sandboxSpec !== undefined ? { spec: args.sandboxSpec } : {}),
        ...extra
      }
    }

    const normalizedGit = args.git
      ? {
          cwd: allowedFolder(args.git.cwd ?? args.git.repoPath, gitRoots),
          commit: args.git.commit ?? args.git.ref ?? 'HEAD',
          ...(args.git.paths ? { paths: args.git.paths } : {}),
          ...(args.git.maxFiles ? { maxFiles: args.git.maxFiles } : {})
        }
      : undefined

    const ghToken = (env?.GITHUB_TOKEN || env?.GH_TOKEN)?.trim()
    let githubConfig = defaults.github
    if (args.github) {
      if (!ghToken && !githubConfig) {
        throw new Error('GitHub tools requested, but GITHUB_TOKEN / GH_TOKEN is not set in the server environment')
      }
      const { allowedRepos, allowWrite = false } = args.github
      const refused = allowedRepos.find(repo => !covers(allowWrite ? writableRepos : readableRepos, repo))
      if (refused !== undefined) {
        refuse('REPO_NOT_ALLOWED', `${allowWrite ? 'Writing to' : 'Reading'} '${refused}' is not allowed. The server lists the repositories that are in ${allowWrite ? 'ONEG_PR_REPOS' : 'ONEG_REPOS'}`)
      }
      githubConfig = { token: ghToken, ...githubConfig, allowedRepos, allowWrite }
    }

    const inSandbox = args.repo !== undefined
    // Any other repository is fetched without the token, so only a public one works.
    const repoToken = inSandbox && covers(readableRepos, args.repo) ? ghToken : undefined
    const readOnly = Boolean(args.readOnly)
    if (inSandbox && (args.files || args.git)) throw new Error('Pass repo, files or git, not more than one')
    if (readOnly && (args.verify || args.execCommands?.length)) throw new Error('A readOnly run takes no verify and no execCommands')
    if (readOnly && githubConfig) githubConfig = { ...githubConfig, allowWrite: false }
    const hasVerify = !readOnly && Boolean(args.verify ?? defaults.verify)
    const execPolicy = readOnly ? undefined :
      Array.isArray(args.execCommands) && args.execCommands.length
        ? { allow: args.execCommands }
        : defaults.exec
          ? defaults.exec
          : undefined
    const verifyMode = readOnly ? 'none' : args.verifyMode ?? defaults.verifyMode ?? (hasVerify ? 'fresh' : 'none')
    const prewarm = args.prewarm ?? defaults.prewarm ?? true

    const launchOptions = {
      task: args.task,
      ...(args.files ? { files: args.files } : {}),
      ...(normalizedGit ? { git: normalizedGit } : {}),
      ...(args.writable ? { writable: args.writable } : {}),
      model,
      provider: providerConfig,
      sandbox: sandboxConfig,
      verify: args.verify ?? defaults.verify ?? ['true'],
      verifyMode,
      verifyReadback: false,
      ...(execPolicy ? { exec: execPolicy } : {}),
      prewarmSandbox: Boolean(prewarm) && (inSandbox || Boolean(execPolicy) || verifyMode === 'reuse'),
      ...(inSandbox && {
        workspaceMode: 'sandbox', repo: args.repo, ...(args.ref !== undefined && { ref: args.ref }),
        ...(repoToken && { repoToken })
      }),
      ...(readOnly && { readOnly }),
      ...(args.schema && { schema: args.schema }),
      ...(defaults.hooks && { hooks: defaults.hooks }),
      ...(defaults.telemetry && { telemetry: defaults.telemetry }),
      ...(fork && { fork }),
      enhancedTools: true, compactLarge: true, concisePrompt: true, promptCache: true, repoMap: true,
      skills: args.skills ?? defaults.skills ?? 'auto', syncMode: 'delta',
      ...(githubConfig ? { github: githubConfig } : {}),
      ...(defaults.mcpServers ? { mcpServers: defaults.mcpServers } : {}),
      ...(defaults.tools ? { tools: defaults.tools } : {}),
      ...(defaults.toolRegistry ? { toolRegistry: defaults.toolRegistry } : {}),
      modelCalls: args.maxCalls ?? defaults.modelCalls ?? 24,
      maxRepairRounds: verifyMode === 'none' ? 0 : (args.maxRepairRounds ?? defaults.maxRepairRounds ?? 1),
      wallSeconds: args.wallSeconds ?? defaults.wallSeconds ?? 300,
      multiTool: args.multiTool ?? defaults.multiTool ?? true,
      allowCreate: args.allowCreate ?? defaults.allowCreate ?? true,
      compactAboveBytes: 32 * 1024,
      writeFile: true,
      glob: true,
      lineReads: true,
      optionalPatchDigest: true,
      recoverableErrors: true,
      ...(defaults.database ? { database: defaults.database } : {}),
      ...(defaults.pricing ? { pricing: defaults.pricing } : {}),
      idempotencyKey: key ?? 'agent-' + randomUUID(),
      signal
    }

    // Nothing above awaits after the key check, so a second launch with this
    // key either finds the finished one or waits here for it.
    let settled = () => {}
    if (key) launching.set(key, new Promise(resolve => { settled = resolve }))
    let job
    try {
      job = await launchFn(launchOptions)
      if (key) byIdempotencyKey.set(key, job.id)
    } catch (error) {
      if (error?.code === 'FETCH_FAILED' && ghToken && !repoToken) {
        error.message += `. The server's token was not used, because ONEG_REPOS does not list '${args.repo}'`
      }
      throw error
    } finally {
      if (key) launching.delete(key)
      settled()
    }
    return track(job, {
      args,
      task: args.task,
      model,
      providerId: providerConfig.id ?? 'custom',
      sandboxId: sandboxConfig.id ?? 'custom',
      sandboxTier: args.sandboxTier ?? defaults.sandboxTier ?? null
    }, args.wait)
  }

  // Keeps a started run for the other tools and answers for it.
  async function track(job, about, wait) {
    const entry = {
      id: job.id,
      job,
      ...about,
      createdAt: new Date().toISOString(),
      finished: false,
      result: null,
      error: null,
      waitPromise: null
    }

    entry.waitPromise = job
      .wait()
      .then(async res => {
        entry.result = res
        entry.finished = true
        return res
      })
      .catch(err => {
        entry.error = redactSecrets(err?.message ?? err, collectKnownSecrets())
        entry.finished = true
        throw err
      })

    // Prevent unhandled rejection when caller uses fire-and-poll (wait: false)
    entry.waitPromise.catch(() => {})

    runs.set(job.id, entry)

    if (wait) {
      const result = await entry.waitPromise
      return {
        runId: job.id,
        status: 'finished',
        provider: entry.providerId,
        sandbox: entry.sandboxId,
        model: entry.model,
        result: summarizeRunResult(result, entry)
      }
    }

    return {
      runId: job.id,
      status: 'running',
      provider: entry.providerId,
      sandbox: entry.sandboxId,
      model: entry.model,
      createdAt: entry.createdAt
    }
  }

  async function runFork(args, signal) {
    const { runId, atStep, hint, wait, idempotencyKey, ...change } = args ?? {}
    if (!runId) throw new Error('runId is required')
    const entry = runs.get(runId)
    if (!entry) throw new Error(`Unknown runId '${runId}'. Only runs that this server launched can be forked`)
    const at = { ...(atStep !== undefined && { atStep }), ...(hint !== undefined && { hint }) }
    if (Object.values(change).every(value => value === undefined)) {
      const existing = idempotencyKey && runs.get(byIdempotencyKey.get(idempotencyKey))
      if (existing) return { runId: existing.id, deduplicated: true, status: existing.finished ? 'finished' : 'running' }
      const job = await entry.job.fork({ ...at, ...(idempotencyKey && { idempotencyKey }), signal })
      if (idempotencyKey) byIdempotencyKey.set(idempotencyKey, job.id)
      const { args: original, task, model, providerId, sandboxId, sandboxTier } = entry
      return track(job, { args: original, task, model, providerId, sandboxId, sandboxTier }, wait)
    }
    if (!defaults.database || defaults.database === ':memory:') {
      throw new Error('To fork onto another model, provider or sandbox, set ONEG_DATABASE to a file before the first launch')
    }
    return runLaunch({ ...entry.args, ...change, wait, idempotencyKey }, signal, { runId, ...at })
  }

  async function runPullRequest(args, signal) {
    const { task, repo, base, title, draft, test, maxCalls, wallSeconds, sandboxTier } = args
    if (!covers(writableRepos, repo)) {
      refuse('REPO_NOT_ALLOWED', `Pull requests on '${repo}' are not allowed. ONEG_PR_REPOS lists the repositories that are`)
    }
    const { model, provider: providerConfig } = chooseEngine(args)
    const tier = sandboxTier ?? defaults.sandboxTier
    const sandboxConfig = defaults.sandbox && !args.sandbox ? defaults.sandbox
      : resolveSandboxConfigFromEnv(args.sandbox ?? defaults.sandboxId ?? 'auto', env, defaults, tier)
    const { raw, files, apply, ...result } = await prFn(task, {
      repo, base, title, ...(draft !== undefined && { draft }), ...(test && { test }), env, signal, model,
      provider: providerConfig.complete ? providerConfig : createProvider(providerConfig),
      sandbox: sandboxConfig.create ? sandboxConfig : createSandboxDriver({ ...sandboxConfig, ...(tier && { tier }) }),
      ...(defaults.pricing && { pricing: defaults.pricing }), ...(defaults.hooks && { hooks: defaults.hooks }),
      ...(defaults.telemetry && { telemetry: defaults.telemetry }),
      ...(defaults.allowCiChanges && { allowCiChanges: true }),
      ...(maxCalls && { maxCalls }), ...(wallSeconds && { wallSeconds })
    })
    return result
  }

  async function currentPhase({ job }) {
    try { return (await job.run.refresh()).snapshot.phase } catch { return 'running' }
  }

  async function runList(args = {}) {
    if (activeClient && runs.size === 0) {
      return { runs: await activeClient.runs.list({ phase: args.phase, limit: args.limit }) }
    }
    const items = []
    for (const entry of runs.values()) {
      const phase = entry.finished ? 'finished' : await currentPhase(entry)
      if (args.phase && phase !== args.phase) continue
      items.push({
        runId: entry.id,
        phase,
        model: entry.model,
        provider: entry.providerId,
        sandbox: entry.sandboxId,
        sandboxTier: entry.sandboxTier,
        createdAt: entry.createdAt,
        outcome: entry.result?.outcome ?? null,
        reason: entry.result?.reason ?? null
      })
    }
    const limit = args.limit ?? 50
    return { runs: items.slice(0, limit) }
  }

  async function runStatus(args) {
    const runId = args?.runId
    if (!runId) throw new Error('runId is required')
    const entry = runs.get(runId)
    if (!entry) {
      if (activeClient) return (await activeClient.runs.get(runId)).snapshot
      throw new Error(`Unknown runId '${runId}'`)
    }
    const fresh = await entry.job.run.refresh()
    return {
      ...fresh.snapshot,
      model: entry.model,
      provider: entry.providerId,
      sandbox: entry.sandboxId,
      createdAt: entry.createdAt,
      ...(entry.error ? { error: entry.error } : {})
    }
  }

  async function runEvents(args) {
    const runId = args?.runId
    if (!runId) throw new Error('runId is required')
    const after = args.after ?? 0
    const limit = args.limit ?? 50
    const entry = runs.get(runId)
    const handle = entry ? entry.job.run : activeClient ? await activeClient.runs.get(runId) : null
    if (!handle) throw new Error(`Unknown runId '${runId}'`)
    const events = []
    for await (const evt of handle.events({ after })) {
      events.push(evt)
      if (events.length >= limit) break
    }
    return {
      runId,
      after,
      count: events.length,
      lastSequence: events.length ? events[events.length - 1].sequence : after,
      events
    }
  }

  async function runResult(args) {
    const runId = args?.runId
    if (!runId) throw new Error('runId is required')
    const entry = runs.get(runId)
    if (!entry) {
      if (activeClient) {
        const handle = await activeClient.runs.get(runId)
        const res = args.wait ? await handle.wait() : await handle.result()
        return { runId, ready: Boolean(res && !res.pending), result: summarizeRunResult(res, { runId }) }
      }
      throw new Error(`Unknown runId '${runId}'`)
    }
    if (args.wait && !entry.finished) {
      await entry.waitPromise
    }
    const res = entry.result ?? (await entry.job.result())
    return {
      runId,
      ready: Boolean(res && !res.pending),
      result: summarizeRunResult(res, entry),
      ...(entry.error ? { error: entry.error } : {})
    }
  }

  async function runCancel(args) {
    const runId = args?.runId
    if (!runId) throw new Error('runId is required')
    const entry = runs.get(runId)
    if (!entry) {
      if (activeClient) return (await activeClient.runs.get(runId)).cancel()
      throw new Error(`Unknown runId '${runId}'`)
    }
    return entry.job.cancel()
  }

  async function execute(name, input = {}, ctx = {}) {
    try {
      const args = checkArguments(name, input)
      switch (name) {
        case 'cloud_agent_capabilities':
          return getCapabilities({ env, sandboxCatalog })
        case 'cloud_agent_select_sandbox': {
          const specInput =
            args.spec !== undefined
              ? args.tier !== undefined && isPlainObject(args.spec) && args.spec.tier === undefined
                ? { tier: args.tier, ...args.spec }
                : args.spec
              : args.tier ?? DEFAULT_SANDBOX_TIER
          if (args.provider) {
            return resolveSandboxSpec(args.provider, specInput, { strict: Boolean(args.strict) })
          }
          const detected = detectEnvironment(env).sandboxes
          const configured = SUPPORTED_SANDBOX_DRIVERS.filter(id => detected[id])
          return {
            configuredProviders: configured,
            ...selectSandboxProvider(specInput, configured.length ? configured : SUPPORTED_SANDBOX_DRIVERS, {
              strict: Boolean(args.strict)
            })
          }
        }
        case 'cloud_agent_launch':
          return await runLaunch(args, ctx.signal)
        case 'cloud_agent_fork':
          return await runFork(args, ctx.signal)
        case 'cloud_agent_pr':
          return await runPullRequest(args, ctx.signal)
        case 'cloud_agent_list':
          return await runList(args)
        case 'cloud_agent_status':
          return await runStatus(args)
        case 'cloud_agent_events':
          return await runEvents(args)
        case 'cloud_agent_result':
          return await runResult(args)
        case 'cloud_agent_cancel':
          return await runCancel(args)
        default:
          throw new Error(`Unknown tool '${String(name)}'`)
      }
    } catch (err) {
      const safeMessage = redactSecrets(err?.message ?? err, collectKnownSecrets())
      const wrapped = new Error(safeMessage)
      wrapped.code = err?.code ?? 'TOOL_EXECUTION_ERROR'
      throw wrapped
    }
  }

  async function close() {
    const jobs = [...runs.values()].map(e => e.job.close().catch(() => {}))
    await Promise.allSettled(jobs)
    runs.clear()
    byIdempotencyKey.clear()
  }

  return {
    definitions: AGENT_TOOL_DEFINITIONS,
    execute,
    close
  }
}
