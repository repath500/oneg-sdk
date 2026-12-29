/**
 * Host-side GitHub REST API tools with strict repo allowlisting, read/write
 * gating, redirect refusal, bounded outputs, and token redaction.
 */

import {
  CONTROL_CHARS,
  DEFAULT_MAX_RESULT_BYTES,
  DEFAULT_TIMEOUT_MS,
  ToolError,
  boundJsonResult,
  createCombinedSignal,
  deepFreeze,
  discardResponseBody,
  isPlainObject,
  isRedirectRejection,
  raceWithAbort,
  readBoundedResponseText,
  redactSecrets,
  truncateUtf8,
  validateEndpointUrl,
  validatePositiveInt,
  validateSecret,
  validateTimeoutMs,
} from './helpers.mjs'

const DEFAULT_API_BASE_URL = 'https://api.github.com'
const GITHUB_API_VERSION = '2022-11-28'
const MAX_API_BODY_BYTES = 2 * 1024 * 1024
const MAX_FILE_DECODED_BYTES = 256 * 1024
const MAX_COMMENT_LENGTH = 65_536
const MAX_PR_TITLE_LENGTH = 256
const MAX_PR_FILES = 100

const ALLOW_PATTERN = /^[A-Za-z0-9_.-]+\/(?:\*|[A-Za-z0-9_.-]+)$/
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA40_PATTERN = /^[0-9a-fA-F]{40}$/
const INVALID_REF_CHARS = /[\x00-\x1f\x7f ~^:?*\[\\]/

function validateAllowedRepos(allowedRepos) {
  if (!Array.isArray(allowedRepos) || allowedRepos.length === 0) {
    throw new TypeError('allowedRepos must be a non-empty array of owner/repo or owner/* patterns')
  }
  const exact = new Set()
  const owners = new Set()
  const normalized = []
  for (const entry of allowedRepos) {
    if (typeof entry !== 'string' || !ALLOW_PATTERN.test(entry)) {
      throw new TypeError(`Invalid allowedRepos entry: must match 'owner/repo' or 'owner/*'`)
    }
    const [owner, name] = entry.split('/')
    if (owner === '.' || owner === '..' || name === '.' || name === '..') {
      throw new TypeError(`Invalid allowedRepos entry: path traversal segments are not allowed`)
    }
    const lower = `${owner.toLowerCase()}/${name.toLowerCase()}`
    normalized.push(lower)
    if (name === '*') owners.add(owner.toLowerCase())
    else exact.add(lower)
  }
  return { exact, owners, normalized: Object.freeze([...new Set(normalized)]) }
}

function parseRepo(repo, allowlist) {
  if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) {
    throw new ToolError('INVALID_ARGUMENT', "repo must be formatted as 'owner/repo'")
  }
  const [owner, name] = repo.split('/')
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new ToolError('INVALID_ARGUMENT', "repo must not contain '.' or '..' segments")
  }
  const lowerOwner = owner.toLowerCase()
  const lowerFull = `${lowerOwner}/${name.toLowerCase()}`
  if (!allowlist.exact.has(lowerFull) && !allowlist.owners.has(lowerOwner)) {
    throw new ToolError('REPO_NOT_ALLOWED', `Access denied: repository '${owner}/${name}' is not in allowedRepos`)
  }
  return { owner, name, fullName: `${owner}/${name}` }
}

function assertStrictArgs(args, allowedKeys, requiredKeys = []) {
  if (!isPlainObject(args)) {
    throw new ToolError('INVALID_ARGUMENT', 'Tool arguments must be an object')
  }
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new ToolError('INVALID_ARGUMENT', `Unexpected argument '${truncateUtf8(key, 64)}'`)
    }
  }
  for (const key of requiredKeys) {
    if (args[key] === undefined) {
      throw new ToolError('INVALID_ARGUMENT', `Missing required argument '${key}'`)
    }
  }
}

