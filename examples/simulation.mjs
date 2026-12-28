// Feed wire-format responses to the real provider adapter. This module never
// contacts a provider or evaluates a command, even when credentials are set.
import { createProvider } from '../providers/index.mjs'
import { unitsRoute } from './units.mjs'

const tool = (id, name, args) => ({
  role: 'assistant', content: null,
  tool_calls: [{ type: 'function', id, function: { name, arguments: JSON.stringify(args) } }]
})

export async function scriptedFetch(url, options) {
  const { messages, model } = JSON.parse(options.body)
  const last = messages.at(-1)
  let message
  if (last.role === 'user') message = tool('c1', 'list', {})
  else {
    const output = JSON.parse(last.content)
    switch (last.tool_call_id) {
      case 'c1': message = tool('c2', 'search', { query: 'hour' }); break
      case 'c2': message = tool('c3', 'read', { path: output.matches[0].path }); break
      case 'c3': message = tool('c4', 'apply_patch', {
        path: 'units.json', expected: output.digest, before: '"hour":360}', after: '"hour":3600}'
      }); break
      case 'c4': message = tool('c5', 'run_recipe', { recipe: 'verify' }); break
      case 'c5': message = { role: 'assistant', content: 'Verification ' + output.status }; break
      default: throw new Error('Unrecognized simulated request')
    }
  }
  return Response.json({
    model, choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
  })
}

export function simulation(id = 'openai-direct', sandboxId = 'e2b') {
  const provider = createProvider({
    id, apiKey: 'simulation-only', fetch: scriptedFetch, upstream: id === 'openrouter' ? 'openai' : undefined
  })
  let vm = 0
  return unitsRoute(provider, {
    id: sandboxId,
    async create() {
      let files
      return {
        id: 'simulated-' + ++vm,
        async writeFiles(input) { files = { ...input } },
        async readFile(path) { return files[path] },
        async run() {
          const data = JSON.parse(files['units.json'])
          const ok = data.minute === 60 && data.hour === 3600 && Object.keys(data).length === 2
          return { exitCode: ok ? 0 : 1, stdout: '', stderr: '' }
        },
        async close() { files = undefined }
      }
    }
  }, 'simulated-model')
}
