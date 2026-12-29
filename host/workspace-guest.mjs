// Runs inside the sandbox, next to the repository, and does one request at a time:
//
//   node .oneg-runner/run.mjs <base64 of {"nonce", "op", ...}>
//
// It needs only Node. git and ripgrep make it faster when they are there. The host
// does not trust its answers for policy: it checks every exported path again.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  renameSync, rmSync, symlinkSync, utimesSync, writeFileSync
} from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

const HOME = '.oneg-runner'
const ROOT = realpathSync(process.cwd())
const MAX_FILE_BYTES = 1024 * 1024
const MAX_OUTPUT_BYTES = 96 * 1024
const MAX_LISTED = 2000
const MAX_MATCHES = 200
const MAX_FILE_MATCHES = 500
const MAX_EXCERPT_BYTES = 512
const MAX_FRESH_BYTES = 4096
const MAX_FUZZY_WORK = 8 * 1024 * 1024
const MAX_WALKED = 100_000
const WALK_MS = 20_000
const MAX_CHANGED_FILES = 2000
const MAX_CHANGED_BYTES = 16 * 1024 * 1024
const MAX_BINARY_BYTES = 8 * 1024 * 1024
/** Replies above this go through files, because command output is capped. */
const MAX_STDOUT_BYTES = 128 * 1024
const CHUNK_BYTES = 700 * 1024
const SKIP_DIRS = new Set(['.git', HOME, 'node_modules', '.next', 'dist', 'build', '.turbo', '.cache', '__pycache__', '.venv', 'target'])

class Refusal extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
const refuse = (code, message) => { throw new Refusal(code, message) }
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// The agent can write to .git, so nothing in it may start a program here.
const GIT_SAFE = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-c', 'core.autocrlf=false',
  '-c', 'core.attributesFile=/dev/null', '-c', 'diff.external=', '-c', 'gc.auto=0'
]
function git(args, { env = {}, input } = {}) {
  const out = spawnSync('git', [...GIT_SAFE, ...args], {
    cwd: ROOT, input, maxBuffer: 256 * 1024 * 1024, timeout: 120_000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...env }
  })
  return out.status === 0 ? out.stdout : null
}
const readJson = (name, fallback) => {
  try { return JSON.parse(readFileSync(path.join(HOME, name), 'utf8')) } catch { return fallback }
}
const state = () => readJson('state.json', { git: false })

// ---- Paths ----

function safePath(file) {
  const fine = typeof file === 'string' && file.length > 0 && Buffer.byteLength(file) <= 512 && file.isWellFormed() &&
    !/[\u0000-\u001f\u007f\\:]/.test(file) && file.split('/').every(part => part && part !== '.' && part !== '..')
  if (!fine) refuse('invalid_path', 'path is not a safe relative path')
  const top = file.split('/')
  if (top[0] === HOME || top.some(part => part.toLowerCase() === '.git')) refuse('invalid_path', 'path is not part of the workspace')
  return file
}

/** The kind of a path, without following a link that leads out of the workspace. */
function inspect(file) {
  safePath(file)
  let stat
  try { stat = lstatSync(file) } catch { return null }
  let real
  try { real = realpathSync(file) } catch { refuse('invalid_path', 'path is a broken link') }
  if (!real.startsWith(ROOT + path.sep)) refuse('invalid_path', 'path leads out of the workspace')
  const inside = path.relative(ROOT, real).split(path.sep)
  if (inside[0] === HOME || inside.includes('.git')) refuse('invalid_path', 'path is not part of the workspace')
  return { stat, linked: real !== path.join(ROOT, file) }
}

function load(file) {
  const found = inspect(file)
  if (!found) refuse('not_found', 'no such file in the workspace')
  const stat = found.linked ? lstatSync(realpathSync(file)) : found.stat
  if (!stat.isFile()) refuse('not_a_file', 'path is a folder or a special file')
  if (stat.size > 16 * MAX_FILE_BYTES) refuse('limit_exceeded', 'file is too large to read; use exec')
  const bytes = readFileSync(file)
  if (bytes.includes(0)) refuse('binary_file', 'file is binary')
  const text = bytes.toString('utf8')
  if (Buffer.byteLength(text) !== bytes.length || !text.isWellFormed() || text.includes('\uFFFD') && !bytes.equals(Buffer.from(text))) {
    refuse('binary_file', 'file is not UTF-8 text')
  }
  return { path: file, text, digest: sha256(bytes), linked: found.linked }
}

