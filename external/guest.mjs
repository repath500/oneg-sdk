import { fail } from './rpc.mjs'

// Versions whose wire behavior was exercised by smoke.mjs.
export const TESTED_VERSIONS = Object.freeze({ opencode: '1.19.6', codex: '0.180.0' })

const DISABLED_CODEX_FEATURES = [
  'shell_tool', 'unified_exec', 'multi_agent_v2', 'goals', 'apps', 'plugins', 'remote_plugin',
  'hooks', 'image_generation', 'browser_use', 'computer_use', 'in_app_browser', 'view_image', 'tool_suggest',
  'sleep_tool', 'memories', 'skill_mcp_dependency_install', 'statsig_gates', 'daemon_auto_start', 'daemon_updates'
]

// Reviewed launch settings for the isolated guest. This starts nothing and takes
// only the NAME of the variable that will hold the run-scoped relay token.
export function guestConfig({
  id, model, writable, baseUrl, home, cwd, tokenEnv = 'MODEL_RELAY_TOKEN', modelProvider = 'relay',
  contextTokens = 128000, maxOutputTokens = 2048, shell = 'disabled', allowCreateDelete = false
}) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(tokenEnv) || !/^[a-z][a-z0-9_-]*$/.test(modelProvider)) {
    fail('invalid_input', 'Invalid relay token variable or provider name')
  }
  const url = new URL(baseUrl)
  if (url.username || url.password) fail('invalid_input', 'Relay URL must not contain credentials')
  if (id === 'opencode') {
    // "ask" sends every other edit to the host, which knows the read-only files.
    const only = { '*': allowCreateDelete ? 'ask' : 'deny' }
    for (const path of writable) {
      if (/[*?]/.test(path)) fail('invalid_input', 'Writable paths cannot contain wildcards')
      // OpenCode matches paths relative to the Git worktree, or to / without one.
      only[path] = only[`${cwd}/${path}`.slice(1)] = 'allow'
    }
    return {
      command: 'opencode', args: ['acp', '--pure', '--cwd', cwd], files: {},
      env: {
        HOME: home, XDG_CONFIG_HOME: `${home}/config`, XDG_DATA_HOME: `${home}/data`,
        XDG_CACHE_HOME: `${home}/cache`, XDG_STATE_HOME: `${home}/state`,
        OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_DISABLE_LSP_DOWNLOAD: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          autoupdate: false, share: 'disabled', snapshot: false, enabled_providers: [modelProvider],
          model: `${modelProvider}/${model}`, small_model: `${modelProvider}/${model}`,
          permission: { '*': 'deny', read: 'allow', list: 'allow', glob: 'allow', grep: 'allow', edit: only,
            ...(shell === 'enabled' && { bash: 'allow' }) },
          // Title generation would spend an extra model call.
          agent: { title: { disable: true } },
          provider: {
            [modelProvider]: {
              npm: '@ai-sdk/openai-compatible', options: { baseURL: baseUrl, apiKey: `{env:${tokenEnv}}` },
              models: { [model]: { name: model, limit: { context: contextTokens, output: maxOutputTokens } } }
            }
          }
        })
      }
    }
  }
  if (id !== 'codex') fail('invalid_input', 'Unknown external harness')
  const toml = JSON.stringify
  const disabled = DISABLED_CODEX_FEATURES.filter(name =>
    shell !== 'enabled' || !['shell_tool', 'unified_exec'].includes(name))
  return {
    command: 'codex', args: ['app-server'], env: { HOME: home, CODEX_HOME: `${home}/codex` },
    files: {
      [`${home}/codex/config.toml`]: [
        `model = ${toml(model)}`, `model_provider = ${toml(modelProvider)}`,
        'approval_policy = "never"', 'sandbox_mode = "workspace-write"', 'web_search = "disabled"',
        'check_for_update_on_startup = false', 'project_doc_max_bytes = 0',
        '[sandbox_workspace_write]', 'network_access = false', 'writable_roots = []',
        'exclude_tmpdir_env_var = true', 'exclude_slash_tmp = true',
        '[agents]', 'enabled = false', '[analytics]', 'enabled = false',
        '[features]', ...disabled.map(name => `${name} = false`),
        `[model_providers.${modelProvider}]`, 'name = "Run relay"', `base_url = ${toml(baseUrl)}`,
        `env_key = ${toml(tokenEnv)}`, 'wire_api = "responses"', 'supports_websockets = false',
        'request_max_retries = 0', 'stream_max_retries = 0', ''
      ].join('\n')
    }
  }
}
