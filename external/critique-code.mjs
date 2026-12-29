import { createCustomHarness } from './cli.mjs'
import { fail } from './rpc.mjs'

// CritiqueCode (@critiquedotsh/harness, https://github.com/repath500/critique-code)
// runs a controller-owned author, forced review, and verified repair loop.
export const critiqueCode = createCustomHarness({
  id: 'critique-code',
  buildInvocation({ prompt, cwd, model, baseUrl, token, shell }) {
    if (shell !== 'enabled') fail('unsupported', 'CritiqueCode requires shell access')
    const relayBase = baseUrl.replace(/\/+$/, '')
    return {
      command: 'critique-code',
      args: ['chat', '--new', '--json', '--cwd', cwd, '--models', model, '--intent', prompt],
      env: {
        CRITIQUE_INFERENCE_BASE_URL: relayBase,
        CRITIQUE_API_KEY: token,
        OPENROUTER_BASE_URL: relayBase,
        OPENROUTER_API_KEY: token,
        OPENAI_BASE_URL: relayBase,
        OPENAI_API_KEY: token,
        CRITIQUE_CODE_OPENAI_ENDPOINTS: JSON.stringify([
          { id: 'relay', name: 'ONeg Relay', base_url: relayBase, api_key: token, models: [model] }
        ]),
        CRITIQUE_CODE_TUI: 'plain',
        NO_COLOR: '1'
      }
    }
  },
  parseOutput(stdout) {
    const lines = stdout.trim().split('\n').map(line => line.trim()).filter(Boolean)
    if (!lines.length) return false
    const envelope = JSON.parse(lines.at(-1))
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return false
    if (envelope.schema_version === 'critique.author-headless-result.v1') {
      return envelope.termination === 'complete'
    }
    if (envelope.schema_version !== 'critique.code-cli.v1') return false
    if (envelope.kind === 'kernel_required') return false
    if (envelope.status === 'blocked' || envelope.status === 'infrastructure_error') return false
    if (envelope.finalization !== undefined) return envelope.finalization === 'complete'
    return envelope.command === 'chat' && !envelope.limitation
  }
})
