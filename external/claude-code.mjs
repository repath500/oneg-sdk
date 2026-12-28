import { createCustomHarness } from './cli.mjs'
import { fail } from './rpc.mjs'

export const claudeCode = createCustomHarness({
  id: 'claude-code',
  buildInvocation({ prompt, model, baseUrl, token, writable, shell, allowCreateDelete }) {
    if (!allowCreateDelete && writable.some(path => /[()*?\[\]!,\s]/.test(path))) {
      fail('invalid_input', 'Claude Code requires literal writable paths')
    }
    const edits = allowCreateDelete ? ['Edit', 'Write'] : writable.map(path => `Edit(./${path})`)
    const tools = ['Read', 'Glob', 'Grep', ...edits, ...(shell === 'enabled' ? ['Bash'] : [])]
    return {
      command: 'claude', stdin: prompt,
      args: ['--print', '--verbose', '--output-format', 'stream-json', '--model', model,
        '--permission-mode', 'dontAsk', '--no-session-persistence', '--setting-sources', '',
        '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--tools', 'Read,Glob,Grep,Edit,Write' + (shell === 'enabled' ? ',Bash' : ''),
        '--allowedTools', ...tools],
      env: { ANTHROPIC_BASE_URL: baseUrl.replace(/\/v1\/?$/, ''), ANTHROPIC_AUTH_TOKEN: token,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }
    }
  },
  parseOutput(stdout) {
    const result = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).at(-1)
    return result?.type === 'result' && result.subtype === 'success' && !result.is_error
  }
})
