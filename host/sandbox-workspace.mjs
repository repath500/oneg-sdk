// A workspace that lives in the sandbox, for repositories too large to journal.
//
// The host fetches the source, so no Git credential ever enters the sandbox and
// the sandbox needs no network. It uploads one compressed pack, and a small Node
// program (workspace-guest.mjs) unpacks it and runs the file tools there. The
// journal holds only bounded tool results and, at the end, the changed files.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { buildRepoMap } from '../providers/repo-map.mjs'
import { exportGitPatch } from './git.mjs'
import { createSkillCatalog } from './skills.mjs'
import { GIT_ENV, SECRET_FILES, listArgs } from './local-files.mjs'

const run = promisify(execFile)
const compress = promisify(gzip)
const HOME = '.oneg-runner'
const RUNNER = readFileSync(new URL('./workspace-guest.mjs', import.meta.url), 'utf8')

const MIB = 1024 * 1024
const DEFAULT_MAX_BYTES = 128 * MIB
const DEFAULT_MAX_FILES = 50_000
const MAX_FILE_BYTES = 32 * MIB
const GIT_TIMEOUT_MS = 300_000
/** Base64 of this many bytes stays below the 1 MiB that a driver writes as one file. */
const CHUNK_BYTES = 720 * 1024
const CHUNKS_PER_WRITE = 8
const MAX_ARG_BYTES = 40 * 1024
const MAX_REQUEST_BYTES = 900 * 1024
const MAP_FILE_BYTES = 128 * 1024
const MAP_TOTAL_BYTES = 24 * MIB
const FILE_MODES = new Set(['100644', '100755', '120000'])
const SKIP_DIRS = new Set(['.git', HOME, 'node_modules', '.next', 'dist', 'build', '.turbo', '.cache', '__pycache__', '.venv'])

export class WorkspaceError extends Error {
  constructor(message, code = 'WORKSPACE_ERROR') {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
  }
}

const sha256 = value => createHash('sha256').update(value).digest('hex')

const usable = file => typeof file === 'string' && file.length > 0 && file.isWellFormed() && Buffer.byteLength(file) <= 512 &&
  !/[\u0000-\u001f\u007f\\:]/.test(file) &&
  file.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git') && file.split('/')[0] !== HOME

/** A link is kept only when it is relative and stays inside the workspace. */
function safeLink(file, target) {
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target))
  // After a name, '..' would leave wherever that name leads, which may be another link.
  if (/(?:^|\/)(?!\.\.?(?:\/|$))[^/]+\/(?:.*\/)?\.\.(?:\/|$)/.test(target)) return false
  return !path.posix.isAbsolute(target) && !target.includes('\0') && resolved !== '..' && !resolved.startsWith('../') &&
    !resolved.split('/').includes('.git') && resolved.split('/')[0] !== HOME
}

async function git(args, { cwd, env, signal, timeout = GIT_TIMEOUT_MS, maxBuffer = 64 * MIB } = {}) {
  const { stdout } = await run('git', args, { cwd, env: { ...GIT_ENV, ...env }, signal, timeout, maxBuffer, encoding: 'buffer' })
  return stdout
}

// git asks this script for the password. The token is in the environment of that one
// git process: never in an argument, a URL or a file. The script answers only when
// the question names the host that the token is for.
const ASKPASS = `#!/bin/sh
case "$1" in
  *"$ONEG_GIT_HOST'"*) ;;
  *) exit 1 ;;
esac
case "$1" in
  Username*) echo x-access-token ;;
  Password*) printf '%s\\n' "$ONEG_GIT_TOKEN" ;;
  *) exit 1 ;;
esac
`

