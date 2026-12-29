import { createCustomHarness } from './cli.mjs'

// OpenClaw, https://openclaw.ai (`openclaw` binary). `agent exec` runs one turn without its gateway.
export const openclaw = createCustomHarness({
  id: 'openclaw',
  buildInvocation({ prompt, cwd, model, baseUrl, token, shell, contextTokens = 128_000, maxOutputTokens = 8192 }) {
    const config = {
      models: { mode: 'replace', providers: { relay: {
        baseUrl, api: 'openai-completions', apiKey: { source: 'env', provider: 'default', id: 'RELAY_TOKEN' },
        models: [{ id: model, name: model, reasoning: false, input: ['text'], contextWindow: contextTokens, maxTokens: maxOutputTokens }]
      } } },
      tools: {
        toolSearch: false, fs: { workspaceOnly: true },
        allow: ['read', 'write', 'edit', 'apply_patch', ...(shell === 'enabled' ? ['exec', 'process'] : [])]
      },
      agents: { defaults: { contextInjection: 'never' } }
    }
    return {
      command: 'openclaw',
      args: ['agent', 'exec', '--isolated', '--config-override', JSON.stringify(config), '--model', 'relay/' + model,
        '--message-file', '-', '--cwd', cwd, '--json'],
      stdin: prompt,
      env: { RELAY_TOKEN: token, OPENCLAW_OFFLINE: '1', OPENCLAW_NO_AUTO_UPDATE: '1', NO_COLOR: '1' }
    }
  },
  parseOutput(stdout) {
    const result = JSON.parse(stdout)
    return result?.ok === true && result.status === 'ok'
  }
})
