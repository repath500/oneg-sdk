import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'

const MAX_PATHS = 500
const MAX_BUFFER = 16 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024
const GIT_TIMEOUT_MS = 15000
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

function isSafeRepoPath(filePath) {
  if (
    typeof filePath !== 'string' ||
    filePath.length === 0 ||
    !filePath.isWellFormed() ||
    Buffer.byteLength(filePath, 'utf8') > 1024 ||
    filePath.startsWith('/') ||
    filePath.endsWith('/') ||
    filePath.includes('\\') ||
    CONTROL_CHARS.test(filePath)
  ) {
    return false
  }
  const parts = filePath.split('/')
  for (const part of parts) {
    if (
      part.length === 0 ||
      part === '.' ||
      part === '..' ||
      part.toLowerCase() === '.git'
    ) {
      return false
    }
  }
  return true
}

function validateExplicitPaths(paths) {
  if (
    !Array.isArray(paths) ||
    !paths.length ||
    paths.length > MAX_PATHS ||
    paths.some(p => !isSafeRepoPath(p))
  ) {
    throw new TypeError('Expected a local repository, full commit ID and unique file paths')
  }
  const folded = paths.map(p => p.toLowerCase())
  if (new Set(folded).size !== paths.length) {
    throw new TypeError('Expected unique file paths')
  }
  const sorted = [...folded].sort()
  for (let i = 0; i < sorted.length - 1; i++) {
    if (sorted[i + 1].startsWith(sorted[i] + '/')) {
      throw new TypeError('Conflicting file and directory paths')
    }
  }
}

// Read literal paths (or whole tree up to bounds) at an immutable commit in an
// operator-selected local Git repository. No checkout, filters, submodules, links
// or lazy remote fetches.
export function readGitSource({
  cwd,
  commit,
  paths,
  maxFiles = MAX_PATHS,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES
}) {
  if (
    typeof cwd !== 'string' ||
    typeof commit !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
  ) {
    throw new TypeError('Expected a local repository, full commit ID and unique file paths')
  }
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > MAX_PATHS) {
    throw new TypeError(`Expected maxFiles between 1 and ${MAX_PATHS}`)
  }
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 1 || maxTotalBytes > MAX_BUFFER) {
    throw new TypeError(`Expected maxTotalBytes between 1 and ${MAX_BUFFER}`)
  }
  if (paths !== undefined) {
    validateExplicitPaths(paths)
  }

  function git(...args) {
    return execFileSync('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_ALLOW_PROTOCOL: '',
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null'
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: MAX_BUFFER,
      timeout: GIT_TIMEOUT_MS
    })
  }

  if (git('cat-file', '-t', commit).toString().trim() !== 'commit') {
    throw new Error('Expected Git commit')
  }

  const files = Object.create(null)
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

  if (paths !== undefined) {
    const listing = git('ls-tree', '-z', '--full-tree', commit, '--', ...paths)
      .toString('utf8')
      .split('\0')
    const expected = new Set(paths)
    let totalBytes = 0
    for (const entry of listing) {
      if (!entry) continue
      const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(entry)
      if (!match || !expected.has(match[2])) {
        throw new Error('Expected regular Git files')
      }
      const raw = git('cat-file', 'blob', match[1])
      if (raw.includes(0)) {
        throw new Error('Expected UTF-8 text Git files')
      }
      totalBytes += raw.byteLength
      if (totalBytes > maxTotalBytes) {
        throw new Error('Git source exceeds maxTotalBytes')
      }
      files[match[2]] = decode.decode(raw)
    }
    if (Object.keys(files).length !== paths.length) {
      throw new Error('Expected all requested Git files to exist')
    }
    return { files, commit }
  }

  // Omitted paths: walk the full commit tree, skipping symlinks, submodules,
  // unsafe paths, and binary/non-UTF-8 files, up to maxFiles / maxTotalBytes.
  const listing = git('ls-tree', '-r', '-z', '--full-tree', commit)
    .toString('utf8')
    .split('\0')
  let count = 0
  let totalBytes = 0
  const seenLower = new Set()

  for (const entry of listing) {
    if (!entry) continue
    if (count >= maxFiles) break
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(entry)
    if (!match) continue
    const [, blobHash, filePath] = match
    if (!isSafeRepoPath(filePath)) continue
    const lower = filePath.toLowerCase()
    if (seenLower.has(lower)) continue
    const raw = git('cat-file', 'blob', blobHash)
    if (raw.includes(0)) continue
    let text
    try {
      text = decode.decode(raw)
    } catch {
      continue
    }
    if (totalBytes + raw.byteLength > maxTotalBytes) continue
    seenLower.add(lower)
    files[filePath] = text
    totalBytes += raw.byteLength
    count += 1
  }

  return { files, commit }
}

function splitLines(text) {
  if (text === '') return []
  const lines = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) lines.push(text.slice(start))
  return lines
}

function formatDiffLine(sign, token) {
  if (token.endsWith('\n')) return sign + token
  return sign + token + '\n\\ No newline at end of file\n'
}

