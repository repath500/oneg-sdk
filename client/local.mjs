// `oneg "task"`: one agent run from the terminal, without a server.
//
// Progress goes to stderr and the outcome to stdout, so the output can be piped.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

export const localUsage = `oneg "<task>" [options]      Run an agent here. Same as: oneg run "<task>"

  --model <id>             openrouter/vendor/model, anthropic/model, ... (or ONEG_MODEL)
  --provider <id>          Model provider (default: from the model or the environment)
  --sandbox <id[:tier]>    boat, vercel, e2b, daytona, fly, modal, docker (or ONEG_SANDBOX)
  --dir <path>             Folder to work on (default: the current one)
  --repo <owner/repo>      Work on a GitHub repository in the sandbox instead
  --ref <ref>              Branch, tag or commit of --repo
  --workspace <mode>       snapshot (default) or sandbox, for large folders
  --test <command>         Check the result with this command
  --budget <usd>           Spending limit
  --max-calls <n>          Model call limit
  --wall-seconds <n>       Time limit
  --read-only              Answer without changing anything
  --schema <file>          Return data that fits this JSON Schema
  --database <file>        Keep the journal, so the run can be forked
  --fork <run-id>          Continue an earlier run of --database. The task is the hint
  --at-step <n>            Model turns of the earlier run to keep
  --apply                  Write the changes into --dir when the run succeeds
  --diff                   Print only the patch
  --json                   Print the whole result as JSON
  --pr                     Open a draft pull request on --repo
  --base <branch>          Branch the pull request targets
  --ready                  Open the pull request as ready for review
  --quiet                  No progress`

const OPTIONS = {
  model: 'string', provider: 'string', sandbox: 'string', dir: 'string', repo: 'string', ref: 'string', workspace: 'string',
  test: 'string', budget: 'string', 'max-calls': 'string', 'wall-seconds': 'string', schema: 'string', database: 'string',
  fork: 'string', 'at-step': 'string', base: 'string',
  'read-only': 'boolean', apply: 'boolean', diff: 'boolean', json: 'boolean', pr: 'boolean', ready: 'boolean', quiet: 'boolean'
}

export class UsageError extends Error {}

/** Reads the arguments, or throws a UsageError that names the problem. */
export function parseLocal(args) {
  let parsed
  try {
    parsed = parseArgs({
      args, allowPositionals: true,
      options: Object.fromEntries(Object.entries(OPTIONS).map(([name, type]) => [name, { type }]))
    })
  } catch (error) {
    throw new UsageError(error.message)
  }
  const { values, positionals } = parsed
  if (positionals.length !== 1 || !positionals[0].trim()) throw new UsageError('Give the task as one quoted argument')
  const number = (name, valid) => {
    if (values[name] === undefined) return
    const value = Number(values[name])
    if (!values[name].trim() || !valid(value)) throw new UsageError(`--${name} has an invalid value`)
    return value
  }
  const count = value => Number.isSafeInteger(value) && value >= 1
  const { repo, pr, fork, apply, json, diff } = values
  if (json && diff) throw new UsageError('Use --json or --diff, not both')
  if (pr && !repo) throw new UsageError('--pr needs --repo')
  if (!pr && (values.base || values.ready)) throw new UsageError('--base and --ready need --pr')
  if (values.ref && !repo) throw new UsageError('--ref needs --repo')
  if (pr && values.ref) throw new UsageError('Use --base with --pr, not --ref')
  if (repo && (values.dir || values.workspace === 'snapshot')) throw new UsageError('--repo works in the sandbox and takes no --dir')
  if (repo && apply) throw new UsageError('--apply needs a local folder. Use --diff or --pr with --repo')
  if (fork && !values.database) throw new UsageError('--fork needs --database')
  if (fork && (repo || pr || values.workspace)) throw new UsageError('--fork continues with the original files')
  if (values['at-step'] !== undefined && !fork) throw new UsageError('--at-step needs --fork')
  if (values.workspace && !['snapshot', 'sandbox'].includes(values.workspace)) throw new UsageError('--workspace must be snapshot or sandbox')
  let schema
  if (values.schema) {
    try { schema = JSON.parse(readFileSync(values.schema, 'utf8')) } catch { throw new UsageError('--schema must name a JSON file') }
  }
  const given = {
    model: values.model, provider: values.provider, sandbox: values.sandbox, test: values.test, schema, repo, ref: values.ref,
    workspaceMode: values.workspace, database: values.database, readOnly: values['read-only'],
    budget: number('budget', value => Number.isFinite(value) && value > 0),
    maxCalls: number('max-calls', count), wallSeconds: number('wall-seconds', count),
    // --apply is done here, after the run, so that a refused write still leaves the patch.
    ...(!repo && { dir: path.resolve(values.dir ?? '.') })
  }
  return {
    task: positionals[0], values,
    atStep: number('at-step', value => Number.isSafeInteger(value) && value >= 0),
    options: Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined))
  }
}