function validateRepoPath(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0 || CONTROL_CHARS.test(filePath)) {
    throw new ToolError('INVALID_ARGUMENT', 'path must be a non-empty string without control characters')
  }
  if (filePath.startsWith('/') || filePath.includes('\\')) {
    throw new ToolError('INVALID_ARGUMENT', 'path must be a relative POSIX file path')
  }
  const segments = filePath.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new ToolError('INVALID_ARGUMENT', 'path must not contain empty, ".", or ".." segments')
  }
  return segments.map((s) => encodeURIComponent(s)).join('/')
}

export function validateGitRef(ref, label = 'ref') {
  if (
    typeof ref !== 'string' ||
    ref.length === 0 ||
    ref.length > 256 ||
    INVALID_REF_CHARS.test(ref) ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.startsWith('.') ||
    ref.endsWith('.') ||
    ref.endsWith('.lock') ||
    ref.includes('..') ||
    ref.includes('//') ||
    ref.includes('@{')
  ) {
    throw new ToolError('INVALID_ARGUMENT', `${label} is not a valid git ref name`)
  }
  return ref
}

export function encodeRefPath(ref) {
  return ref.split('/').map((s) => encodeURIComponent(s)).join('/')
}

function validateIssueNumber(num) {
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new ToolError('INVALID_ARGUMENT', 'number must be a positive integer')
  }
  return num
}

function validateState(state) {
  if (state === undefined) return 'open'
  if (state !== 'open' && state !== 'closed' && state !== 'all') {
    throw new ToolError('INVALID_ARGUMENT', "state must be 'open', 'closed', or 'all'")
  }
  return state
}

function validateLimit(limit) {
  if (limit === undefined) return 20
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new ToolError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 100')
  }
  return limit
}

function freezeSchema(schema) {
  return deepFreeze(schema)
}

function createReadOnlySet(values) {
  const set = new Set(values)
  const deny = () => { throw new TypeError('names is read-only') }
  Object.defineProperties(set, {
    add: { value: deny },
    delete: { value: deny },
    clear: { value: deny },
  })
  return Object.freeze(set)
}

/**
 * A bounded GitHub REST client. It refuses redirects, so the token cannot follow
 * one to another host, and removes the token from every error.
 */
export function createGitHubApi(config) {
  const token = validateSecret(config.token, 'token')
  const apiBaseUrl = validateEndpointUrl(config.apiBaseUrl ?? DEFAULT_API_BASE_URL, 'apiBaseUrl', {
    stripTrailingSlash: true,
  })
  const fetchImpl = config.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetch must be a function')
  }
  const defaultTimeoutMs = validateTimeoutMs(config.timeoutMs, 'timeoutMs', DEFAULT_TIMEOUT_MS)
  const secrets = [token]

  async function ghRequest(method, path, { query, body, signal, timeoutMs } = {}) {
    const url = new URL(`${apiBaseUrl}${path}`)
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, String(value))
      }
    }

    const effectiveTimeout = timeoutMs !== undefined
      ? validateTimeoutMs(timeoutMs, 'timeoutMs', defaultTimeoutMs)
      : defaultTimeoutMs
    const combined = createCombinedSignal(signal, effectiveTimeout)
    const makeAbortError = () => new ToolError(
      combined.timedOut() ? 'GITHUB_TIMEOUT' : 'GITHUB_ABORTED',
      combined.timedOut()
        ? `GitHub API request timed out after ${effectiveTimeout}ms`
        : 'GitHub API request was aborted'
    )
    const makeTooLargeError = () => new ToolError(
      'GITHUB_RESPONSE_TOO_LARGE',
      'GitHub API response exceeded maximum size'
    )

    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': GITHUB_API_VERSION,
      'user-agent': 'cloud-agent-tools/0.1',
    }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
    }

    try {
      let response
      try {
        response = await raceWithAbort(
          fetchImpl(url.href, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            redirect: 'error',
            signal: combined.signal,
          }),
          combined.signal,
          makeAbortError
        )
      } catch (err) {
        if (err instanceof ToolError) throw err
        if (combined.signal.aborted) throw makeAbortError()
        if (isRedirectRejection(err)) {
          throw new ToolError('GITHUB_REDIRECT_REJECTED', 'GitHub API attempted a redirect, which is disallowed')
        }
        throw new ToolError('GITHUB_NETWORK_ERROR', 'GitHub API network request failed')
      }

      if (response.status >= 300 && response.status < 400) {
        discardResponseBody(response)
        throw new ToolError(
          'GITHUB_REDIRECT_REJECTED',
          `GitHub API returned redirect status ${response.status}, which is disallowed`,
          { status: response.status }
        )
      }

      if (!response.ok) {
        let safeDetail = ''
        try {
          const errorText = await readBoundedResponseText(response, {
            maxBytes: 16 * 1024,
            signal: combined.signal,
            makeAbortError,
            makeTooLargeError,
            makeNetworkError: () => new ToolError('GITHUB_NETWORK_ERROR', 'Failed to read GitHub error response'),
          })
          const parsed = JSON.parse(errorText)
          if (isPlainObject(parsed) && typeof parsed.message === 'string') {
            safeDetail = redactSecrets(truncateUtf8(parsed.message, 256), secrets)
          }
        } catch {
          discardResponseBody(response)
        }
        const suffix = safeDetail ? `: ${safeDetail}` : ''
        throw new ToolError(
          'GITHUB_API_ERROR',
          `GitHub API returned HTTP ${response.status}${suffix}`,
          { status: response.status }
        )
      }

      if (response.status === 204) {
        discardResponseBody(response)
        return null
      }

      const text = await readBoundedResponseText(response, {
        maxBytes: MAX_API_BODY_BYTES,
        signal: combined.signal,
        makeAbortError,
        makeTooLargeError,
        makeNetworkError: () => new ToolError('GITHUB_NETWORK_ERROR', 'Failed to read GitHub API response'),
      })
      if (!text.trim()) return null
      try {
        return JSON.parse(text)
      } catch {
        throw new ToolError('GITHUB_INVALID_RESPONSE', 'GitHub API returned invalid JSON')
      }
    } finally {
      combined.dispose()
    }
  }

  return { request: ghRequest, secrets }
}

