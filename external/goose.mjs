import { createCustomHarness } from './cli.mjs'
import { fail } from './rpc.mjs'

export const goose = createCustomHarness({
  id: 'goose',
  buildInvocation({ prompt, model, token, baseUrl, shell }) {
    // The developer extension bundles file editing with shell execution.
    if (shell !== 'enabled') fail('unsupported', 'Goose developer tools require shell access')
    return {
      command: 'goose',
      args: ['run', '--no-session', '--with-builtin', 'developer', '--text=' + prompt],
      env: { GOOSE_PROVIDER: 'openai', GOOSE_MODEL: model, GOOSE_MODE: 'auto',
        OPENAI_API_KEY: token, OPENAI_BASE_URL: baseUrl, OPENAI_HOST: new URL(baseUrl).origin,
        OPENAI_BASE_PATH: new URL(baseUrl).pathname.slice(1) + '/chat/completions' }
    }
  },
  parseOutput: stdout => !!stdout.trim()
})
