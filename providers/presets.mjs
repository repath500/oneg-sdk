// Metadata only. The caller chooses which credentials to pass to the SDK.
function preset(baseUrl, apiKeyEnv, requiresApiKey = true) {
  return Object.freeze({
    baseUrl, apiKeyEnv, requiresApiKey,
    capabilities: Object.freeze({ chatCompletions: true, streaming: true, tools: true })
  })
}

export const PROVIDER_PRESETS = Object.freeze({
  groq: preset('https://api.groq.com/openai/v1', 'GROQ_API_KEY'),
  together: preset('https://api.together.xyz/v1', 'TOGETHER_API_KEY'),
  deepseek: preset('https://api.deepseek.com/v1', 'DEEPSEEK_API_KEY'),
  xai: preset('https://api.x.ai/v1', 'XAI_API_KEY'),
  fireworks: preset('https://api.fireworks.ai/inference/v1', 'FIREWORKS_API_KEY'),
  mistral: preset('https://api.mistral.ai/v1', 'MISTRAL_API_KEY'),
  cerebras: preset('https://api.cerebras.ai/v1', 'CEREBRAS_API_KEY'),
  ollama: preset('http://127.0.0.1:11434/v1', 'OLLAMA_API_KEY', false),
  lmstudio: preset('http://127.0.0.1:1234/v1', 'LMSTUDIO_API_KEY', false)
})

export const SUPPORTED_PROVIDERS = Object.freeze([
  'openai-direct', 'openai-responses', 'openrouter', 'vercel-gateway', 'anthropic', 'google',
  'openai-compatible', ...Object.keys(PROVIDER_PRESETS)
])

export function parseModelSpec(spec) {
  if (typeof spec !== 'string' || /[\s\x00-\x1f\x7f]/.test(spec)) throw new TypeError('Expected provider/model')
  const [provider, ...parts] = spec.split('/')
  const model = parts.join('/')
  if (!SUPPORTED_PROVIDERS.includes(provider) || !model || Buffer.byteLength(model) > 256 ||
      parts.some(part => !part || part === '.' || part === '..')) throw new TypeError('Invalid provider/model')
  if (provider === 'openrouter' && parts.length < 2) throw new TypeError('Expected openrouter/author/model')
  if (provider === 'openrouter') {
    if (parts.length < 2 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(parts[0])) {
      throw new TypeError('Expected openrouter/upstream/model')
    }
  }
  return { provider, model }
}
