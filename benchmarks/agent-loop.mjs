// Run from cloud-agent after make build. Compare against a source archive:
// base=$(mktemp -d)
// git archive e0ce941cb76ca4b8892dfca550c9760c5f8faba5 . | tar -x -C "$base"
// cp -R bin "$base/"   # native code unchanged in this comparison
// node benchmarks/agent-loop.mjs "$base"
// Scripted decisions are assumptions. Real behavior, latency and cost need live validation.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { folderSandbox } from '../tests/support.mjs'

const file = 'lib/double.mjs'
const source = 'export const double = n => n + 2'
const task = 'Fix double in lib/double.mjs to multiply by two. Follow README.md.'
const files = { [file]: source, 'README.md': 'Support negative numbers and fractions.' }
const recipe = { cmd: 'node', args: ['--input-type=module', '-e',
  `import {double} from './${file}'; for (const n of [-1,0,0.5,4]) if (double(n) !== 2*n) process.exit(1)`] }
const bytes = value => Buffer.byteLength(JSON.stringify(value))

async function measure(root, scenario, repoMap) {
  const load = path => import(pathToFileURL(resolve(root, path)))
  const { createProvider } = await load('providers/index.mjs')
  const { createCloudHost } = await load('host/cloud.mjs')
  const { createClient } = await load('client/index.mjs')
  let turns = 0, prompt = 0, output = 0, previous = 'n + 2', edits = 0
  function reply(messages) {
    const call = (name, args) => ({ role: 'assistant', content: null, tool_calls: [
      { id: 'tool' + turns, type: 'function', function: { name, arguments: JSON.stringify(args) } }
    ] })
    const called = name => messages.some(m => m.tool_calls?.some(t => t.function.name === name))
    const context = messages[1].content
    if (!context.includes('Repository map.') && !context.includes(source) && !called('list')) return call('list', {})
    if (!(context.includes(source) && context.includes(files['README.md'])) && !called('read_many')) {
      return call('read_many', { paths: Object.keys(files) })
    }
    const loop = scenario === 'cycle'
    if (!edits || (loop && messages.findLast(m => m.role === 'assistant')?.tool_calls?.[0].function.name === 'exec')) {
      const after = 'n * 2 /* revision ' + ++edits + ' */'
      const patch = call('apply_patch', { path: file, before: previous, after })
      previous = after
      return patch
    }
    if (loop || (!called('exec') && !messages[0].content.includes('host checks the final tree'))) {
      return call('exec', { cmd: 'node', args: ['--input-type=module', '-e',
        `import {double} from './${file}'; if (double(-3) !== -6) process.exit(1)`] })
    }
    return { role: 'assistant', content: 'Fixed double to multiply by two.' }
  }

  const provider = createProvider({ id: 'openrouter', apiKey: 'offline', upstream: 'test',
    fetch: async (_, init) => {
      const { messages, tools } = JSON.parse(init.body)
      turns++
      prompt += bytes({ messages, tools })
      const message = reply(messages)
      output += bytes(message)
      return Response.json({ model: 'm', choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 } })
    }
  })
  const sandbox = folderSandbox()
  const host = createCloudHost({ routes: [{
    revision: 'offline', repository: 'examples/math', files, writable: [file], task, recipe,
    model: 'm', provider, sandbox, finalOnly: true, maxRepairRounds: 1, exec: { allow: ['node'] },
    parallelReads: true, writeFile: true, glob: true, lineReads: true, optionalPatchDigest: true,
    multiTool: true, recoverableErrors: true, modelCalls: 24, repoMap, concisePrompt: repoMap
  }] })
  try {
    const job = await createClient({ baseUrl: 'https://test.invalid/v1', fetch: host.fetch })
      .run(host.specs[0], { idempotencyKey: 'offline' })
    await host.drain(job.id)
    const result = await job.result()
    assert.equal(result.outcome, 'succeeded', JSON.stringify(result))
    assert.equal(result.verification.status, 'passed')
    assert.equal(turns, result.usage.modelCalls)
    assert.equal(result.generation, edits)
    assert.deepEqual(sandbox.stats.runs.at(-1), [recipe.cmd, ...recipe.args])
    return { scenario, turns, prompt, output, termination: turns === 24 ? 'cap + passed' :
      result.summary ? 'summary + passed' : 'early check passed' }
  } finally { host.close() }
}

const rows = []
for (const [scenario, map] of [['unmapped', false], ['mapped', true], ['cycle', false]]) {
  if (process.argv[2]) rows.push({ version: 'before', ...await measure(process.argv[2], scenario, map) })
  rows.push({ version: 'after', ...await measure(import.meta.dirname + '/..', scenario, map) })
}
console.table(rows)
console.log('Cumulative JSON bytes for messages + tools and assistant replies. Scripted model behavior needs live validation.')