// ---- Globs: `*` and `?` stay within one part, `**` as a part spans any number ----

function partPattern(part) {
  return new RegExp('^' + [...part].map(ch => ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : ch.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('') + '$', 'su')
}
function globber(pattern) {
  const parts = pattern.split('/').map(part => part === '**' ? null : partPattern(part.replace(/\*+/g, '*')))
  return file => {
    const names = file.split('/')
    let p = 0, t = 0, star = -1, end = 0
    while (t < names.length) {
      if (p < parts.length && parts[p] === null) { star = p++; end = t }
      else if (p < parts.length && parts[p].test(names[t])) { p++; t++ }
      else if (star >= 0) { t = ++end; p = star + 1 }
      else return false
    }
    while (p < parts.length && parts[p] === null) p++
    return p === parts.length
  }
}
const matcher = patterns => {
  const tests = patterns.map(globber)
  return file => tests.some(test => test(file))
}

// ---- Listing ----

/** Every file git would see, or every file outside the usual build folders. */
function listing() {
  const { git: hasGit } = state()
  if (hasGit) {
    const out = git(['ls-files', '-z', '-c', '-o', '--exclude-standard'])
    if (out) {
      const files = [...new Set(out.toString('utf8').split('\0'))].filter(file => file && !file.startsWith(HOME + '/'))
      return files.filter(file => { try { return lstatSync(file).isFile() } catch { return false } }).sort(byBytes)
    }
  }
  const files = []
  const walk = folder => {
    for (const entry of readdirSync(folder || '.', { withFileTypes: true })) {
      if (files.length >= MAX_WALKED) return
      const file = folder ? `${folder}/${entry.name}` : entry.name
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(file) } else if (entry.isFile()) files.push(file)
    }
  }
  walk('')
  return files.sort(byBytes)
}
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))

function entries(files, policy, digests) {
  const writable = matcher(policy.writable)
  const shown = files.slice(0, MAX_LISTED).map(file => ({
    path: file, ...(digests && { digest: sha256(readFileSync(file)) }), bytes: lstatSync(file).size, writable: writable(file)
  }))
  const out = { files: shown, ...(files.length > shown.length && { truncated: true, total: files.length }) }
  while (Buffer.byteLength(JSON.stringify(out)) > MAX_OUTPUT_BYTES) {
    out.files.length = Math.floor(out.files.length * 0.8)
    Object.assign(out, { truncated: true, total: files.length })
  }
  return { output: JSON.stringify(out) }
}

// ---- Reading ----

function anchor(line, body) {
  let hash = 0
  for (const byte of Buffer.from(body)) if (byte !== 10 && byte !== 13) hash = (hash * 31 + byte + 7) % 65521
  return `${line}:${(hash % 256).toString(16).padStart(2, '0')}`
}
const linesOf = text => text === '' ? [] : text.match(/[^\n]*\n|[^\n]+$/g)

function read({ path: file, startLine, endLine, hashline, lineNumbers }) {
  const { text, digest } = load(file)
  const plain = startLine === undefined && endLine === undefined && !hashline && !lineNumbers
  if (plain && Buffer.byteLength(text) <= MAX_OUTPUT_BYTES) return { output: JSON.stringify({ text, digest }) }
  const lines = linesOf(text)
  const start = startLine ?? 1
  const wanted = Math.min(endLine ?? lines.length, lines.length)
  if (start < 1 || (endLine !== undefined && endLine < start)) {
    refuse('invalid_arguments', 'startLine must be at least 1 and endLine at least startLine')
  }
  if (start > lines.length && !(lines.length === 0 && start === 1)) {
    refuse('invalid_arguments', `startLine is past the end; the file has ${lines.length} lines`)
  }
  let out = ''
  let bytes = 0
  let end = start - 1
  for (let i = start; i <= wanted; i++) {
    const line = (hashline ? anchor(i, lines[i - 1]) + '|' : lineNumbers ? i + '|' : '') + lines[i - 1]
    bytes += Buffer.byteLength(line)
    if (bytes > MAX_OUTPUT_BYTES) {
      if (i === start) refuse('limit_exceeded', `line ${i} alone is too long to show; use exec`)
      break
    }
    out += line
    end = i
  }
  return {
    output: JSON.stringify({
      text: out, digest, startLine: start, endLine: lines.length ? end : 0, totalLines: lines.length,
      ...(end < wanted && { truncated: true })
    })
  }
}

