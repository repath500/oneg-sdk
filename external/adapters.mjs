import { aider } from './aider.mjs'
import { amp } from './amp.mjs'
import { claudeCode } from './claude-code.mjs'
import { critiqueCode } from './critique-code.mjs'
import { goose } from './goose.mjs'
import { hermes } from './hermes.mjs'
import { openclaw } from './openclaw.mjs'
import { pi } from './pi.mjs'
import { createCustomHarness } from './cli.mjs'
import { fail } from './rpc.mjs'

export { aider, amp, claudeCode, critiqueCode, goose, hermes, openclaw, pi, createCustomHarness }

const builtins = new Map([aider, amp, claudeCode, critiqueCode, goose, hermes, openclaw, pi].map(adapter => [adapter.id, adapter]))

export function resolveCli(value) {
  if (typeof value === 'string') return builtins.get(value)
  if (value && builtins.has(value.id) && value !== builtins.get(value.id)) fail('invalid_input', 'Reserved CLI id')
  return value && (builtins.get(value.id) ?? createCustomHarness(value))
}
