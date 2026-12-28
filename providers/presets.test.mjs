import test from 'node:test'
import assert from 'node:assert/strict'
import { createProvider, parseModelSpec, PROVIDER_PRESETS, SUPPORTED_PROVIDERS } from './index.mjs'

test('model shorthand preserves nested names, tags and OpenRouter pins', () => {
  for (const [provider, model] of [['anthropic', 'claude-sonnet-4-6'], ['groq', 'llama-3.3-70b-versatile'],
    ['ollama', 'qwen2.5-coder:32b'], ['fireworks', 'accounts/fireworks/models/name']]) {
    assert.deepEqual(parseModelSpec(provider + '/' + model), { provider, model })
  }
  assert.deepEqual(parseModelSpec('openrouter/tencent/hy4.1-flash'),
    { provider: 'openrouter', model: 'tencent/hy4.1-flash', upstream: 'tencent' })
  for (const spec of [null, 'unknown-provider/m', 'constructor/m', 'groq/', 'groq', 'openrouter/m', 'groq/a//b', 'groq/x\n']) {
    assert.throws(() => parseModelSpec(spec), TypeError)
  }
})

for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
  test(id + ' uses its own ID, credentials and validated Chat Completions endpoint', async () => {
    assert.ok(SUPPORTED_PROVIDERS.includes(id))
    assert.equal(preset.apiKeyEnv, id.toUpperCase() + '_API_KEY')
    const local = ['ollama', 'lmstudio'].includes(id)
    if (!local) assert.throws(() => createProvider({ id }), TypeError)
    assert.throws(() => createProvider({ id, apiKey: 'key', baseUrl: 'http://example.org' }), TypeError)
    for (const baseUrl of [undefined, 'https://proxy.test/v1/']) {
      const apiKey = local && !baseUrl ? undefined : 'key'
      const provider = createProvider({ id, apiKey, baseUrl, fetch: async (url, init) => {
        assert.equal(url, (baseUrl || preset.baseUrl).replace(/\/$/, '') + '/chat/completions')
        assert.equal(init.headers.Authorization, apiKey && 'Bearer key')
        assert.equal(JSON.parse(init.body).max_tokens, 8)
        return Response.json({ model: 'm', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 } })
      } })
      assert.equal(provider.id, id)
      assert.equal((await provider.complete({ task: 'test', model: 'm', facts: [], maxOutputTokens: 8 })).fact.args, 'ok')
    }
  })
}