function readMany({ paths }) {
  let left = 2 * MAX_OUTPUT_BYTES
  return {
    output: JSON.stringify(paths.map(file => {
      try {
        const { text, digest } = load(file)
        const bytes = Buffer.byteLength(text)
        if (bytes > left) return { path: file, error: 'limit_exceeded' }
        left -= bytes
        return { path: file, text, digest }
      } catch (error) {
        return { path: file, error: error.code ?? 'read_failed' }
      }
    }))
  }
}

// ---- Searching ----

// Keeps ASCII case folding, as the snapshot workspace does, so columns stay right.
const fold = text => text.replace(/[A-Z]+/g, part => part.toLowerCase())
const utf8Cut = (bytes, at) => { while (at > 0 && at < bytes.length && (bytes[at] & 0xc0) === 0x80) at--; return at }

function excerpt(line, column, length) {
  const bytes = Buffer.from(line)
  let start = 0
  if (column + length > MAX_EXCERPT_BYTES) start = utf8Cut(bytes, column - 64)
  const end = bytes.length - start > MAX_EXCERPT_BYTES ? utf8Cut(bytes, start + MAX_EXCERPT_BYTES) : bytes.length
  return bytes.subarray(start, end).toString('utf8')
}

/** The files that may hold the query, from ripgrep, or null when it is not there. */
function candidates(query, insensitive) {
  const out = spawnSync('rg', [
    '--files-with-matches', '--null', '--fixed-strings', '--hidden', '--no-messages', '--no-config', '--max-filesize', '16M',
    '--glob', '!.git', '--glob', '!' + HOME, ...(insensitive ? ['--ignore-case'] : []), '-e', query, './'
  ], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 })
  if (out.error || (out.status !== 0 && out.status !== 1)) return null
  return new Set(out.stdout.toString('utf8').split('\0').filter(Boolean).map(file => file.replace(/^\.\//, '')))
}

function search({ query, caseInsensitive = false, pathGlob = '', filesOnly = false, countOnly = false }) {
  if (typeof query !== 'string' || !query || Buffer.byteLength(query) > 256 || query.includes('\n')) {
    refuse('invalid_arguments', 'query must be one line of 1 to 256 bytes')
  }
  const inGlob = pathGlob ? globber(pathGlob) : () => true
  const hits = candidates(query, caseInsensitive)
  const files = listing().filter(file => inGlob(file) && (!hits || hits.has(file)))
  const wanted = caseInsensitive ? fold(query) : query
  const deadline = Date.now() + WALK_MS
  const matches = []
  const matched = []
  let count = 0
  let truncated = false
  for (const file of files) {
    if (Date.now() > deadline) { truncated = true; break }
    let text
    try { ({ text } = load(file)) } catch { continue }
    const haystack = caseInsensitive ? fold(text) : text
    if (!haystack.includes(wanted)) continue
    if (filesOnly) {
      if (matched.length === MAX_FILE_MATCHES) { truncated = true; break }
      matched.push(file)
      continue
    }
    matched.push(file)
    const folded = haystack.split('\n')
    const lines = text.split('\n')
    for (let i = 0; i < folded.length && !truncated; i++) {
      const at = folded[i].indexOf(wanted)
      if (at < 0) continue
      count++
      if (countOnly) continue
      if (matches.length === MAX_MATCHES) { truncated = true; break }
      const column = Buffer.byteLength(lines[i].slice(0, at))
      matches.push({ path: file, line: i + 1, column: column + 1, text: excerpt(lines[i], column, Buffer.byteLength(query)) })
    }
    if (truncated) break
  }
  if (countOnly) return { output: JSON.stringify({ matches: count, files: matched.length, ...(truncated && { truncated }) }) }
  if (filesOnly) return { output: JSON.stringify({ files: matched, truncated }) }
  return { output: JSON.stringify({ matches, truncated }) }
}

// ---- Editing. Same rules and messages as broker/tools.blood ----

function checkExpected(file, expected) {
  if (expected === undefined || expected === '') return
  if (file.digest !== expected) refuse('digest_mismatch', `file changed since it was read; current digest is ${file.digest}`)
}

function editable(file, policy) {
  const found = load(file)
  if (!matcher(policy.writable)(file)) refuse('not_writable', 'file is read only')
  if (found.linked) refuse('not_writable', 'path goes through a link; edit the real file')
  return found
}

function noMatch(file, before) {
  const lines = linesOf(file.text).map(line => line.replace(/\n$/, ''))
  const head = `before does not occur in the file; current digest is ${file.digest}`
  if (!lines.length) return head + '; the file is empty'
  const wanted = before.trim().split('\n').slice(0, 5).map(line => (line.match(/[A-Za-z0-9_\u0080-\u{10ffff}]{2,}/gu) ?? []).slice(0, 16))
  let best = 0
  let most = 0
  lines.forEach((_, i) => {
    let score = 0
    wanted.forEach((words, k) => { for (const word of words) if (lines[i + k]?.includes(word)) score += Buffer.byteLength(word) })
    if (score > most) { best = i; most = score }
  })
  return `${head}; closest lines:` + lines.slice(best, best + 5).map((line, k) => {
    const bytes = Buffer.from(line)
    return `\n${best + k + 1}: ${bytes.subarray(0, utf8Cut(bytes, 200)).toString('utf8') || line.slice(0, 200)}`
  }).join('')
}

function locateAnchors({ text, digest }, { startAnchor, endAnchor = startAnchor, after }) {
  let start = -1
  let from = 0
  const lines = linesOf(text)
  for (let i = 0; i < lines.length; i++) {
    const next = from + lines[i].length
    const key = anchor(i + 1, lines[i])
    if (key === startAnchor) start = from
    if (start >= 0 && key === endAnchor) {
      // Replacing whole lines with text that has no line ending keeps the old one.
      const keep = after && !after.endsWith('\n') ? lines[i].match(/\r?\n$/)?.[0].length ?? 0 : 0
      return { start, end: next - keep, after }
    }
    from = next
  }
  refuse('stale_anchor', `no line has anchor ${start >= 0 ? endAnchor : startAnchor}; read the file with hashline again. Current digest is ${digest}`)
}

const squeezed = line => line.split(/[ \t\r]+/).filter(Boolean).join(' ')
const indentOf = text => /^[ \t]*/.exec(text)[0]

function locateLines(text, { before, after }) {
  const whole = before.endsWith('\n')
  const wanted = before.split('\n').map(squeezed)
  if (whole) wanted.pop()
  if (wanted.every(line => !line)) return null
  const lines = linesOf(text)
  const have = lines.map(squeezedLine)
  let hit = -1
  let work = 0
  for (let i = 0; i + wanted.length <= have.length; i++) {
    let same = 0
    while (same < wanted.length && have[i + same] === wanted[same]) work += have[i + same++].length + 1
    if (work > MAX_FUZZY_WORK) refuse('limit_exceeded', 'too many near matches; use a shorter before')
    if (same < wanted.length) continue
    if (hit >= 0) refuse('ambiguous_match', 'before matches more than once when spaces are ignored; include more context')
    hit = i
  }
  if (hit < 0) return null
  const start = lines.slice(0, hit).join('').length
  const block = lines.slice(hit, hit + wanted.length).join('')
  const end = start + (whole ? block.length : block.replace(/\r?\n$/, '').length)
  const [theirs, ours] = [indentOf(lines[hit]), indentOf(before)]
  const shifted = theirs === ours ? after : after.split('\n')
    .map(line => line.trim() && line.startsWith(ours) ? theirs + line.slice(ours.length) : line).join('\n')
  return { start, end, after: shifted }
}
const squeezedLine = line => squeezed(line.replace(/\n$/, ''))

function locate(file, edit, lenient) {
  if (edit.startAnchor) return locateAnchors(file, edit)
  const at = file.text.indexOf(edit.before)
  if (at >= 0) {
    if (file.text.indexOf(edit.before, at + 1) >= 0) refuse('ambiguous_match', 'before occurs more than once; include more context')
    return { start: at, end: at + edit.before.length, after: edit.after }
  }
  return (lenient && locateLines(file.text, edit)) || refuse('no_match', noMatch(file, edit.before))
}

function freshAnchors(text, changed) {
  let out = ''
  let from = 0
  let k = 0
  const lines = linesOf(text)
  for (let i = 0; i < lines.length && k < changed.length; i++) {
    const next = from + lines[i].length
    while (k < changed.length && changed[k][1] < from) k++
    if (k < changed.length && changed[k][0] < next && changed[k][1] >= from) {
      if (Buffer.byteLength(out) + Buffer.byteLength(lines[i]) > MAX_FRESH_BYTES) break
      out += `${anchor(i + 1, lines[i])}|${lines[i]}`
    }
    from = next
  }
  return out
}

function applyPatch({ path: target, expected, edits: list, ...one }, policy) {
  const edits = list ?? [one]
  for (const { before, startAnchor, after } of edits) {
    if (!startAnchor && !before) refuse('invalid_arguments', 'before must not be empty')
    if (!startAnchor && before === after) refuse('invalid_arguments', 'before and after are the same')
  }
  const file = editable(target, policy)
  checkExpected(file, expected)
  const spans = edits.map((edit, i) => {
    try { return locate(file, edit, policy.lenient || !!list) } catch (error) {
      if (list && error instanceof Refusal) refuse(error.code, `edit ${i + 1}: ${error.message}`)
      throw error
    }
  }).sort((a, b) => a.start - b.start)
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) refuse('overlapping_edits', 'two edits change the same text; merge them')
  }
  let updated = ''
  let from = 0
  const changed = []
  for (const { start, end, after } of spans) {
    updated += file.text.slice(from, start)
    changed.push([updated.length, updated.length + after.length])
    updated += after
    from = end
  }
  updated += file.text.slice(from)
  const digest = store(target, updated)
  const hashline = edits.some(({ startAnchor }) => startAnchor) ? freshAnchors(updated, changed) : ''
  return { edit: { path: target, digest, ...(hashline && { hashline }) } }
}

