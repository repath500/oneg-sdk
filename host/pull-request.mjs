// Opens a pull request with the result of a run, through the GitHub Git Data API.
//
// The token stays in this process. The sandbox and the model never see it, it is
// removed from every message, and a change that contains it is refused.
import { createHash } from 'node:crypto'
import { createGitHubApi, encodeRefPath, validateGitRef } from '../tools/github.mjs'
import { ToolError, redactSecrets } from '../tools/helpers.mjs'

const MAX_CHANGED_FILES = 500
const MAX_LISTED_FILES = 100
const MAX_SUMMARY_CHARS = 20_000
const UPLOADS = 4
const EDITABLE_MODES = new Set(['100644', '100755'])

const gitBlob = text => {
  const bytes = Buffer.from(text)
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

const oneLine = text => text.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
const clip = (text, max) => text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`.toWellFormed()

// Text from a model must not notify people or close issues.
const quiet = text => text.replace(/@(?=[A-Za-z0-9])/g, '@\u200b').replace(/#(?=\d)/g, '#\u200b')
  .replace(/\b(GH-)(?=\d)/gi, '$1\u200b').replace(/(github\.com\/[^\s/]+\/[^\s/]+\/)(?=(?:issues|pull)\/)/gi, '$1\u200b')

const code = text => `\`${text.replaceAll('`', "'")}\``

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'change'
}

function describe(result, status) {
  const { summary, verification, usage = {}, costUSD, cacheHitRate, durationMs, provider, model, sandbox, runId } = result
  const count = number => Number.isFinite(number) ? number.toLocaleString('en-US') : 'unknown'
  const files = [...status].slice(0, MAX_LISTED_FILES).map(([file, what]) => `- ${code(file)} (${what})`)
  if (status.size > files.length) files.push(`- and ${status.size - files.length} more`)
  const receipt = verification?.status === 'skipped' || !verification
    ? 'No check was requested for this run.'
    : `${verification.status === 'passed' ? 'Passed' : 'Failed'} with exit code ${verification.exitCode} in ${code(sandbox)}.${verification.tree ? ` Tree ${code(verification.tree.slice(0, 16))}.` : ''}`
  const rows = [
    ['Model', code(`${provider}/${model}`)],
    ['Duration', `${(durationMs / 1000).toFixed(1)} s`],
    ['Tokens', `${count(usage.inputTokens)} in, ${count(usage.outputTokens)} out`],
    ['Cache hit rate', Number.isFinite(cacheHitRate) ? `${(cacheHitRate * 100).toFixed(1)}%` : 'unknown'],
    ['Estimated cost', Number.isFinite(costUSD) ? `$${costUSD.toFixed(4)}` : 'unknown'],
    ['Run', code(runId)]
  ]
  return [
    '## Summary', quiet(clip(summary?.trim() || 'The agent gave no summary.', MAX_SUMMARY_CHARS)),
    '## Changed files', files.join('\n'),
    '## Verification', receipt,
    '## Run', ['| | |', '| --- | --- |', ...rows.map(row => `| ${row.join(' | ')} |`)].join('\n'),
    'Opened by [ONeg](https://www.leemerlabs.com/oneg). Review it as you would any other change.'
  ].join('\n\n')
}

/**
 * Checks the repository and the token before a run spends anything.
 *
 * @returns the commit to start from, and publish(), which never throws: a run that
 *   has succeeded keeps its result when GitHub then refuses the pull request.
 */