/**
 * Creates host-side GitHub REST API tools strictly scoped to `allowedRepos`.
 * The token stays exclusively inside this closure and is redacted from errors.
 */
export function createGitHubTools(config) {
  if (!isPlainObject(config)) {
    throw new TypeError('config must be a plain object')
  }
  validateSecret(config.token, 'token')
  const allowlist = validateAllowedRepos(config.allowedRepos)
  const allowWrite = config.allowWrite === undefined ? false : Boolean(config.allowWrite)
  if (config.allowWrite !== undefined && typeof config.allowWrite !== 'boolean') {
    throw new TypeError('allowWrite must be a boolean')
  }
  const { request: ghRequest, secrets } = createGitHubApi(config)
  const maxResultBytes = validatePositiveInt(config.maxResultBytes, 'maxResultBytes', {
    min: 256,
    max: 4 * 1024 * 1024,
    fallback: DEFAULT_MAX_RESULT_BYTES,
  })
  function formatBounded(value) {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value)
    return boundJsonResult(redactSecrets(serialized, secrets), maxResultBytes)
  }

  const repoSchema = {
    type: 'string',
    description: "Repository in 'owner/repo' format (must match allowedRepos).",
  }

  const readTools = [
    {
      name: 'github_get_repo',
      description: 'Fetch metadata for an allowlisted GitHub repository.',
      parameters: freezeSchema({
        type: 'object',
        properties: { repo: repoSchema },
        required: ['repo'],
        additionalProperties: false,
      }),
      async execute(args, ctx = {}) {
        assertStrictArgs(args, new Set(['repo']), ['repo'])
        const { owner, name } = parseRepo(args.repo, allowlist)
        const data = await ghRequest('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, ctx)
        return formatBounded({
          full_name: data?.full_name,
          description: data?.description ?? null,
          default_branch: data?.default_branch,
          private: Boolean(data?.private),
          archived: Boolean(data?.archived),
          fork: Boolean(data?.fork),
          language: data?.language ?? null,
          open_issues_count: data?.open_issues_count ?? 0,
          stargazers_count: data?.stargazers_count ?? 0,
          forks_count: data?.forks_count ?? 0,
          topics: Array.isArray(data?.topics) ? data.topics : [],
          html_url: data?.html_url,
          updated_at: data?.updated_at,
        })
      },
    },
    {
      name: 'github_read_file',
      description: 'Read a UTF-8 file from an allowlisted GitHub repository (base64 decoded, bounded size).',
      parameters: freezeSchema({
        type: 'object',
        properties: {
          repo: repoSchema,
          path: { type: 'string', description: 'Repository-relative POSIX file path.' },
          ref: { type: 'string', description: 'Optional git branch, tag, or commit SHA.' },
        },
        required: ['repo', 'path'],
        additionalProperties: false,
      }),
      async execute(args, ctx = {}) {
        assertStrictArgs(args, new Set(['repo', 'path', 'ref']), ['repo', 'path'])
        const { owner, name } = parseRepo(args.repo, allowlist)
        const encodedPath = validateRepoPath(args.path)
        const ref = args.ref !== undefined ? validateGitRef(args.ref, 'ref') : undefined
        const data = await ghRequest(
          'GET',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encodedPath}`,
          { ...ctx, query: ref !== undefined ? { ref } : undefined }
        )
        if (Array.isArray(data)) {
          throw new ToolError('NOT_A_FILE', `'${args.path}' is a directory, not a file`)
        }
        if (!isPlainObject(data) || data.type !== 'file') {
          throw new ToolError('NOT_A_FILE', `'${args.path}' is not a regular file`)
        }
        if (data.encoding === 'none' || (typeof data.size === 'number' && data.size > MAX_API_BODY_BYTES)) {
          throw new ToolError('FILE_TOO_LARGE', `File '${args.path}' exceeds maximum readable size`)
        }
        let content = ''
        if (typeof data.content === 'string' && data.content.length > 0) {
          if (data.encoding !== 'base64') {
            throw new ToolError('UNSUPPORTED_ENCODING', `Unsupported file encoding '${String(data.encoding)}'`)
          }
          const cleaned = data.content.replace(/\s+/g, '')
          const decoded = Buffer.from(cleaned, 'base64')
          if (decoded.byteLength > MAX_FILE_DECODED_BYTES) {
            throw new ToolError('FILE_TOO_LARGE', `File '${args.path}' exceeds maximum readable size (${MAX_FILE_DECODED_BYTES} bytes)`)
          }
          try {
            content = new TextDecoder('utf-8', { fatal: true }).decode(decoded)
          } catch {
            throw new ToolError('BINARY_FILE', `File '${args.path}' is not valid UTF-8 text`)
          }
        }
        let truncated = false
        const contentBudget = Math.max(128, maxResultBytes - 512)
        if (Buffer.byteLength(content, 'utf8') > contentBudget) {
          content = truncateUtf8(content, contentBudget)
          truncated = true
        }
        return formatBounded({
          path: data.path ?? args.path,
          ...(ref !== undefined ? { ref } : {}),
          sha: data.sha,
          size: data.size ?? Buffer.byteLength(content, 'utf8'),
          truncated,
          html_url: data.html_url,
          content,
        })
      },
    },
    {
      name: 'github_list_issues',
      description: 'List issues (excluding pull requests) in an allowlisted GitHub repository.',
      parameters: freezeSchema({
        type: 'object',
        properties: {
          repo: repoSchema,
          state: { type: 'string', enum: ['open', 'closed', 'all'], description: "Issue state filter (default 'open')." },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum number of issues to return (default 20).' },
        },
        required: ['repo'],
        additionalProperties: false,
      }),
      async execute(args, ctx = {}) {
        assertStrictArgs(args, new Set(['repo', 'state', 'limit']), ['repo'])
        const { owner, name } = parseRepo(args.repo, allowlist)
        const state = validateState(args.state)
        const limit = validateLimit(args.limit)
        const data = await ghRequest(
          'GET',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues`,
          { ...ctx, query: { state, per_page: Math.min(limit * 2, 100) } }
        )
        const items = Array.isArray(data) ? data : []
        const issues = items
          .filter((item) => isPlainObject(item) && !item.pull_request)
          .slice(0, limit)
          .map((item) => ({
            number: item.number,
            title: item.title,
            state: item.state,
            user: item.user?.login ?? null,
            labels: Array.isArray(item.labels) ? item.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean) : [],
            comments: item.comments ?? 0,
            created_at: item.created_at,
            updated_at: item.updated_at,
            html_url: item.html_url,
          }))
        return formatBounded({ repo: `${owner}/${name}`, count: issues.length, issues })
      },
    },
    {
      name: 'github_get_issue',
      description: 'Fetch details for a single issue in an allowlisted GitHub repository.',
      parameters: freezeSchema({
        type: 'object',
        properties: {
          repo: repoSchema,
          number: { type: 'integer', minimum: 1, description: 'Issue number.' },
        },
        required: ['repo', 'number'],
        additionalProperties: false,
      }),
      async execute(args, ctx = {}) {
        assertStrictArgs(args, new Set(['repo', 'number']), ['repo', 'number'])
        const { owner, name } = parseRepo(args.repo, allowlist)
        const number = validateIssueNumber(args.number)
        const item = await ghRequest(
          'GET',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}`,
          ctx
        )
        return formatBounded({
          number: item?.number,
          title: item?.title,
          state: item?.state,
          user: item?.user?.login ?? null,
          labels: Array.isArray(item?.labels) ? item.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean) : [],
          assignees: Array.isArray(item?.assignees) ? item.assignees.map((a) => a?.login).filter(Boolean) : [],
          body: item?.body ?? '',
          comments: item?.comments ?? 0,
          is_pull_request: Boolean(item?.pull_request),
          created_at: item?.created_at,
          updated_at: item?.updated_at,
          html_url: item?.html_url,
        })
      },
    },
    {
      name: 'github_list_prs',
      description: 'List pull requests in an allowlisted GitHub repository.',
      parameters: freezeSchema({
        type: 'object',
        properties: {
          repo: repoSchema,
          state: { type: 'string', enum: ['open', 'closed', 'all'], description: "PR state filter (default 'open')." },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum number of PRs to return (default 20).' },
        },
        required: ['repo'],
        additionalProperties: false,
      }),
      async execute(args, ctx = {}) {
        assertStrictArgs(args, new Set(['repo', 'state', 'limit']), ['repo'])
        const { owner, name } = parseRepo(args.repo, allowlist)
        const state = validateState(args.state)
        const limit = validateLimit(args.limit)
        const data = await ghRequest(
          'GET',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`,
          { ...ctx, query: { state, per_page: limit } }
        )
        const items = Array.isArray(data) ? data : []
        const pulls = items.slice(0, limit).map((item) => ({
          number: item.number,
          title: item.title,
          state: item.state,
          draft: Boolean(item.draft),
          user: item.user?.login ?? null,
          head: item.head?.ref ?? null,
          base: item.base?.ref ?? null,
          created_at: item.created_at,
          updated_at: item.updated_at,
          html_url: item.html_url,
        }))
        return formatBounded({ repo: `${owner}/${name}`, count: pulls.length, pulls })
      },
    },
    {
      name: 'github_get_pr',
      description: 'Fetch details and changed-files summary for a pull request in an allowlisted GitHub repository.',
      parameters: freezeSchema({
        type: 'object',
        properties: {
          repo: repoSchema,
          number: { type: 'integer', minimum: 1, description: 'Pull request number.' },
        },
        required: ['repo', 'number'],
        additionalProperties: false,
      }),
      async execute(args, ctx = {}) {
        assertStrictArgs(args, new Set(['repo', 'number']), ['repo', 'number'])
        const { owner, name } = parseRepo(args.repo, allowlist)
        const number = validateIssueNumber(args.number)
        const basePath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`
        const [pr, filesData] = await Promise.all([
          ghRequest('GET', basePath, ctx),
          ghRequest('GET', `${basePath}/files`, { ...ctx, query: { per_page: MAX_PR_FILES } }),
        ])
        const files = (Array.isArray(filesData) ? filesData : []).slice(0, MAX_PR_FILES).map((file) => ({
          filename: file.filename,
          status: file.status,
          additions: file.additions ?? 0,
          deletions: file.deletions ?? 0,
          changes: file.changes ?? 0,
        }))
        return formatBounded({
          number: pr?.number,
          title: pr?.title,
          state: pr?.state,
          draft: Boolean(pr?.draft),
          merged: Boolean(pr?.merged),
          mergeable_state: pr?.mergeable_state ?? null,
          user: pr?.user?.login ?? null,
          head: pr?.head?.ref ?? null,
          base: pr?.base?.ref ?? null,
          body: pr?.body ?? '',
          additions: pr?.additions ?? 0,
          deletions: pr?.deletions ?? 0,
          changed_files: pr?.changed_files ?? files.length,
          created_at: pr?.created_at,
          updated_at: pr?.updated_at,
          html_url: pr?.html_url,
          files,
        })
      },
    },
  ]

  const writeTools = allowWrite ? [
    {
      name: 'github_create_comment',
      description: 'Post a comment on an issue or pull request in an allowlisted GitHub repository.',
      parameters: freezeSchema({
        type: 'object',
        properties: {
          repo: repoSchema,
          number: { type: 'integer', minimum: 1, description: 'Issue or pull request number.' },
          body: { type: 'string', minLength: 1, maxLength: MAX_COMMENT_LENGTH, description: 'Comment markdown body.' },
        },
        required: ['repo', 'number', 'body'],
        additionalProperties: false,
      }),
      async execute(args, ctx = {}) {
        assertStrictArgs(args, new Set(['repo', 'number', 'body']), ['repo', 'number', 'body'])
        const { owner, name } = parseRepo(args.repo, allowlist)
        const number = validateIssueNumber(args.number)
        if (typeof args.body !== 'string' || args.body.trim().length === 0 || args.body.length > MAX_COMMENT_LENGTH) {
          throw new ToolError('INVALID_ARGUMENT', `body must be a non-empty string (<= ${MAX_COMMENT_LENGTH} chars)`)
        }
        const created = await ghRequest(
          'POST',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}/comments`,
          { ...ctx, body: { body: args.body } }
        )
        return formatBounded({
          id: created?.id,
          user: created?.user?.login ?? null,
          created_at: created?.created_at,
          html_url: created?.html_url,
          body: created?.body ?? args.body,
        })
      },
    },
    {
      name: 'github_create_branch',
      description: 'Create a new branch from an existing branch, tag, or commit SHA in an allowlisted GitHub repository.',
      parameters: freezeSchema({
        type: 'object',
        properties: {
          repo: repoSchema,
          branch: { type: 'string', description: 'New branch name (without refs/heads/ prefix).' },
          fromRef: { type: 'string', description: 'Existing branch name, tag, or 40-char commit SHA.' },
        },
        required: ['repo', 'branch', 'fromRef'],
        additionalProperties: false,
      }),
      async execute(args, ctx = {}) {
        assertStrictArgs(args, new Set(['repo', 'branch', 'fromRef']), ['repo', 'branch', 'fromRef'])
        const { owner, name } = parseRepo(args.repo, allowlist)
        const branch = validateGitRef(args.branch, 'branch')
        const fromRef = validateGitRef(args.fromRef, 'fromRef')
        const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`

        let sha
        if (SHA40_PATTERN.test(fromRef)) {
          sha = fromRef.toLowerCase()
        } else {
          try {
            const refData = await ghRequest('GET', `${repoPath}/git/ref/heads/${encodeRefPath(fromRef)}`, ctx)
            sha = refData?.object?.sha
          } catch (err) {
            if (err instanceof ToolError && err.status === 404) {
              const commitData = await ghRequest('GET', `${repoPath}/commits/${encodeRefPath(fromRef)}`, ctx)
              sha = commitData?.sha
            } else {
              throw err
            }
          }
          if (typeof sha !== 'string' || !SHA40_PATTERN.test(sha)) {
            throw new ToolError('GITHUB_INVALID_RESPONSE', `Could not resolve commit SHA for ref '${fromRef}'`)
          }
        }

        const created = await ghRequest('POST', `${repoPath}/git/refs`, {
          ...ctx,
          body: { ref: `refs/heads/${branch}`, sha },
        })
        return formatBounded({
          ref: created?.ref ?? `refs/heads/${branch}`,
          sha: created?.object?.sha ?? sha,
          url: created?.url ?? null,
        })
      },
    },
    {
      name: 'github_create_pr',
      description: 'Open a pull request in an allowlisted GitHub repository.',
      parameters: freezeSchema({
        type: 'object',
        properties: {
          repo: repoSchema,
          title: { type: 'string', minLength: 1, maxLength: MAX_PR_TITLE_LENGTH, description: 'Pull request title.' },
          head: { type: 'string', description: 'Source branch name (or owner:branch).' },
          base: { type: 'string', description: 'Target branch name.' },
          body: { type: 'string', maxLength: MAX_COMMENT_LENGTH, description: 'Optional pull request description.' },
          draft: { type: 'boolean', description: 'Whether to open as a draft PR (default false).' },
        },
        required: ['repo', 'title', 'head', 'base'],
        additionalProperties: false,
      }),
      async execute(args, ctx = {}) {
        assertStrictArgs(args, new Set(['repo', 'title', 'head', 'base', 'body', 'draft']), ['repo', 'title', 'head', 'base'])
        const { owner, name } = parseRepo(args.repo, allowlist)
        if (typeof args.title !== 'string' || args.title.trim().length === 0 || args.title.length > MAX_PR_TITLE_LENGTH) {
          throw new ToolError('INVALID_ARGUMENT', `title must be a non-empty string (<= ${MAX_PR_TITLE_LENGTH} chars)`)
        }
        if (typeof args.head !== 'string' || args.head.trim().length === 0 || CONTROL_CHARS.test(args.head)) {
          throw new ToolError('INVALID_ARGUMENT', 'head must be a non-empty branch string')
        }
        const base = validateGitRef(args.base, 'base')
        if (args.body !== undefined && (typeof args.body !== 'string' || args.body.length > MAX_COMMENT_LENGTH)) {
          throw new ToolError('INVALID_ARGUMENT', `body must be a string (<= ${MAX_COMMENT_LENGTH} chars)`)
        }
        if (args.draft !== undefined && typeof args.draft !== 'boolean') {
          throw new ToolError('INVALID_ARGUMENT', 'draft must be a boolean')
        }
        const created = await ghRequest(
          'POST',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`,
          {
            ...ctx,
            body: {
              title: args.title,
              head: args.head.trim(),
              base,
              body: args.body ?? '',
              draft: args.draft ?? false,
            },
          }
        )
        return formatBounded({
          number: created?.number,
          title: created?.title,
          state: created?.state,
          draft: Boolean(created?.draft),
          head: created?.head?.ref ?? args.head.trim(),
          base: created?.base?.ref ?? base,
          html_url: created?.html_url,
          created_at: created?.created_at,
        })
      },
    },
  ] : []

  const tools = Object.freeze([...readTools, ...writeTools].map((t) => Object.freeze(t)))
  const byName = new Map(tools.map((t) => [t.name, t]))
  const names = createReadOnlySet(byName.keys())

  return {
    tools,
    names,
    allowWrite,
    allowedRepos: allowlist.normalized,
    has(name) {
      return byName.has(name)
    },
    async execute(name, args = {}, ctx = {}) {
      const tool = byName.get(name)
      if (!tool) {
        if (!allowWrite && (name === 'github_create_comment' || name === 'github_create_branch' || name === 'github_create_pr')) {
          throw new ToolError('WRITE_NOT_ALLOWED', `GitHub write tool '${name}' is disabled (allowWrite is false)`)
        }
        throw new ToolError('UNKNOWN_TOOL', `Unknown GitHub tool '${truncateUtf8(String(name), 64)}'`)
      }
      return tool.execute(args, ctx)
    },
    /** Internal helper used by registry for error redaction. */
    _secrets: Object.freeze([...secrets]),
  }
}
