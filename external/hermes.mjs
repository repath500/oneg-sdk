import { createCustomHarness } from './cli.mjs'

// Hermes Agent by Nous Research, https://hermesagent.com (`hermes` binary).
export const hermes = createCustomHarness({
  id: 'hermes',
  buildInvocation({ prompt, cwd, model, baseUrl, token, shell, contextTokens = 128_000 }) {
    return {
      command: 'hermes',
      args: ['--ignore-rules', '--toolsets', shell === 'enabled' ? 'file,terminal' : 'file',
        '--oneshot=Task: ' + prompt], // A leading / would name a Hermes command.
      env: { RELAY_TOKEN: token, HERMES_WRITE_SAFE_ROOT: cwd, HERMES_DISABLE_LAZY_INSTALLS: '1', NO_COLOR: '1' },
      files: {
        // JSON is valid YAML.
        '.hermes/config.yaml': JSON.stringify({
          model: { default: model, provider: 'relay', context_length: contextTokens },
          providers: { relay: { base_url: baseUrl, key_env: 'RELAY_TOKEN', api_mode: 'chat_completions' } },
          memory: { memory_enabled: false, user_profile_enabled: false },
          // A title would spend an extra model call.
          auxiliary: { title_generation: { enabled: false } }
        })
      }
    }
  },
  // Hermes prints only its last message, and exits 0 only for a completed turn.
  parseOutput: stdout => !!stdout.trim()
})
