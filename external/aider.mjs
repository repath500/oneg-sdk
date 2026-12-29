import { fail } from './rpc.mjs'
import { createCustomHarness } from './cli.mjs'

export const aider = createCustomHarness({
  id: 'aider',
  buildInvocation({ prompt, model, token, baseUrl, writable, readOnly, shell }) {
    // Aider discovers these in cwd even when explicit config paths are set.
    if ([...writable, ...readOnly].some(path => /^\.(env$|aider[.-])/.test(path))) {
      fail('unsupported', 'Aider cannot safely load project configuration from the workspace')
    }
    return {
      command: 'aider',
      args: ['--yes-always', '--no-auto-commits', '--no-git', '--no-check-update', '--no-analytics',
        '--no-auto-lint', '--no-suggest-shell-commands', '--no-stream', '--no-pretty',
        // No --config: Aider refuses an empty file. HOME is new and cwd was checked above, so there is none to load.
        '--env-file', '/dev/null', '--chat-history-file', '/dev/null',
        '--input-history-file', '/dev/null', '--model', 'openai/' + model, '--openai-api-base', baseUrl,
        ...(shell === 'disabled' ? ['--no-auto-test'] : []),
        ...readOnly.flatMap(path => ['--read', './' + path]), '--message=Task: ' + prompt, '--', ...writable.map(path => './' + path)],
      env: { OPENAI_API_KEY: token, OPENAI_API_BASE: baseUrl, LITELLM_LOCAL_MODEL_COST_MAP: 'True' }
    }
  },
  parseOutput: stdout => !!stdout.trim()
})