export async function preparePullRequest({ repo, base, branch, title, draft, token, apiBaseUrl, fetch, signal }) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split('/').some(part => /^\.+$/.test(part))) {
    throw new TypeError("oneg.pr() requires repo as 'owner/repo'")
  }
  if (!token) throw new TypeError('oneg.pr() requires a token, or GITHUB_TOKEN or GH_TOKEN in the environment')
  if (typeof draft !== 'boolean') throw new TypeError('draft must be a boolean')
  if (title !== undefined && (typeof title !== 'string' || !title.trim())) throw new TypeError('title must be a non-empty string')
  if (branch !== undefined) validateGitRef(branch, 'branch')
  if (base !== undefined) validateGitRef(base, 'base')
  const { request, secrets } = createGitHubApi({ token, ...(apiBaseUrl && { apiBaseUrl }), ...(fetch && { fetch }) })
  const root = `/repos/${repo}`
  const get = path => request('GET', root + path, { signal })
  const post = (path, body) => request('POST', root + path, { body, signal })

  const baseBranch = base ?? (await get('')).default_branch
  const baseSha = (await get(`/git/ref/heads/${encodeRefPath(validateGitRef(baseBranch, 'base'))}`)).object?.sha
  const baseTree = /^[0-9a-f]{40}$/.test(baseSha) && (await get(`/git/commits/${baseSha}`)).tree?.sha
  if (!baseTree) throw new ToolError('GITHUB_INVALID_RESPONSE', `GitHub gave no commit for '${baseBranch}'`)

  // Reads one folder at a time, so the size of the repository does not matter.
  const folders = new Map()
  function readFolder(folder) {
    if (!folders.has(folder)) {
      folders.set(folder, (async () => {
        const sha = folder ? (await entryOf(folder)) : { type: 'tree', sha: baseTree }
        if (sha?.type !== 'tree') return new Map()
        const { tree, truncated } = await get(`/git/trees/${sha.sha}`)
        if (!Array.isArray(tree) || truncated) throw new ToolError('GITHUB_INVALID_RESPONSE', `GitHub could not list '${folder || '/'}'`)
        return new Map(tree.map(entry => [entry.path, entry]))
      })())
    }
    return folders.get(folder)
  }
  async function entryOf(file) {
    const at = file.lastIndexOf('/')
    return (await readFolder(at < 0 ? '' : file.slice(0, at))).get(file.slice(at + 1))
  }

  /** Compares each change with the base commit and gives the entries of the new tree. */
  async function planTree(files, baseFiles, changed) {
    const plan = []
    for (const file of changed) {
      const there = await entryOf(file)
      const known = Object.hasOwn(baseFiles, file)
      if (known ? there?.type !== 'blob' || there.sha !== gitBlob(baseFiles[file]) : there) {
        throw new ToolError('BASE_MISMATCH', `'${file}' is not the same in ${repo} at ${baseBranch} as in the files the agent worked on`)
      }
      if (known && !EDITABLE_MODES.has(there.mode)) throw new ToolError('UNSUPPORTED_CHANGE', `'${file}' is a link and cannot be changed`)
      const mode = there?.mode ?? '100644'
      if (!Object.hasOwn(files, file)) plan.push({ entry: { path: file, mode, type: 'blob', sha: null }, status: 'deleted' })
      else {
        if (secrets.some(secret => files[file].includes(secret) || file.includes(secret))) {
          throw new ToolError('SECRET_IN_CHANGE', `'${file}' contains the GitHub token`)
        }
        plan.push({ entry: { path: file, mode, type: 'blob' }, text: files[file], status: known ? 'modified' : 'created' })
      }
    }
    return plan
  }

  async function upload(plan) {
    const queue = plan.filter(({ text }) => text !== undefined)
    let failed = false
    await Promise.all(Array.from({ length: Math.min(UPLOADS, queue.length) }, async () => {
      while (queue.length && !failed) {
        const { entry, text } = queue.shift()
        try {
          const { sha } = await post('/git/blobs', { content: Buffer.from(text).toString('base64'), encoding: 'base64' })
          if (sha !== gitBlob(text)) throw new ToolError('GITHUB_INVALID_RESPONSE', `GitHub stored '${entry.path}' differently`)
          entry.sha = sha
        } catch (error) {
          failed = true
          throw error
        }
      }
    }))
  }

  async function publish(task, result, baseFiles) {
    const { ok, runId, files, changedFiles } = result
    if (!ok) return { pr: null, prError: { code: 'RUN_FAILED', message: 'The run did not succeed, so no pull request was opened' } }
    let head
    try {
      const binary = result.raw.workspace?.binaryFiles ?? []
      if (binary.length) throw new ToolError('UNSUPPORTED_CHANGE', `Binary files cannot be committed: ${binary.slice(0, 5).join(', ')}`)
      if (!changedFiles.length) return { pr: null, prError: { code: 'NO_CHANGES', message: 'The run changed no files' } }
      if (changedFiles.length > MAX_CHANGED_FILES) throw new ToolError('UNSUPPORTED_CHANGE', `More than ${MAX_CHANGED_FILES} files changed`)
      const plan = await planTree(files, baseFiles, changedFiles)
      await upload(plan)
      const { sha: tree } = await post('/git/trees', { base_tree: baseTree, tree: plan.map(({ entry }) => entry) })
      if (tree === baseTree) return { pr: null, prError: { code: 'NO_CHANGES', message: 'The run changed no file contents' } }

      const safe = text => redactSecrets(text, secrets)
      const heading = clip(quiet(oneLine(safe(title ?? task))), 100)
      const { sha: commit } = await post('/git/commits', {
        message: `${heading}\n\nWritten by an ONeg agent in run ${runId}.\n`, tree, parents: [baseSha]
      })
      const name = branch ?? `oneg/${slug(safe(title ?? task))}-${runId.replace(/[^A-Za-z0-9]/g, '').slice(-8).toLowerCase()}`
      await post('/git/refs', { ref: `refs/heads/${name}`, sha: commit })
      head = name
      const opened = await post('/pulls', {
        title: heading, head: name, base: baseBranch, draft,
        body: safe(describe(result, new Map(plan.map(({ entry, status }) => [entry.path, status]))))
      })
      return { pr: { number: opened.number, url: opened.html_url, branch: name, base: baseBranch, commit, draft } }
    } catch (error) {
      return {
        pr: null,
        prError: {
          code: error?.code ?? 'PR_FAILED', message: redactSecrets(error?.message ?? 'The pull request failed', secrets),
          // Pushed already, so that a person can finish the job.
          ...(head && { branch: head })
        }
      }
    }
  }

  return { baseSha, baseBranch, token, publish }
}