// Myers O((N+M)D) shortest edit script over line arrays (with common prefix/suffix trimming).
function diffLines(oldLines, newLines) {
  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const a = oldLines.slice(prefix, oldLines.length - suffix)
  const b = newLines.slice(prefix, newLines.length - suffix)
  const n = a.length
  const m = b.length

  const middle = []
  if (n === 0) {
    for (const line of b) middle.push({ type: 'ins', line })
  } else if (m === 0) {
    for (const line of a) middle.push({ type: 'del', line })
  } else {
    const maxD = Math.min(n + m, 2048)
    const offset = maxD
    const v = new Int32Array(2 * maxD + 1)
    /** @type {Int32Array[]} */
    const trace = []
    let foundD = -1

    outer: for (let d = 0; d <= maxD; d++) {
      // Save v state before step d modifies it: index k maps to k + d.
      trace.push(v.slice(offset - d, offset + d + 1))
      for (let k = -d; k <= d; k += 2) {
        let x
        if (d === 0) {
          x = 0
        } else if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
          x = v[offset + k + 1]
        } else {
          x = v[offset + k - 1] + 1
        }
        let y = x - k
        while (x < n && y < m && a[x] === b[y]) {
          x++
          y++
        }
        v[offset + k] = x
        if (x >= n && y >= m) {
          foundD = d
          break outer
        }
      }
    }

    if (foundD === -1) {
      // Fallback for huge completely rewritten regions: single delete + insert block.
      for (const line of a) middle.push({ type: 'del', line })
      for (const line of b) middle.push({ type: 'ins', line })
    } else {
      const reversed = []
      let x = n
      let y = m
      for (let d = foundD; d >= 1; d--) {
        const prevV = trace[d]
        const k = x - y
        const prevK =
          k === -d || (k !== d && prevV[k - 1 + d] < prevV[k + 1 + d])
            ? k + 1
            : k - 1
        const prevX = prevV[prevK + d]
        const prevY = prevX - prevK
        while (x > prevX && y > prevY) {
          x--
          y--
          reversed.push({ type: 'eq', line: a[x] })
        }
        if (x === prevX) {
          y--
          reversed.push({ type: 'ins', line: b[y] })
        } else {
          x--
          reversed.push({ type: 'del', line: a[x] })
        }
      }
      while (x > 0 && y > 0) {
        x--
        y--
        reversed.push({ type: 'eq', line: a[x] })
      }
      for (let i = reversed.length - 1; i >= 0; i--) {
        middle.push(reversed[i])
      }
    }
  }

  // Order consecutive del/ins runs with deletions before insertions for clean unified diffs.
  const normalized = []
  let i = 0
  while (i < middle.length) {
    if (middle[i].type === 'eq') {
      normalized.push(middle[i])
      i++
      continue
    }
    const dels = []
    const ins = []
    while (i < middle.length && middle[i].type !== 'eq') {
      if (middle[i].type === 'del') dels.push(middle[i])
      else ins.push(middle[i])
      i++
    }
    normalized.push(...dels, ...ins)
  }

  const ops = []
  for (let p = 0; p < prefix; p++) ops.push({ type: 'eq', line: oldLines[p] })
  ops.push(...normalized)
  for (let s = oldLines.length - suffix; s < oldLines.length; s++) {
    ops.push({ type: 'eq', line: oldLines[s] })
  }
  return ops
}

function buildHunks(ops, context = 3) {
  const ranges = []
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type === 'eq') continue
    const start = Math.max(0, i - context)
    const end = Math.min(ops.length - 1, i + context)
    if (ranges.length && start <= ranges[ranges.length - 1].end + 1) {
      ranges[ranges.length - 1].end = Math.max(ranges[ranges.length - 1].end, end)
    } else {
      ranges.push({ start, end })
    }
  }
  if (!ranges.length) return ''

  // Prefix counts of old/new lines before each op index.
  const oldPrefix = new Int32Array(ops.length + 1)
  const newPrefix = new Int32Array(ops.length + 1)
  for (let i = 0; i < ops.length; i++) {
    oldPrefix[i + 1] = oldPrefix[i] + (ops[i].type !== 'ins' ? 1 : 0)
    newPrefix[i + 1] = newPrefix[i] + (ops[i].type !== 'del' ? 1 : 0)
  }

  let out = ''
  for (const { start, end } of ranges) {
    const oldBefore = oldPrefix[start]
    const newBefore = newPrefix[start]
    const oldCount = oldPrefix[end + 1] - oldBefore
    const newCount = newPrefix[end + 1] - newBefore
    const oldStart = oldCount === 0 ? oldBefore : oldBefore + 1
    const newStart = newCount === 0 ? newBefore : newBefore + 1
    out += `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n`
    for (let i = start; i <= end; i++) {
      const sign = ops[i].type === 'eq' ? ' ' : ops[i].type === 'del' ? '-' : '+'
      out += formatDiffLine(sign, ops[i].line)
    }
  }
  return out
}