async function readRepository({ repo, ref = 'HEAD', token, gitBaseUrl, signal }, limits) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.split('/').some(part => /^\.+$/.test(part))) {
    throw new TypeError("repo must look like 'owner/repo'")
  }
  if (typeof ref !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,255}$/.test(ref) || ref.includes('..') || ref.endsWith('.lock')) {
    throw new TypeError('ref must be a branch, tag or commit')
  }
  if (token !== undefined && (typeof token !== 'string' || !/^[!-~]{1,1024}$/.test(token))) {
    throw new TypeError('token must be a single-line string')
  }
  const base = new URL(gitBaseUrl)
  if (!['https:', 'file:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new TypeError('gitBaseUrl must be an https:// URL without credentials')
  }
  const temp = mkdtempSync(path.join(tmpdir(), 'oneg-git-'))
  try {
    const store = path.join(temp, 'repo.git')
    const askpass = path.join(temp, 'askpass')
    writeFileSync(askpass, ASKPASS)
    chmodSync(askpass, 0o700)
    await git(['init', '--quiet', '--bare', store], { signal })
    const url = `${base.href.replace(/\/+$/, '')}/${repo}${base.protocol === 'https:' ? '.git' : ''}`
    try {
      await git([
        '-c', 'credential.helper=', '-c', 'protocol.allow=never', '-c', `protocol.${base.protocol.slice(0, -1)}.allow=always`,
        'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', url, ref
      ], {
        cwd: store, signal,
        env: token ? { GIT_ASKPASS: askpass, ONEG_GIT_TOKEN: token, ONEG_GIT_HOST: base.host } : {}
      })
    } catch (error) {
      signal?.throwIfAborted()
      const said = String(error?.stderr ?? '').replaceAll(token || '\0', '[redacted]').trim().split('\n').at(-1).slice(0, 300)
      throw new WorkspaceError(`Could not fetch ${repo} at ${ref}${said ? `: ${said}` : ''}`, 'FETCH_FAILED')
    }
    const commit = (await git(['rev-parse', 'FETCH_HEAD^{commit}'], { cwd: store, signal })).toString().trim()
    return { ...await readCommit(store, commit, limits, signal), commit }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

async function readCommit(cwd, commit, limits, signal) {
  const listed = (await git(['ls-tree', '-r', '-z', '--long', commit], { cwd, signal })).toString('utf8').split('\0').filter(Boolean)
  const wanted = []
  const skipped = []
  for (const line of listed) {
    const [, mode, type, sha, size, file] = /^(\d+) (\w+) ([0-9a-f]+) +(\d+|-)\t(.*)$/s.exec(line) ?? []
    if (type === 'blob' && usable(file) && Number(size) <= MAX_FILE_BYTES) wanted.push({ path: file, mode, sha, size: Number(size) })
    else skipped.push(file ?? line)
  }
  return { files: await readBlobs(cwd, wanted, limits, signal), skipped }
}

/** Reads every blob through one git process. */
async function readBlobs(cwd, wanted, { maxBytes, maxFiles }, signal) {
  checkSize(wanted, maxBytes, maxFiles)
  if (!wanted.length) return []
  const child = spawn('git', ['cat-file', '--batch'], { cwd, env: GIT_ENV, signal, stdio: ['pipe', 'pipe', 'ignore'] })
  const parts = []
  child.stdin.on('error', () => {})
  child.stdin.end(wanted.map(({ sha }) => sha + '\n').join(''))
  const exited = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve) })
  exited.catch(() => {})
  for await (const part of child.stdout) parts.push(part)
  if (await exited !== 0) throw new WorkspaceError('Could not read the repository', 'FETCH_FAILED')
  const all = Buffer.concat(parts)
  let at = 0
  return wanted.map(({ path: file, mode, size }) => {
    at = all.indexOf(10, at) + 1
    const bytes = all.subarray(at, at + size)
    at += size + 1
    return { path: file, mode, bytes }
  })
}

function checkSize(entries, maxBytes, maxFiles) {
  const total = entries.reduce((sum, { size }) => sum + size, 0)
  if (entries.length > maxFiles || total > maxBytes) {
    throw new WorkspaceError(`The workspace has ${entries.length} files and ${Math.round(total / MIB)} MiB, above the limit of ${maxFiles} files and ${Math.round(maxBytes / MIB)} MiB. Raise maxWorkspaceBytes or maxWorkspaceFiles`, 'WORKSPACE_TOO_LARGE')
  }
}

// A local folder: what git tracks or would track, or everything outside build
// folders when it is not a repository.
async function readFolder(dir, { maxBytes, maxFiles }, signal) {
  const root = path.resolve(dir)
  let names
  let tracked = new Set()
  try {
    const list = async (...args) => (await git(listArgs(root, ...args), { signal })).toString('utf8').split('\0').filter(Boolean)
    tracked = new Set(await list('-c'))
    names = [...new Set([...tracked, ...await list('-o', '--exclude-standard')])]
  } catch {
    signal?.throwIfAborted()
    names = []
    const walk = folder => {
      for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true })) {
        const file = folder ? `${folder}/${entry.name}` : entry.name
        if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(file) } else names.push(file)
        if (names.length > maxFiles) return
      }
    }
    walk('')
  }
  const skipped = []
  const found = []
  for (const file of names.sort()) {
    let stat
    try { stat = lstatSync(path.join(root, file)) } catch { continue }
    const kept = usable(file) && (tracked.has(file) || !SECRET_FILES.test(file)) &&
      (stat.isFile() ? stat.size <= MAX_FILE_BYTES : stat.isSymbolicLink())
    if (kept) found.push({ path: file, size: stat.size, mode: stat.isSymbolicLink() ? '120000' : stat.mode & 0o111 ? '100755' : '100644' })
    else skipped.push(file)
  }
  checkSize(found, maxBytes, maxFiles)
  const files = found.map(({ path: file, mode }) => ({
    path: file, mode, bytes: mode === '120000' ? Buffer.from(readlinkSync(path.join(root, file))) : readFileSync(path.join(root, file))
  }))
  return { files, skipped }
}

