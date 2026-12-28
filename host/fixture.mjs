// A deliberately tiny, non-executable repository. The protected verifier and
// original source are never part of the model's writable workspace.
import { digest, exportChanges } from './workspace.mjs'
export { digest }
const path = 'src/units.json'
const original = '{\n  "minute": 60,\n  "hour": 360\n}\n'
export const fixtureSpec = {
  harness: { id: 'blood' }, sandbox: { id: 'memory' },
  model: { id: 'scripted' }, provider: { id: 'fixture' },
  source: { repository: 'fixture/units', commit: digest(original) },
  task: { text: 'Correct the seconds in an hour without changing minutes.' },
  policy: { profile: 'patch-only', allowedPaths: [path] },
  verification: { suite: 'units-v1', required: true },
  limits: { modelCalls: 8 }
}
Object.freeze(fixtureSpec.policy.allowedPaths)
for (const field of Object.values(fixtureSpec)) Object.freeze(field)
Object.freeze(fixtureSpec)

export function checkout() {
  return { [path]: original }
}

export function verify(files) {
  let units
  try { units = JSON.parse(files[path]) } catch { return { status: 'failed', error: 'Invalid JSON' } }
  const passed = units?.minute === 60 && units?.hour === 3600 && Object.keys(units).length === 2
  return { status: passed ? 'passed' : 'failed', suite: 'units-v1', tree: digest(files[path]) }
}

const call = (callId, name, input) => ({ kind: 'call', callId, name, args: JSON.stringify(input) })

// A deterministic model double. Each subsequent decision uses a committed result.
export function scriptedModel(facts) {
  const results = facts.filter(f => f.kind === 'result')
  const last = results.at(-1)
  if (!last) return call('c1', 'read', { path })
  const output = JSON.parse(last.args)
  switch (last.callId) {
    case 'c1': {
      const units = JSON.parse(output.text)
      return call('c2', 'apply_patch', {
        path, expected: output.digest, before: '"hour": ' + units.hour, after: '"hour": ' + (60 * units.minute)
      })
    }
    case 'c2': return call('c3', 'run_recipe', { recipe: 'units-v1' })
    case 'c3': return { kind: 'done', callId: '', name: '', args: 'Unit checks ' + output.status }
    default: throw new Error('Unexpected fixture response')
  }
}

export function execute(files, action) {
  const args = JSON.parse(action.args)
  if (action.name === 'run_recipe' && args?.recipe === 'units-v1') return verify(files)
  if (args?.path !== path) throw new Error('Path outside fixture')
  const text = files[path]
  if (action.name === 'read') return { text, digest: digest(text) }
  if (action.name !== 'apply_patch') throw new Error('Tool not allowed by fixture')
  const { expected, before, after } = args
  if (expected !== digest(text)) throw new Error('Stale edit')
  if (typeof before !== 'string' || typeof after !== 'string' || !before ||
      text.split(before).length !== 2 || /[\r\n]/.test(before + after)) {
    throw new Error('Expected one matching inline edit')
  }
  const updated = text.replace(before, () => after)
  if (Buffer.byteLength(updated) > 4096) throw new Error('Fixture size exceeded')
  files[path] = updated
  return { digest: digest(updated) }
}

export function exportPatch(files) {
  return exportChanges(checkout(), files)
}