// Without git this list is the only sign that a new file was made on purpose.
function noteCreated(file) {
  const created = readJson('created.json', [])
  if (!created.includes(file)) writeFileSync(path.join(HOME, 'created.json'), JSON.stringify([...created, file]))
}

function store(file, text) {
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) refuse('limit_exceeded', `file would be above ${MAX_FILE_BYTES} bytes`)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
  return sha256(text)
}

/** A path that does not exist yet, in a folder that is or can become one. */
function creatable(file, policy) {
  safePath(file)
  if (!policy.allowCreate) refuse('create_not_allowed', 'creating new files is not enabled on this route')
  if (!matcher(policy.writable)(file)) refuse('not_writable', 'path is read only')
  const parts = file.split('/')
  for (let i = 1; i < parts.length; i++) {
    const folder = inspect(parts.slice(0, i).join('/'))
    if (!folder) break
    if (folder.linked || !folder.stat.isDirectory()) refuse('invalid_path', 'path needs a file and a folder with the same name')
  }
}

function writeFile({ path: target, text, expected }, policy) {
  if (inspect(target)) checkExpected(editable(target, policy), expected)
  else if (expected) refuse('not_found', 'no such file in the workspace; omit expected to create it')
  else {
    creatable(target, policy)
    noteCreated(target)
  }
  return { edit: { path: target, digest: store(target, text) } }
}

