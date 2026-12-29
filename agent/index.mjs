import { randomUUID } from 'node:crypto'
import { createClient } from '../client/index.mjs'
import { launch } from '../host/launch.mjs'
import {
  DEFAULT_SANDBOX_TIER,
  SANDBOX_TIERS,
  SUPPORTED_SANDBOX_DRIVERS,
  getSandboxCatalog,
  resolveSandboxSpec,
  selectSandboxProvider
} from '../sandboxes/index.mjs'

const SDK_VERSION = '0.3.0'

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
    id: 'custom',
    kind: 'external',
    notes: 'Bring any coding CLI via createCustomHarness({ id, buildInvocation, parseOutput })'
  }
])

const SANDBOX_ENV_HINTS = Object.freeze({
  boat: {
    envVars: ['BOAT_API_KEY'],
    isolation: 'MicroVM with confirmed delete. Requests a deny-all network policy, but outbound traffic was not blocked when tested on 28 December 2026',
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
    sandboxes: {
      boat: has('BOAT_API_KEY'),
      vercel: (has('VERCEL_TOKEN') || has('VERCEL_OIDC_TOKEN')) && has('VERCEL_PROJECT_ID'),
      e2b: has('E2B_API_KEY'),
      daytona: has('DAYTONA_API_KEY'),
      fly: has('FLY_API_TOKEN') && has('FLY_APP_NAME'),
      modal: has('MODAL_TOKEN_ID') && has('MODAL_TOKEN_SECRET') && has('MODAL_BASE_URL'),
      docker: true
    },
    integrations: {
      github: has('GITHUB_TOKEN') || has('GH_TOKEN'),
      remoteServer: has('TURNKEEP_URL')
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
      streamingSse: true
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
  const detected = detectEnvironment(env).sandboxes
  let id = typeof sandboxArg === 'string' ? sandboxArg : sandboxArg?.id
  if (!id || id === 'auto') {
    const order = defaults.sandboxOrder ?? ['boat', 'vercel', 'e2b', 'daytona', 'fly', 'modal', 'docker']
    const available = order.filter(candidate => detected[candidate])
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
    cleanup: result.cleanup,
    verification: result.verification,
    usage: result.usage,
    // Null when the run had no price card, because the cost is then unknown.
    estimatedCostUSD: Number.isFinite(micros) ? micros / 1e6 : null,
    // Every line of file content in a diff starts with a space, + or -.
    changedFiles: [...patch.matchAll(/^diff --git a\/(.+) b\/\1$/gm)].map(match => match[1]),
    patch: result.patch
  }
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
          description: 'Optional fine-grained spec ({ vcpus, memoryMB, diskGB, timeoutMs, region, image, template, ci, pidsLimit, gpu }).'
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
            cwd: { type: 'string', description: 'Absolute path to a local git repository.' },
            commit: { type: 'string', description: 'Pinned git commit or ref (default HEAD).' },
            repoPath: { type: 'string', description: 'Alias for cwd.' },
            ref: { type: 'string', description: 'Alias for commit.' },
            paths: { type: 'array', items: { type: 'string' }, description: 'Optional subset of file paths.' },
            maxFiles: { type: 'integer', minimum: 1, maximum: 500 }
          }
        },
        github: {
          type: 'object',
          properties: {
            allowedRepos: { type: 'array', items: { type: 'string' }, description: 'Repo allowlist such as ["owner/repo"] or ["owner/*"].' },
            allowWrite: { type: 'boolean', description: 'Allow creating comments, branches, and pull requests (default false).' }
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
          enum: [
            'auto',
            'openrouter',
            'openai-direct',
            'openai-responses',
            'anthropic',
            'google',
            'vercel-gateway',
            'groq',
            'together',
            'deepseek',
            'xai',
            'fireworks',
            'mistral',
            'cerebras',
            'ollama',
            'lmstudio',
            'openai-compatible'
          ],
          description: 'Model provider ID or "auto" to pick from configured environment credentials.'
        },
        sandbox: {
          type: 'string',
          enum: ['auto', 'boat', 'vercel', 'e2b', 'daytona', 'fly', 'modal', 'docker'],
          description: 'Sandbox provider ID or "auto" to pick from configured environment credentials.'
        },
        sandboxTier: {
          type: 'string',
          enum: ['micro', 'small', 'medium', 'large', 'xlarge'],
          description: 'Portable compute tier mapped automatically to the chosen sandbox provider.'
        },
        sandboxSpec: {
          type: 'object',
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
        multiTool: { type: 'boolean', description: 'Allow parallel/multi-tool calls per turn (default true).' },
        allowCreate: { type: 'boolean', description: 'Allow creating new files (default true).' },
        wait: { type: 'boolean', description: 'If true, wait for the cloud agent to finish and return the verified result and unified diff.' },
        idempotencyKey: { type: 'string', description: 'Optional idempotency key for safe retries.' }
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

export function createAgentToolset(options = {}) {
  const {
    env = process.env,
    defaults = {},
    client: remoteClient,
    baseUrl,
    token,
    launchFn = launch,
    sandboxCatalog,
    resolveSandboxExtra
  } = options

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

  async function runLaunch(args, signal) {
    if (!isPlainObject(args)) throw new Error('cloud_agent_launch requires an arguments object')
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

    const model = args.model ?? defaults.model
    if (!model || typeof model !== 'string') {
      throw new Error('model is required (pass args.model or configure defaults.model / TURNKEEP_MODEL)')
    }

    const providerConfig =
      defaults.provider && !args.provider
        ? defaults.provider
        : resolveProviderConfigFromEnv(args.provider ?? defaults.providerId ?? 'auto', env, defaults)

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
          cwd: args.git.cwd ?? args.git.repoPath,
          commit: args.git.commit ?? args.git.ref ?? 'HEAD',
          ...(args.git.paths ? { paths: args.git.paths } : {}),
          ...(args.git.maxFiles ? { maxFiles: args.git.maxFiles } : {})
        }
      : undefined

    let githubConfig = defaults.github
    if (args.github) {
      const ghToken = (env?.GITHUB_TOKEN || env?.GH_TOKEN)?.trim()
      if (!ghToken) {
        throw new Error('GitHub tools requested, but GITHUB_TOKEN / GH_TOKEN is not set in the server environment')
      }
      githubConfig = {
        token: ghToken,
        allowedRepos: args.github.allowedRepos,
        allowWrite: Boolean(args.github.allowWrite)
      }
    }

    const hasVerify = Boolean(args.verify ?? defaults.verify)
    const execPolicy =
      Array.isArray(args.execCommands) && args.execCommands.length
        ? { allow: args.execCommands }
        : defaults.exec
          ? defaults.exec
          : undefined
    const verifyMode = args.verifyMode ?? defaults.verifyMode ?? (hasVerify ? (execPolicy ? 'reuse' : 'fresh') : 'none')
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
      prewarmSandbox: Boolean(prewarm) && (Boolean(execPolicy) || verifyMode === 'reuse'),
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
    } finally {
      if (key) launching.delete(key)
      settled()
    }
    const entry = {
      id: job.id,
      job,
      task: args.task,
      model,
      providerId: providerConfig.id ?? 'custom',
      sandboxId: sandboxConfig.id ?? 'custom',
      sandboxTier: args.sandboxTier ?? defaults.sandboxTier ?? null,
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

    if (args.wait) {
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

  async function execute(name, args = {}, ctx = {}) {
    try {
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
