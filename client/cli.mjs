#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createClient, isCloudAgentError } from './index.mjs'
import { UsageError, localUsage, runLocal } from './local.mjs'

const usage = `${localUsage}

With a server (CLOUD_AGENT_URL and CLOUD_AGENT_TOKEN):

oneg plan <spec.json>
oneg start <plan-id> <digest> <launch-key>
oneg recover <launch-key>
oneg list [phase]
oneg inspect <run-id>
oneg events <run-id> [after]
oneg stream <run-id> [after]
oneg wait <run-id> [max-wait-ms]
oneg result <run-id>
oneg patch <run-id>
oneg handoff <run-id> <spec.json> <launch-key>
oneg interrupt <run-id> <operation-id>
oneg cancel <run-id>`

const COMMANDS = ['plan', 'start', 'recover', 'list', 'inspect', 'events', 'stream', 'wait', 'result', 'patch', 'handoff', 'interrupt', 'cancel']

// A single bare word is more likely a mistyped command than a task, and a run costs
// money. `oneg run <word>` still accepts one.
function isTask([first, ...rest]) {
  if (first === 'run') return true
  if (process.env.CLOUD_AGENT_URL || !first || first === '--help' || COMMANDS.includes(first)) return false
  return [first, ...rest].some(argument => /\s/.test(argument.trim()) && !argument.startsWith('--'))
}

async function local(args) {
  const controller = new AbortController()
  // The first Ctrl-C cancels the run and closes its sandbox. The second one quits.
  const stop = () => { process.stderr.write('\nCancelling. Press Ctrl-C again to quit at once.\n'); controller.abort() }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    return await runLocal(args, { signal: controller.signal })
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\nSee oneg --help`)
      return 2
    }
    console.error(error?.message ?? 'The run failed')
    return controller.signal.aborted ? 6 : 5
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

const print = data => process.stdout.write(JSON.stringify(data) + '\n')
async function main([command, value, ...args]) {
  const count = {
    plan: 0, start: 2, recover: 0, list: 0, inspect: 0,
    events: 0, stream: 0, wait: 0, result: 0, patch: 0,
    handoff: 2, interrupt: 1, cancel: 0
  }
  const optional = new Set(['list', 'events', 'stream', 'wait'])
  if (command === '--help') { console.log(usage); return 0 }
  const missingValue = !value && command !== 'list'
  const wrongArity = !Object.hasOwn(count, command) ||
    (command === 'list' ? args.length > 0 :
      (args.length !== count[command] && !(optional.has(command) && args.length === 1)))
  if (missingValue || wrongArity) {
    console.error(usage)
    return 2
  }
  const { CLOUD_AGENT_URL: baseUrl, CLOUD_AGENT_TOKEN: token } = process.env
  if (!baseUrl || !token) throw new TypeError('Missing client configuration')
  const url = new URL(baseUrl)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) {
    throw new TypeError('HTTPS or loopback URL required')
  }
  const { plans, runs } = createClient({ baseUrl, token, timeoutMs: 15000 })
  if (command === 'plan') {
    const plan = await plans.resolve(JSON.parse(readFileSync(value, 'utf8')))
    print(plan)
    return plan.ready ? 0 : 2
  }
  if (command === 'start') {
    const run = await runs.start({ planId: value, digest: args[0] }, { idempotencyKey: args[1] })
    print(run.snapshot)
    return 0
  }
  if (command === 'list') {
    print(await runs.list(value ? { phase: value } : {}))
    return 0
  }
  const run = command === 'recover' ? await runs.getByKey(value) : await runs.get(value)
  if (command === 'events') {
    for await (const event of run.events({ after: Number(args[0] ?? 0) })) print(event)
  } else if (command === 'stream') {
    for await (const event of run.stream({ after: Number(args[0] ?? 0) })) print(event)
  } else if (command === 'handoff') {
    const spec = JSON.parse(readFileSync(args[0], 'utf8'))
    const next = await run.handoff(spec, { idempotencyKey: args[1] })
    print(next.snapshot)
  } else if (command === 'interrupt') {
    print(await run.interrupt(args[0]))
  } else if (command === 'cancel') {
    print(await run.cancel())
  } else if (command === 'result' || command === 'patch' || command === 'wait') {
    const result = command === 'wait'
      ? await run.wait(args[0] !== undefined ? { maxWaitMs: Number(args[0]) } : {})
      : await run.result()
    if (command === 'result' || command === 'wait') print(result)
    if (result.pending) return 7
    if (['interrupted', 'expired', 'cancelled'].includes(result.outcome)) return 6
    if (result.outcome !== 'succeeded' || result.verification?.status !== 'passed') return 4
    if (command === 'patch') {
      if (typeof result.patch !== 'string') return 4
      process.stdout.write(result.patch)
    }
  } else print(run.snapshot)
  return 0
}

const args = process.argv.slice(2)
try {
  process.exitCode = isTask(args) ? await local(args[0] === 'run' ? args.slice(1) : args) : await main(args)
} catch (cause) {
  const api = isCloudAgentError(cause)
  console.error(JSON.stringify({ code: api ? cause.code : 'INVALID_INPUT', status: api ? cause.status : undefined }))
  process.exitCode = !api ? 2 : [401, 403].includes(cause.status) ? 3 :
    cause.status === null || cause.status >= 500 ? 5 : 2
}
