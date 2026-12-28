import { createCustomHarness } from './cli.mjs'
import { fail } from './rpc.mjs'

export { createCustomHarness }

// Amp speaks its own service protocol. The session must supply an Amp broker.
export const amp = createCustomHarness({
  id: 'amp',
  buildInvocation({ prompt, baseUrl, token, shell }) {
    if (shell !== 'enabled') fail('unsupported', 'Amp execute mode requires shell access')
    return {
      command: 'amp', args: ['--execute', '--stream-json'], stdin: prompt,
      env: { AMP_URL: baseUrl, AMP_API_KEY: token }
    }
  },
  parseOutput(stdout) {
    const result = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).at(-1)
    return result?.type === 'result' && !result.is_error && result.subtype === 'success'
  }
})