// Minimal hunk-based unified diff generator (Myers/LCS with 3 lines of context).
// Handles created files, deleted files, empty files, Unicode, and missing trailing
// newlines, producing clean `git apply`-compatible patches.
export function exportUnifiedDiff(base, files) {
  const baseObj = base ?? {}
  const nextObj = files ?? {}
  const allPaths = [...new Set([...Object.keys(baseObj), ...Object.keys(nextObj)])].sort()
  let patch = ''

  for (const filePath of allPaths) {
    const hasOld = Object.hasOwn(baseObj, filePath) && baseObj[filePath] !== undefined
    const hasNew = Object.hasOwn(nextObj, filePath) && nextObj[filePath] !== undefined

    if (hasOld && hasNew && baseObj[filePath] === nextObj[filePath]) continue

    if (!hasOld && hasNew) {
      const newLines = splitLines(nextObj[filePath])
      patch += `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n`
      if (newLines.length > 0) {
        patch += `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${newLines.length} @@\n`
        for (const line of newLines) patch += formatDiffLine('+', line)
      }
      continue
    }

    if (hasOld && !hasNew) {
      const oldLines = splitLines(baseObj[filePath])
      patch += `diff --git a/${filePath} b/${filePath}\ndeleted file mode 100644\n`
      if (oldLines.length > 0) {
        patch += `--- a/${filePath}\n+++ /dev/null\n@@ -1,${oldLines.length} +0,0 @@\n`
        for (const line of oldLines) patch += formatDiffLine('-', line)
      }
      continue
    }

    if (hasOld && hasNew) {
      const oldLines = splitLines(baseObj[filePath])
      const newLines = splitLines(nextObj[filePath])
      const ops = diffLines(oldLines, newLines)
      const hunks = buildHunks(ops, 3)
      if (hunks) {
        patch += `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n${hunks}`
      }
    }
  }

  return patch
}

// ---- Patches with modes, links and binary files ----

const BASE85 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~'
/** The old content of a binary file only serves `git apply --reverse`. */
const MAX_REVERSE_BYTES = 8 * 1024 * 1024
const NO_BLOB = '0'.repeat(40)

const blobId = bytes => bytes ? createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') : NO_BLOB

function binaryLiteral(bytes) {
  const packed = deflateSync(bytes)
  const lines = [`literal ${bytes.length}`]
  for (let at = 0; at < packed.length; at += 52) {
    const row = packed.subarray(at, at + 52)
    let line = String.fromCharCode(row.length <= 26 ? 64 + row.length : 70 + row.length)
    for (let i = 0; i < row.length; i += 4) {
      let word = 0
      for (let k = 0; k < 4; k++) word = word * 256 + (row[i + k] ?? 0)
      let group = ''
      for (let k = 0; k < 5; k++) { group = BASE85[word % 85] + group; word = Math.floor(word / 85) }
      line += group
    }
    lines.push(line)
  }
  return lines.join('\n') + '\n\n'
}

function textOf(side) {
  if (!side) return ''
  if (side.bytes.includes(0)) return
  const text = side.bytes.toString('utf8')
  return side.bytes.equals(Buffer.from(text)) ? text : undefined
}

const quoted = name => name.includes('"') ? `"${name.replaceAll('"', '\\"')}"` : name
/** A tab ends a name that holds a space. */
const headed = name => quoted(name) + (name.includes(' ') ? '\t' : '')

/**
 * A patch for `git apply` made only from bytes the host holds. `old` and `next` are
 * `{ mode, bytes }`, or null where the file does not exist. The bytes of a link are its
 * target.
 *
 * @param {{ path: string, old: { mode: string, bytes: Buffer } | null, next: { mode: string, bytes: Buffer } | null }[]} changes
 */
export function exportGitPatch(changes) {
  let patch = ''
  for (const { path: file, old, next } of changes) {
    // A file cannot turn into a link in place.
    if (old && next && (old.mode === '120000') !== (next.mode === '120000')) {
      patch += exportGitPatch([{ path: file, old, next: null }, { path: file, old: null, next }])
      continue
    }
    const same = old && next && old.bytes.equals(next.bytes)
    if (same && old.mode === next.mode) continue
    patch += `diff --git ${quoted(`a/${file}`)} ${quoted(`b/${file}`)}\n`
    if (!old) patch += `new file mode ${next.mode}\n`
    else if (!next) patch += `deleted file mode ${old.mode}\n`
    else if (old.mode !== next.mode) patch += `old mode ${old.mode}\nnew mode ${next.mode}\n`
    if (same) continue
    patch += `index ${blobId(old?.bytes)}..${blobId(next?.bytes)}${old && next && old.mode === next.mode ? ` ${old.mode}` : ''}\n`
    const before = textOf(old)
    const after = textOf(next)
    if (before === undefined || after === undefined) {
      patch += `GIT binary patch\n${binaryLiteral(next?.bytes ?? Buffer.alloc(0))}`
      if (!old || old.bytes.length <= MAX_REVERSE_BYTES) patch += binaryLiteral(old?.bytes ?? Buffer.alloc(0))
      continue
    }
    const hunks = buildHunks(diffLines(splitLines(before), splitLines(after)), 3)
    if (hunks) patch += `--- ${old ? headed(`a/${file}`) : '/dev/null'}\n+++ ${next ? headed(`b/${file}`) : '/dev/null'}\n${hunks}`
  }
  return patch
}