function deleteFile({ path: target, expected }, policy) {
  if (!policy.deleteFile) refuse('delete_not_allowed', 'deleting this file is not permitted')
  checkExpected(editable(target, policy), expected)
  rmSync(target)
  return { edit: { path: target, deleted: true } }
}

function moveFile({ from, to, expected }, policy) {
  if (!policy.moveFile) refuse('move_not_allowed', 'moving this file is not permitted')
  const file = editable(from, policy)
  checkExpected(file, expected)
  if (to === from) refuse('invalid_arguments', 'from and to are the same')
  if (inspect(to)) refuse('already_exists', 'a file already has that path')
  creatable(to, policy)
  mkdirSync(path.dirname(to), { recursive: true })
  renameSync(from, to)
  noteCreated(to)
  return { edit: { path: to, from, digest: file.digest } }
}

const TOOLS = {
  read, read_many: readMany, search,
  list: ({ digests = false }, policy) => entries(listing(), policy, digests),
  glob: ({ pattern }, policy) => entries(listing().filter(globber(safePath(pattern))), policy, false),
  apply_patch: applyPatch, write_file: writeFile, delete_file: deleteFile, move_file: moveFile
}

// ---- Requests ----

function open({ chunks }) {
  if (existsSync(path.join(HOME, 'state.json'))) return { ok: true }
  const names = Array.from({ length: chunks }, (_, i) => path.join(HOME, `pack-${i}`))
  const pack = gunzipSync(Buffer.concat(names.map(name => Buffer.from(readFileSync(name, 'utf8'), 'base64'))))
  const split = pack.indexOf(10)
  let at = split + 1
  const base = {}
  for (const { path: file, mode, size } of JSON.parse(pack.subarray(0, split).toString('utf8'))) {
    safePath(file)
    const bytes = pack.subarray(at, at += size)
    mkdirSync(path.dirname(file), { recursive: true })
    if (mode === '120000') symlinkSync(bytes.toString('utf8'), file)
    else {
      writeFileSync(file, bytes)
      chmodSync(file, mode === '100755' ? 0o755 : 0o644)
    }
    base[file] = sha256(bytes)
  }
  for (const name of names) rmSync(name)
  const baseCommit = commitBase()
  writeFileSync(path.join(HOME, 'base.json'), JSON.stringify(base))
  writeFileSync(path.join(HOME, 'state.json'), JSON.stringify({ git: !!baseCommit, baseCommit }))
  return { ok: true, baseCommit }
}

