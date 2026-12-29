// The delegate tool: lets a run hand a piece of work to a smaller, separate run.
//
// A child sees the parent's current files but never writes to them. It gets its own
// journal and sandbox, and its budget is set aside from the parent's before it
// starts, so parent and children together stay within one limit.

const MAX_AGENTS = 16
const MAX_TASK_BYTES = 32_768
const MAX_SUMMARY_CHARS = 8000
const MAX_PATCH_BYTES = 32_768
/** Less than this cannot pay for one model call. */
const MIN_BUDGET_MICROS = 1000
const OPTIONS = new Set([
  'description', 'model', 'provider', 'readOnly', 'maxCalls', 'budget', 'pricing', 'schema', 'sandbox', 'test', 'exec',
  'tools', 'mcp', 'github', 'wallSeconds', 'maxOutputTokens', 'instructions', 'subagents', 'skills'
])

export function validateSubagents(subagents, maxDepth) {
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 5) throw new TypeError('maxDepth must be an integer from 1 to 5')
  const entries = subagents && typeof subagents === 'object' && !Array.isArray(subagents) ? Object.entries(subagents) : []
  if (!entries.length || entries.length > MAX_AGENTS) throw new TypeError(`subagents must name 1 to ${MAX_AGENTS} agents`)
  for (const [name, agent] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) throw new TypeError(`Invalid subagent name '${name}'`)
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) throw new TypeError(`subagents.${name} must be an object`)
    const unknown = Object.keys(agent).find(key => !OPTIONS.has(key))
    if (unknown) throw new TypeError(`Unknown option '${unknown}' in subagents.${name}`)
    if (agent.budget !== undefined && !(Number.isFinite(agent.budget) && agent.budget > 0)) {
      throw new TypeError(`subagents.${name}.budget must be a positive number of USD`)
    }
  }
}

/**
 * @param {{
 *   subagents: Record<string, any>,
 *   runChild: (task: string, options: Record<string, any>) => Promise<Record<string, any>>,
 *   budgeted: boolean,
 *   inSandbox: boolean
 * }} options `runChild` starts a run with the parent's settings under the ones given.
 */
export function createDelegateTool({ subagents, runChild, budgeted, inSandbox }) {
  const names = Object.keys(subagents)
  const about = names.map(name => {
    const { description, readOnly } = subagents[name]
    return `${name}${readOnly ? ' (read only)' : ''}${description ? `: ${description}` : ''}`
  }).join('; ')
  return {
    name: 'delegate',
    description: `Give a self-contained piece of work to another agent and get back its summary. It sees ${inSandbox ? 'the original files, without your edits,' : 'the current files'} and none of this conversation, and its edits are returned as a patch and not applied. Agents: ${about}`,
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: names, description: 'Which agent to use.' },
        task: { type: 'string', description: 'Complete instructions, with every fact the agent needs.' }
      },
      required: ['agent', 'task'],
      additionalProperties: false
    },
    async execute({ agent: name, task }, { signal, files, workspace, purse, remainingMs = 300_000 }) {
      if (!Object.hasOwn(subagents, name)) return { error: 'unknown_agent', message: `agent must be one of ${names.join(', ')}` }
      if (typeof task !== 'string' || !task.trim() || Buffer.byteLength(task) > MAX_TASK_BYTES) {
        return { error: 'invalid_task', message: `task must be 1 to ${MAX_TASK_BYTES} bytes of text` }
      }
      const { description, instructions, budget, wallSeconds = 300, ...options } = subagents[name]
      const granted = purse.take(budget === undefined ? undefined : Math.round(budget * 1e6))
      if (granted < MIN_BUDGET_MICROS) {
        purse.settle(granted, 0)
        return { error: 'budget_exhausted', message: 'The remaining budget does not cover another agent.' }
      }
      const limited = granted !== Infinity
      let used = 0
      try {
        const result = await runChild(instructions ? `${instructions}\n\n${task}` : task, {
          ...options,
          ...(workspace ? { workspaceSource: workspace } : { files }),
          ...(limited && { budget: granted / 1e6 }),
          wallSeconds: Math.max(1, Math.min(wallSeconds, Math.floor(remainingMs / 1000))),
          signal
        })
        used = result.usage?.inferenceMicrosUSD === undefined || result.usage.inferenceMicrosUSD === null
          ? 0 : result.usage.inferenceMicrosUSD + (result.usage.delegatedMicrosUSD ?? 0)
        const { patch = '' } = result
        const fits = Buffer.byteLength(patch) <= MAX_PATCH_BYTES
        return {
          agent: name, ok: result.ok, outcome: result.outcome,
          summary: (result.summary ?? result.reason ?? '').slice(0, MAX_SUMMARY_CHARS),
          ...(result.data !== undefined && { data: result.data }),
          ...(result.changedFiles?.length && {
            changedFiles: result.changedFiles,
            ...(fits ? { patch } : { patchOmitted: 'The patch is too large to return.' })
          }),
          modelCalls: result.usage?.modelCalls,
          ...(budgeted && { costUSD: used / 1e6 })
        }
      } catch (error) {
        // What a failed run spent is unknown, so count everything it could have.
        used = limited ? granted : 0
        return { error: 'delegate_failed', message: signal?.aborted ? 'The run was cancelled.' : `The ${name} agent could not run: ${error?.message ?? 'unknown error'}` }
      } finally {
        purse.settle(granted, used)
      }
    }
  }
}
