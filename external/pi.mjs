import { createCustomHarness, jsonLines } from './cli.mjs'

// Pi, https://pi.dev (@earendil-works/pi-coding-agent, `pi` binary).
export const pi = createCustomHarness({
  id: 'pi',
  buildInvocation({ prompt, model, baseUrl, token, shell, contextTokens = 128_000, maxOutputTokens = 8192 }) {
    return {
      command: 'pi',
      args: ['--mode', 'json', '--no-session', '--offline', '--no-approve', '--no-extensions', '--no-skills',
        '--no-prompt-templates', '--no-themes', '--no-context-files',
        '--tools', ['read', 'edit', 'write', 'grep', 'find', 'ls', ...(shell === 'enabled' ? ['bash'] : [])].join(','),
        '--provider', 'relay', '--model', model],
      stdin: prompt, // As an argument, a leading @ would name a file to attach.
      env: { PI_OFFLINE: '1', RELAY_TOKEN: token },
      files: {
        '.pi/agent/models.json': JSON.stringify({ providers: { relay: {
          baseUrl, api: 'openai-completions', apiKey: '$RELAY_TOKEN',
          compat: { supportsDeveloperRole: false, supportsStore: false },
          models: [{ id: model, name: model, contextWindow: contextTokens, maxTokens: maxOutputTokens }]
        } } })
      }
    }
  },
  // Pi exits 0 after a model error, so the last assistant message decides.
  parseOutput(stdout) {
    const events = jsonLines(stdout)
    const last = events.findLast(event => event.type === 'message_end' && event.message?.role === 'assistant')
    return last?.message.stopReason === 'stop' && events.at(-1).type === 'agent_settled' && events.at(-1).aborted !== true
  }
})