function commitBase() {
  if (git(['--version']) === null || git(['init', '--quiet']) === null) return null
  mkdirSync('.git/info', { recursive: true })
  writeFileSync('.git/info/exclude', `/${HOME}/\n`)
  // --force also adds files that the repository tracks although .gitignore names them.
  if (git(['add', '--all', '--force', '--', '.', `:(exclude)${HOME}`]) === null) return null
  const who = { GIT_AUTHOR_NAME: 'oneg', GIT_AUTHOR_EMAIL: 'oneg@localhost', GIT_COMMITTER_NAME: 'oneg', GIT_COMMITTER_EMAIL: 'oneg@localhost' }
  if (git(['commit', '--quiet', '--allow-empty', '--no-gpg-sign', '--message', 'base'], { env: who }) === null) return null
  return git(['rev-parse', 'HEAD'])?.toString().trim() ?? null
}

function call({ calls, policy }) {
  return {
    results: calls.map(({ name, args }) => {
      try { return TOOLS[name](args, policy) } catch (error) {
        return error instanceof Refusal
          ? { error: error.code, message: error.message }
          : { error: 'tool_failed', message: `${name} failed: ${error.code ?? 'internal error'}` }
      }
    })
  }
}

// What differs from the base, whether a tool or a command changed it.
function changes({ policy }) {
  const { git: hasGit, baseCommit } = state()
  const allowed = matcher(policy.writable)
  let found = []
  let env
  if (hasGit) {
    const index = path.join(ROOT, HOME, 'index')
    copyFileSync('.git/index', index)
    // Git distrusts a file only when it is as new as the index. A copy with a newer time
    // would hide an edit of the same size made in the second of the first index.
    const { atimeMs, mtimeMs } = lstatSync('.git/index')
    utimesSync(index, atimeMs / 1000, Math.floor(mtimeMs / 1000))
    env = { GIT_INDEX_FILE: index }
    // An exclude pathspec makes git fail on a folder that is ignored anyway.
    writeFileSync('.git/info/exclude', `/${HOME}/\n`)
    if (git(['add', '--all', '--', '.'], { env }) === null) refuse('export_failed', 'git add failed')
    const raw = git(['diff', '--cached', '--raw', '-z', '--no-renames', '--no-ext-diff', baseCommit], { env })
    if (raw === null) refuse('export_failed', 'git diff failed')
    const parts = raw.toString('utf8').split('\0')
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [, mode, , , status] = parts[i].split(' ')
      found.push({ path: parts[i + 1], status: status[0], mode })
    }
  } else {
    const base = readJson('base.json', {})
    for (const [file, digest] of Object.entries(base)) {
      let stat = null
      try { stat = lstatSync(file) } catch {}
      if (!stat) found.push({ path: file, status: 'D', mode: '000000' })
      else if (stat.isFile() && sha256(readFileSync(file)) !== digest) {
        found.push({ path: file, status: 'M', mode: stat.mode & 0o111 ? '100755' : '100644' })
      }
    }
    // Without git there is no telling a build product from a source file, so
    // only files that a tool created count.
    for (const file of readJson('created.json', [])) {
      if (!Object.hasOwn(base, file) && existsSync(file)) found.push({ path: file, status: 'A', mode: '100644' })
    }
  }
  // A folder with its own .git shows up as a commit, not as files.
  const exported = ({ path: file, mode }) => allowed(file) && mode !== '160000'
  const discarded = found.filter(change => !exported(change)).map(({ path: file }) => file)
  found = found.filter(exported).sort((a, b) => byBytes(a.path, b.path))
  if (found.length > MAX_CHANGED_FILES) refuse('export_failed', `more than ${MAX_CHANGED_FILES} files changed`)
  let total = 0
  let binaryTotal = 0
  for (const change of found) {
    if (change.status === 'D') continue
    const link = change.mode === '120000'
    const bytes = link ? Buffer.from(readlinkSync(change.path)) : readFileSync(change.path)
    const text = bytes.toString('utf8')
    change.digest = sha256(bytes)
    if (link || bytes.includes(0) || !bytes.equals(Buffer.from(text))) {
      change.binary = true
      // Without data the host reports the file as left out.
      if (binaryTotal + bytes.length <= MAX_BINARY_BYTES) {
        binaryTotal += bytes.length
        change.data = bytes.toString('base64')
      }
      continue
    }
    total += bytes.length
    if (total > MAX_CHANGED_BYTES) refuse('export_failed', `changed files total more than ${MAX_CHANGED_BYTES} bytes`)
    change.text = text
  }
  return { changes: found, discarded: discarded.slice(0, 200) }
}