const plain = text => String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')

/** Prints what the run does. Only text without control characters reaches the terminal. */
function createProgress(stream) {
  let open = false
  const line = text => { stream.write(`${open ? '\n' : ''}${plain(text)}\n`); open = false }
  return {
    line,
    onDelta: ({ text }) => {
      const shown = plain(text)
      if (!shown) return
      stream.write(shown)
      open = !shown.endsWith('\n')
    },
    onExecOutput: ({ chunk }) => { stream.write(plain(chunk)); open = !chunk.endsWith('\n') },
    onEvent: ({ kind, data }) => {
      if (kind === 'tool.started') line(`> ${data.name}`)
      else if (kind === 'tool.rejected') line(`  refused: ${data.code}`)
      else if (kind === 'journal.committed' && data.path) line(`  ${data.deleted ? 'deleted' : data.from ? `moved ${data.from} to` : 'wrote'} ${data.path}`)
      else if (kind === 'operation.started' && ['verification', 'workspace_check'].includes(data.kind)) line('> checking the result')
      else if (kind === 'run.finished') line(`> ${data.outcome}`)
    }
  }
}

function summarize(result) {
  const { ok, outcome, reason, summary, data, changedFiles, skippedFiles, verification, usage, costUSD, cacheHitRate, durationMs, runId, pr, prError } = result
  const lines = [ok ? 'Succeeded' : `Did not succeed: ${outcome} (${reason})`]
  if (summary) lines.push('', summary.trim())
  if (data !== undefined) lines.push('', JSON.stringify(data, null, 2))
  lines.push('', changedFiles.length ? `Changed: ${changedFiles.join(', ')}` : 'No files changed')
  if (skippedFiles.length) lines.push(`Not loaded: ${skippedFiles.slice(0, 5).join(', ')}${skippedFiles.length > 5 ? ` and ${skippedFiles.length - 5} more` : ''}`)
  if (verification && verification.status !== 'skipped') lines.push(`Check: ${verification.status}`)
  if (pr) lines.push(`Pull request: ${pr.url}`)
  if (prError) lines.push(`No pull request: ${prError.message}${prError.branch ? `. The changes are on branch ${prError.branch}` : ''}`)
  lines.push([
    `${(durationMs / 1000).toFixed(1)} s`, `${usage.modelCalls} model calls`, `${usage.inputTokens + usage.outputTokens} tokens`,
    ...(cacheHitRate === null ? [] : [`${Math.round(cacheHitRate * 100)}% cached`]),
    ...(costUSD === null ? [] : [`about $${costUSD.toFixed(4)}`]), runId
  ].join(', '))
  return lines.map(plain).join('\n') + '\n'
}

/**
 * @returns {Promise<number>} the exit code: 0 done, 4 not successful, 6 cancelled or stopped
 */
export async function runLocal(args, { stdout = process.stdout, stderr = process.stderr, overrides = {}, signal } = {}) {
  const { task, values, atStep, options } = parseLocal(args)
  const { oneg } = await import('../oneg.mjs')
  const progress = createProgress(stderr)
  const settings = {
    ...options, signal,
    ...(!values.quiet && { onDelta: progress.onDelta, onEvent: progress.onEvent, onExecOutput: progress.onExecOutput }),
    ...overrides
  }
  const result = values.fork ? await oneg.fork(values.fork, { ...settings, atStep, hint: task })
    : values.pr ? await oneg.pr(task, { ...settings, ...(values.base && { base: values.base }), draft: !values.ready })
      : await oneg(task, settings)
  if (!values.quiet) progress.line('')
  if (values.json) {
    const { raw, apply, ...printed } = result
    stdout.write(JSON.stringify(printed) + '\n')
  } else if (values.diff) stdout.write(result.patch)
  else stdout.write(summarize(result))
  if (values.apply && result.ok) {
    const { written, deleted, skipped = [] } = result.apply(options.dir)
    stderr.write(plain(`Applied: ${written.length} written, ${deleted.length} deleted${skipped.length ? `. Not applied, because they are binary: ${skipped.join(', ')}` : ''}`) + '\n')
  }
  if (['cancelled', 'interrupted', 'expired'].includes(result.outcome)) return 6
  return result.ok && !(values.pr && !result.pr) ? 0 : 4
}