function decode(bytes) {
  if (bytes.includes(0)) return
  const text = bytes.toString('utf8')
  return bytes.equals(Buffer.from(text)) ? text : undefined
}

/**
 * Loads a repository, a folder or a file map once. The result can start any number
 * of sandboxes, and holds no credential.
 */
export async function prepareWorkspaceSource({
  repo, ref, token, dir, files: given, gitBaseUrl = 'https://github.com',
  maxBytes = DEFAULT_MAX_BYTES, maxFiles = DEFAULT_MAX_FILES, signal
}) {
  for (const [name, value] of Object.entries({ maxBytes, maxFiles })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`)
  }
  if ([repo, dir, given].filter(source => source !== undefined).length !== 1) {
    throw new TypeError('A sandbox workspace needs exactly one of repo, dir or files')
  }
  const limits = { maxBytes, maxFiles }
  let commit
  let files
  let skipped = []
  if (repo !== undefined) {
    ({ commit, files, skipped } = await readRepository({ repo, ref, token, gitBaseUrl, signal }, limits))
  } else if (dir !== undefined) {
    ({ files, skipped } = await readFolder(dir, limits, signal))
  } else {
    files = Object.entries(given).map(([file, text]) => {
      if (!usable(file) || typeof text !== 'string') throw new TypeError(`Invalid workspace file '${file}'`)
      return { path: file, mode: '100644', bytes: Buffer.from(text) }
    })
    checkSize(files.map(({ bytes }) => ({ size: bytes.length })), maxBytes, maxFiles)
  }
  const links = files.filter(({ path: file, mode, bytes }) => mode === '120000' && !safeLink(file, bytes.toString('utf8')))
  skipped.push(...links.map(({ path: file }) => file))
  files = sorted(files.filter(file => !links.includes(file)))
  if (!files.length) throw new WorkspaceError('The workspace has no files', 'EMPTY_WORKSPACE')

  const pack = await packFiles(files)
  const tree = sha256(files.map(({ path: file, mode, bytes }) => `${mode} ${sha256(bytes)} ${file}\n`).join(''))
  return createSource({ files, pack, tree, commit, skipped, repository: repo })
}

const sorted = files => files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))

function packFiles(files) {
  const header = Buffer.from(JSON.stringify(files.map(({ path: file, mode, bytes }) => ({ path: file, mode, size: bytes.length }))) + '\n')
  return compress(Buffer.concat([header, ...files.map(({ bytes }) => bytes)]), { level: 4 })
}

function createSource({ files, pack, tree, commit, skipped, repository }) {
  const byPath = new Map(files.map(file => [file.path, file]))
  const sizes = Object.fromEntries(files.map(({ path: file, bytes }) => [file, bytes.length]))

  let catalog
  // Skills are read from the original source, before any run changes a file.
  function skills() {
    if (catalog) return catalog
    catalog = createSkillCatalog({
      paths: Object.keys(sizes),
      size: file => byPath.get(file)?.bytes.length ?? 0,
      read(file, maxBytes) {
        const entry = byPath.get(file)
        if (!entry || entry.mode === '120000' || entry.bytes.includes(0)) return undefined
        const truncated = entry.bytes.length > maxBytes
        const slice = truncated ? entry.bytes.subarray(0, maxBytes) : entry.bytes
        try {
          const text = new TextDecoder('utf-8', { fatal: !truncated, ignoreBOM: true }).decode(slice)
          if (!truncated && !Buffer.from(text).equals(entry.bytes)) return undefined
          return { text: truncated ? text.replace(/\uFFFD+$/, '') : text, truncated }
        } catch {
          return undefined
        }
      }
    })
    return catalog
  }

  // The map needs the text of source files only, and only of the ones a person would open.
  function repoMap(task, skillList) {
    const texts = {}
    let total = 0
    for (const { path: file, bytes, mode } of files) {
      if (mode === '120000' || bytes.length > MAP_FILE_BYTES || total + bytes.length > MAP_TOTAL_BYTES) continue
      const text = decode(bytes)
      if (text === undefined) continue
      texts[file] = text
      total += bytes.length
    }
    return buildRepoMap(texts, { task, sizes, ...(skillList?.length && { skills: skillList }) })
  }

  /** Puts the workspace into a new sandbox. */
  const open = (guest, options) => upload(guest, pack, options)

  async function upload(guest, pack, { signal } = {}) {
    const chunks = Math.ceil(pack.length / CHUNK_BYTES)
    await guest.writeFiles({ [`${HOME}/run.mjs`]: RUNNER })
    for (let i = 0; i < chunks; i += CHUNKS_PER_WRITE) {
      signal?.throwIfAborted()
      await guest.writeFiles(Object.fromEntries(Array.from({ length: Math.min(CHUNKS_PER_WRITE, chunks - i) }, (_, k) =>
        [`${HOME}/pack-${i + k}`, pack.subarray((i + k) * CHUNK_BYTES, (i + k + 1) * CHUNK_BYTES).toString('base64')])))
    }
    await ask(guest, { op: 'open', chunks }, { signal, timeoutMs: 300_000 })
  }

  /** Runs file tools in order and returns one result for each. */
  async function call(guest, calls, policy, options) {
    const results = []
    let group = []
    let bytes = 0
    const flush = async () => {
      if (!group.length) return
      const reply = await ask(guest, { op: 'call', calls: group, policy }, options)
      if (!Array.isArray(reply.results) || reply.results.length !== group.length || !reply.results.every(validResult)) {
        throw new WorkspaceError('The sandbox gave an invalid answer')
      }
      results.push(...reply.results)
      group = []
      bytes = 0
    }
    for (const { name, args } of calls) {
      const size = Buffer.byteLength(args)
      if (bytes + size > MAX_REQUEST_BYTES) await flush()
      if (size > MAX_REQUEST_BYTES) {
        results.push({ error: 'limit_exceeded', message: 'the arguments are too large; make a smaller edit' })
        continue
      }
      group.push({ name, args: JSON.parse(args) })
      bytes += size
    }
    await flush()
    return results
  }

  // The agent's own commands ran next to the runner, so it is written again first,
  // and the answer is checked against the policy as if a stranger had sent it. The
  // patch is made here, from the same bytes, so it cannot hold anything else.
  async function exportChanges(guest, policy, options) {
    await guest.writeFiles({ [`${HOME}/run.mjs`]: RUNNER })
    const { changes, discarded } = await ask(guest, { op: 'changes', policy }, options)
    if (!Array.isArray(changes) || !Array.isArray(discarded)) throw new WorkspaceError('The sandbox gave an invalid export')
    const allowed = globs(policy.writable)
    const after = {}
    const before = {}
    const sides = []
    const extra = []
    const result = { changedFiles: [], createdFiles: [], deletedFiles: [], binaryFiles: [], discardedFiles: discarded.filter(usable) }
    for (const { path: file, status, mode, text, digest, binary, data } of changes) {
      const base = byPath.get(file)
      const known = !!base
      if (!usable(file) || !allowed(file) || known !== (status !== 'A') || result.changedFiles.includes(file)) {
        throw new WorkspaceError('The sandbox exported a file that the policy does not allow')
      }
      const gone = status === 'D'
      let bytes
      if (!gone) {
        const content = binary ? data : text
        // Too large to export. Nothing below may claim that the file is in the result.
        if (binary && data === undefined) { result.discardedFiles.push(file); continue }
        if (typeof content !== 'string' || !FILE_MODES.has(mode)) throw new WorkspaceError('The sandbox gave an invalid export')
        bytes = Buffer.from(content, binary ? 'base64' : 'utf8')
        if (sha256(bytes) !== digest) throw new WorkspaceError('The sandbox gave an invalid export')
      }
      const forbidden = gone ? !policy.deleteFile : !known && !policy.allowCreate
      if (forbidden || (mode === '120000' && !gone && !safeLink(file, bytes.toString('utf8')))) { result.discardedFiles.push(file); continue }
      result.changedFiles.push(file)
      if (gone) result.deletedFiles.push(file)
      if (!known) result.createdFiles.push(file)
      sides.push({ path: file, old: base ? { mode: base.mode, bytes: base.bytes } : null, next: gone ? null : { mode, bytes } })
      if (!gone) {
        const content = mode === '120000' ? undefined : decode(bytes)
        if (content !== undefined) after[file] = content
        // What the text alone does not say, for the check in a new sandbox.
        if (content === undefined || mode !== '100644') extra.push({ path: file, mode, ...(content === undefined && { data: bytes.toString('base64') }) })
        if (content === undefined) { result.binaryFiles.push(file); continue }
      }
      const old = base && base.mode !== '120000' ? decode(base.bytes) : undefined
      if (old !== undefined) before[file] = old
      else if (known) result.binaryFiles.push(file)
    }
    return { ...result, files: after, before, extra, patch: exportGitPatch(sides) }
  }

  /** Puts the source and an exported result into a new sandbox that no agent has used. */
  async function openResult(guest, { files: texts, extra = [], deletedFiles = [] }, options) {
    const next = new Map(byPath)
    for (const file of deletedFiles) next.delete(file)
    for (const [file, text] of Object.entries(texts)) next.set(file, { path: file, mode: '100644', bytes: Buffer.from(text) })
    for (const { path: file, mode, data } of extra) {
      next.set(file, { path: file, mode, bytes: data === undefined ? next.get(file).bytes : Buffer.from(data, 'base64') })
    }
    await upload(guest, await packFiles(sorted([...next.values()])), options)
  }

  return Object.freeze({
    mode: 'sandbox', tree, commit, repository, fileCount: files.length,
    bytes: files.reduce((sum, { bytes }) => sum + bytes.length, 0),
    skippedFiles: Object.freeze([...skipped]), repoMap, skills, open, openResult, call, export: exportChanges
  })
}

const validResult = result => result !== null && typeof result === 'object' && (
  typeof result.output === 'string' || typeof result.error === 'string' ||
  (result.edit !== null && typeof result.edit === 'object' && usable(result.edit.path)))

/** `*` and `?` stay within one path part. `**` as a part spans any number of them. */
export function globs(patterns) {
  const tests = patterns.map(pattern => new RegExp('^' + pattern.split('/').map((part, i, all) => {
    const last = i === all.length - 1
    if (part === '**') return last ? '.*' : '(?:[^/]+/)*'
    const inner = [...part.replace(/\*+/g, '*')].map(ch =>
      ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : ch.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('')
    return inner + (last ? '' : '/')
  }).join('') + '$', 'su'))
  return file => tests.some(test => test.test(file))
}

/** One request to the runner in the guest. */
export async function ask(guest, request, { signal, timeoutMs = 120_000 } = {}) {
  const nonce = randomUUID()
  const body = JSON.stringify({ ...request, nonce })
  const inline = Buffer.byteLength(body) <= MAX_ARG_BYTES
  const file = `${HOME}/request-${nonce}`
  if (!inline) await guest.writeFiles({ [file]: body })
  const out = await guest.run({
    cmd: 'node', args: [`${HOME}/run.mjs`, ...inline ? [Buffer.from(body).toString('base64')] : ['--file', file]],
    timeoutMs: Math.max(1, Math.min(timeoutMs, 600_000)), ...(signal && { signal })
  })
  let answer
  try { answer = JSON.parse(String(out.stdout).trimEnd().split('\n').at(-1)) } catch {}
  if (answer?.nonce !== nonce) throw new WorkspaceError('The sandbox could not run the workspace tools. Its image needs Node 18 or later', 'RUNNER_FAILED')
  let { reply } = answer
  if (Number.isInteger(answer.chunks) && answer.chunks > 0 && answer.chunks <= 64) {
    const names = Array.from({ length: answer.chunks }, (_, i) => `${HOME}/reply-${nonce}-${i}`)
    const bytes = Buffer.concat((await Promise.all(names.map(name => guest.readFile(name)))).map(part => Buffer.from(part, 'base64')))
    if (sha256(bytes) !== answer.digest) throw new WorkspaceError('The sandbox gave a damaged answer')
    reply = JSON.parse(bytes.toString('utf8'))
  }
  if (!reply || typeof reply !== 'object') throw new WorkspaceError('The sandbox gave an invalid answer')
  if (reply.error) throw new WorkspaceError(`The sandbox workspace failed: ${String(reply.message ?? reply.error).slice(0, 300)}`, 'RUNNER_FAILED')
  return reply
}

/** What changed on a sandbox's disk, compared with the digests of files that are known. */
export async function scanDisk(guest, known, options) {
  await guest.writeFiles({ [`${HOME}/run.mjs`]: RUNNER })
  const { files, deleted, truncated } = await ask(guest, { op: 'scan', known }, options)
  return { files, deleted, truncated }
}