// For a session: the text files on disk that differ from what the host knows.
function scan({ known }) {
  const files = {}
  const seen = new Set()
  let count = 0
  let total = 0
  let truncated = false
  for (const file of listing()) {
    seen.add(file)
    let bytes
    try {
      if (lstatSync(file).size > MAX_FILE_BYTES) continue
      bytes = readFileSync(file)
    } catch { continue }
    if (known[file] === sha256(bytes) || bytes.includes(0) || !bytes.equals(Buffer.from(bytes.toString('utf8')))) continue
    if (++count > 500 || (total += bytes.length) > 4 * MAX_FILE_BYTES) { truncated = true; break }
    files[file] = bytes.toString('utf8')
  }
  const deleted = Object.keys(known).filter(file => !seen.has(file) && !existsSync(file))
  return { files, deleted, truncated }
}

const OPS = { open, call, changes, scan }

// The host may close the pipe early, and a partial line must not look complete.
function answer(nonce, reply) {
  const text = JSON.stringify(reply)
  if (Buffer.byteLength(text) <= MAX_STDOUT_BYTES) return process.stdout.write(JSON.stringify({ nonce, reply }) + '\n')
  const bytes = Buffer.from(text)
  let chunks = 0
  for (let at = 0; at < bytes.length; at += CHUNK_BYTES) {
    writeFileSync(path.join(HOME, `reply-${nonce}-${chunks++}`), bytes.subarray(at, at + CHUNK_BYTES).toString('base64'))
  }
  process.stdout.write(JSON.stringify({ nonce, chunks, digest: sha256(bytes) }) + '\n')
}

const [flag, value] = process.argv.slice(2)
const request = JSON.parse(flag === '--file' ? readFileSync(value, 'utf8') : Buffer.from(flag, 'base64').toString('utf8'))
if (flag === '--file') rmSync(value)
let reply
try { reply = OPS[request.op](request) } catch (error) {
  reply = { error: error instanceof Refusal ? error.code : 'runner_failed', message: String(error.message).slice(0, 500) }
}
answer(request.nonce, reply)
