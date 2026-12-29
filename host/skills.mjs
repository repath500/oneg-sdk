// Skills: progressive disclosure of SKILL.md folders in a workspace.
//
// A skill is a folder that holds a SKILL.md file. Its frontmatter gives a name
// and a short description; the body holds the full instructions. Only the small
// index is placed in the repository map, and the body is read with the `skill`
// tool when the model starts a task that matches the description.
//
// Folders are read when a route is registered, before any sandbox starts, so a
// skill cannot be swapped under a run that is already going.

import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { SECRET_FILES, readableFiles } from './local-files.mjs'
import { ToolError, truncateUtf8 } from '../tools/helpers.mjs'

export const SKILL_ROOTS = Object.freeze([
  '.agents/skills',
  '.claude/skills',
  '.opencode/skills',
  'skills'
])
export const SKILL_FILE = 'SKILL.md'
export const SKILL_TOOL = 'skill'
export const MAX_SKILLS = 64
export const MAX_SKILL_DEPTH = 3
export const MAX_SKILL_FILES = 50
export const MAX_SKILL_FILE_BYTES = 256 * 1024
export const MAX_SKILL_READ_BYTES = 24 * 1024
export const MAX_SKILL_RESULT_BYTES = 64 * 1024
export const MAX_SKILL_DESCRIPTION_CHARS = 240
const MAX_SKILL_NAME_CHARS = 64
const MAX_INDEX_BYTES = 2048
// What readSkillFiles takes from a folder at most.
const MAX_LOADED_FILES = 500
const MAX_LOADED_BYTES = 4 * 1024 * 1024
// A workspace snapshot takes no names that start with a dot, so these folders are
// carried beside the files of a run.
const HIDDEN_ROOTS = SKILL_ROOTS.filter(root => root.startsWith('.'))

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const SKIP_SEGMENTS = new Set(['.git', 'node_modules'])

function clip(text, max) {
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max - 1).join('') + '…'
}

function normalizeSpace(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function closingIndex(value, quote) {
  if (quote === '"') {
    for (let i = 1; i < value.length; i++) {
      if (value[i] === '\\') { i++; continue }
      if (value[i] === '"') return i
    }
    return -1
  }
  for (let i = 1; i < value.length; i++) {
    if (value[i] === "'") {
      if (value[i + 1] === "'") { i++; continue }
      return i
    }
  }
  return -1
}

function scalar(raw) {
  const value = raw.trim()
  if (value.startsWith('"')) {
    const end = closingIndex(value, '"')
    const quoted = end > 0 ? value.slice(0, end + 1) : value
    try { return JSON.parse(quoted) } catch {
      return quoted.slice(1, quoted.endsWith('"') ? -1 : undefined).replace(/\\"/g, '"').replace(/\\n/g, '\n')
    }
  }
  if (value.startsWith("'")) {
    const end = closingIndex(value, "'")
    const inner = end > 0 ? value.slice(1, end) : value.slice(1)
    return inner.replaceAll("''", "'")
  }
  return value.replace(/\s+#.*$/, '').trim()
}

function blockScalar(lines, kind, chomp, start) {
  let i = start
  const collected = []
  while (i < lines.length && (lines[i] === '' || /^[ \t]/.test(lines[i]))) {
    collected.push(lines[i])
    i++
  }
  const indents = collected.filter(line => line.trim()).map(line => /^[ \t]*/.exec(line)[0].length)
  const indent = indents.length ? Math.min(...indents) : 0
  const stripped = collected.map(line => line.slice(Math.min(indent, line.length)))
  let text
  if (kind === '|') {
    text = stripped.join('\n')
  } else {
    let out = ''
    for (const line of stripped) {
      if (!line.trim()) out += '\n'
      else if (!out || out.endsWith('\n')) out += line
      else out += ' ' + line
    }
    text = out
  }
  if (chomp === '-') text = text.replace(/\n+$/, '')
  else if (chomp === '+') text = text.trim() ? text + '\n' : text
  else text = text.trim() ? text.replace(/\n+$/, '') + '\n' : ''
  return { text, next: i }
}

function parseFrontmatter(lines) {
  const data = {}
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim() || /^\s*#/.test(line)) { i++; continue }
    const match = /^([A-Za-z0-9_][A-Za-z0-9_-]*)[ \t]*:(.*)$/.exec(line)
    if (!match) { i++; continue }
    const key = match[1]
    const raw = match[2].trim()
    const indicator = /^([|>])([+-]?)[ \t]*(?:#.*)?$/.exec(raw)
    if (indicator) {
      const block = blockScalar(lines, indicator[1], indicator[2], i + 1)
      data[key] = block.text
      i = block.next
      continue
    }
    // A plain or quoted value may go on over the indented lines that follow.
    const more = []
    for (i++; i < lines.length && /^[ \t]+\S/.test(lines[i]); i++) more.push(lines[i].trim())
    // Under an empty key, a list or a nested map is not a string.
    if (!raw && /^(?:-(?: |$)|[A-Za-z0-9_-]+[ \t]*:(?: |$))/.test(more[0] ?? '')) continue
    data[key] = scalar([raw, ...more].filter(Boolean).join(' '))
  }
  return data
}

/**
 * Splits a SKILL.md file into its YAML-lite frontmatter scalars and body.
 * When the file has no closed frontmatter block, the whole text is the body.
 *
 * @param {string} text
 * @returns {{ frontmatter: Record<string, string>, body: string } | null}
 */
export function parseSkillFile(text) {
  if (typeof text !== 'string') return null
  const normalized = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replaceAll('\r\n', '\n')
  const lines = normalized.split('\n')
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) return { frontmatter: {}, body: normalized }
  let close = -1
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) { close = i; break }
  }
  if (close < 0) return { frontmatter: {}, body: normalized }
  const frontmatter = parseFrontmatter(lines.slice(1, close))
  const body = lines.slice(close + 1).join('\n').replace(/^\n/, '')
  return { frontmatter, body }
}

function validName(value) {
  return typeof value === 'string' && value.length <= MAX_SKILL_NAME_CHARS && NAME_RE.test(value)
}

function descriptionOf(frontmatter, body) {
  const given = normalizeSpace(frontmatter.description)
  if (given) return clip(given, MAX_SKILL_DESCRIPTION_CHARS)
  const line = body.split('\n').map(text => text.trim())
    .find(text => text && !text.startsWith('<!--'))
  if (!line) return ''
  return clip(normalizeSpace(line.replace(/^#+\s*/, '')), MAX_SKILL_DESCRIPTION_CHARS)
}

function validRelative(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return null
  if (value.includes('\\') || value.includes('\0') || value.startsWith('/')) return null
  const parts = value.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) return null
  return value
}

const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))

/** One page of a long text, ending on a line when it can. Offsets count bytes. */
function page(text, offset, maxBytes) {
  const bytes = Buffer.from(text)
  if (offset === 0 && bytes.length <= maxBytes) return { text }
  let start = Math.min(offset, bytes.length)
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  let end = Math.min(bytes.length, start + maxBytes)
  if (end < bytes.length) {
    const line = bytes.lastIndexOf(10, end - 1)
    if (line >= start) end = line + 1
    else while (end > start && (bytes[end] & 0xc0) === 0x80) end--
  }
  return {
    text: bytes.toString('utf8', start, end),
    totalBytes: bytes.length,
    ...(end < bytes.length && { truncated: true, nextOffset: end })
  }
}

const inHiddenRoot = file => HIDDEN_ROOTS.some(root => file.startsWith(root + '/'))

/**
 * Takes the skill folders whose names start with a dot out of a file map.
 *
 * @param {Record<string, string>} files
 * @returns {{ files: Record<string, string>, skillFiles: Record<string, string> }}
 */
export function splitSkillFiles(files) {
  const rest = {}
  const skillFiles = {}
  for (const [file, text] of Object.entries(files)) (inHiddenRoot(file) ? skillFiles : rest)[file] = text
  return { files: rest, skillFiles }
}

/**
 * Reads the dot skill folders of a local folder. Ignored files, untracked secrets,
 * binary files and links stay behind, as they do for the rest of a workspace.
 *
 * @param {string} dir
 * @param {{ skip?: (rel: string) => boolean }} [options]
 * @returns {Record<string, string>}
 */
export function readSkillFiles(dir, { skip } = {}) {
  const root = path.resolve(dir)
  const files = {}
  let count = 0
  let total = 0
  let readable
  const stat = rel => {
    try { return lstatSync(path.join(root, rel)) } catch { return null }
  }
  const walk = (folder, depth) => {
    for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true }).sort((a, b) => byBytes(a.name, b.name))) {
      const rel = `${folder}/${entry.name}`
      if (skip?.(rel)) continue
      if (entry.isDirectory()) {
        if (depth < MAX_SKILL_DEPTH + 3 && !SKIP_SEGMENTS.has(entry.name.toLowerCase()) && readable.folder(rel)) walk(rel, depth + 1)
        continue
      }
      if (!entry.isFile() || count >= MAX_LOADED_FILES || !readable.file(rel)) continue
      const size = stat(rel)?.size
      if (size === undefined || size > MAX_SKILL_FILE_BYTES || total + size > MAX_LOADED_BYTES) continue
      const bytes = readFileSync(path.join(root, rel))
      const text = bytes.toString('utf8')
      if (bytes.includes(0) || !bytes.equals(Buffer.from(text))) continue
      files[rel] = text
      count += 1
      total += size
    }
  }
  for (const skillRoot of HIDDEN_ROOTS) {
    // A link on the way could lead out of the folder.
    const parts = skillRoot.split('/')
    if (!parts.every((_, i) => stat(parts.slice(0, i + 1).join('/'))?.isDirectory())) continue
    readable ??= readableFiles(root)
    walk(skillRoot, 0)
  }
  return files
}

/**
 * Builds a skill catalog from workspace paths.
 *
 * `read(path, maxBytes)` returns `{ text, truncated }` for a readable text file,
 * or undefined for a missing or binary one. `size(path)` gives its byte length.
 * Only SKILL.md bodies and the name of each supporting file are kept; a
 * supporting file is read on demand, within `maxReadBytes`.
 *
 * @param {{
 *   paths: Iterable<string>,
 *   read: (path: string, maxBytes: number) => { text: string, truncated: boolean } | undefined,
 *   size: (path: string) => number,
 *   roots?: readonly string[],
 *   maxSkills?: number,
 *   maxSkillBytes?: number,
 *   maxDepth?: number,
 *   maxFiles?: number,
 *   maxReadBytes?: number
 * }} options
 */
export function createSkillCatalog({
  paths,
  read,
  size,
  roots = SKILL_ROOTS,
  maxSkills = MAX_SKILLS,
  maxSkillBytes = MAX_SKILL_FILE_BYTES,
  maxDepth = MAX_SKILL_DEPTH,
  maxFiles = MAX_SKILL_FILES,
  maxReadBytes = MAX_SKILL_FILE_BYTES
} = {}) {
  if (typeof read !== 'function' || typeof size !== 'function') {
    throw new TypeError('createSkillCatalog requires read and size functions')
  }
  const all = [...paths].filter(path => typeof path === 'string').sort(byBytes)
  const allSet = new Set(all)
  const records = new Map()
  const taken = new Set()
  const summary = []

  for (const root of roots) {
    const prefix = root.replace(/\/+$/, '') + '/'
    for (const file of all) {
      if (summary.length >= maxSkills) break
      if (!file.startsWith(prefix)) continue
      const suffix = '/' + SKILL_FILE
      if (!file.endsWith(suffix)) continue
      const dir = file.slice(0, -suffix.length)
      if (!dir || !allSet.has(dir + suffix)) continue
      const relativeDir = dir.slice(prefix.length)
      if (!relativeDir) continue
      const parts = relativeDir.split('/')
      if (parts.some(part => !part || part === '.' || part === '..' || SKIP_SEGMENTS.has(part.toLowerCase()))) continue
      if (parts.length > maxDepth) continue

      const declared = size(file)
      if (!Number.isFinite(declared) || declared > maxSkillBytes) continue
      const loaded = read(file, maxSkillBytes)
      if (!loaded || loaded.truncated || typeof loaded.text !== 'string') continue
      const parsed = parseSkillFile(loaded.text)
      if (!parsed) continue
      const fm = parsed.frontmatter
      const dirName = parts.at(-1)
      // A display name such as "My Skill" falls back to the folder name.
      const name = validName(fm.name) ? fm.name : dirName
      if (!validName(name) || taken.has(name)) continue
      // The author kept this one for people to start, and it also hides any namesake.
      if (String(fm['disable-model-invocation']).trim().toLowerCase() === 'true') {
        taken.add(name)
        continue
      }
      const description = descriptionOf(fm, parsed.body)
      if (!description) continue

      const relativeFiles = []
      const byRelative = new Map()
      for (const candidate of all) {
        if (relativeFiles.length >= maxFiles) break
        if (!candidate.startsWith(dir + '/')) continue
        const rel = candidate.slice(dir.length + 1)
        if (rel === SKILL_FILE) continue
        if (!rel || rel.split('/').some(part => !part || part === '.' || part === '..' || SKIP_SEGMENTS.has(part.toLowerCase()))) continue
        if (SECRET_FILES.test(rel)) continue
        relativeFiles.push(Object.freeze({ path: rel, bytes: Math.max(0, size(candidate) || 0) }))
        byRelative.set(rel, candidate)
      }
      const files = Object.freeze(relativeFiles)
      const record = Object.freeze({
        name,
        description,
        path: `${dir}/${SKILL_FILE}`,
        dir,
        body: parsed.body,
        files,
        readFile(rel) {
          const safe = validRelative(rel)
          if (!safe) return undefined
          const target = byRelative.get(safe)
          if (!target) return undefined
          const loadedFile = read(target, maxReadBytes)
          if (!loadedFile || typeof loadedFile.text !== 'string') return undefined
          return { text: loadedFile.text, truncated: loadedFile.truncated, bytes: Math.max(0, size(target) || 0) }
        }
      })
      records.set(name, record)
      taken.add(name)
      summary.push(Object.freeze({ name, description, path: record.path, dir }))
    }
  }

  return Object.freeze({
    list: Object.freeze(summary),
    get(name) {
      return typeof name === 'string' ? records.get(name) : undefined
    }
  })
}

/**
 * Builds a skill catalog from an inline file map { "path": "text" }.
 *
 * @param {Record<string, string>} files
 * @param {Parameters<typeof createSkillCatalog>[0] & { paths?: never, read?: never, size?: never }} [options]
 */
export function buildSkills(files, options = {}) {
  const paths = files && typeof files === 'object' ? Object.keys(files) : []
  return createSkillCatalog({
    ...options,
    paths,
    size: path => typeof files[path] === 'string' ? Buffer.byteLength(files[path]) : 0,
    read: (path, maxBytes) => {
      const text = files[path]
      if (typeof text !== 'string') return undefined
      const truncated = Buffer.byteLength(text) > maxBytes
      return { text: truncated ? truncateUtf8(text, maxBytes) : text, truncated }
    }
  })
}

// For a run whose first message has no repository map to list the skills in.
function toolIndex(skills) {
  const room = Math.max(0, Math.floor(MAX_INDEX_BYTES / skills.length) - 2)
  return skills.map(({ name, description }) => {
    const short = truncateUtf8(description, room - name.length - 2)
    return short ? `${name}: ${short}` : name
  }).join('; ')
}

/**
 * The `skill` tool definition for an external tool registry. With no name it
 * lists the skills; with a name it returns that skill's instructions; with a
 * path it reads a supporting file inside the skill's folder. Long text comes in
 * pages, and `nextOffset` asks for the next one.
 *
 * `index` puts a short list of the skills in the tool's description, for a model
 * that is not given one elsewhere.
 */
export function createSkillTool(catalog, { maxBodyBytes = MAX_SKILL_READ_BYTES, index = false } = {}) {
  const names = catalog.list.map(skill => skill.name)
  return {
    name: SKILL_TOOL,
    description: 'Load a workspace skill and follow its instructions for the task. Call with no arguments to list available skills, with name to read its SKILL.md, or with name and path to read a supporting file from its folder. If the result has nextOffset, call again with that offset and read the rest before acting.' +
      (index && names.length ? ` Skills: ${toolIndex(catalog.list)}` : ''),
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of an available skill.' },
        path: { type: 'string', description: 'Optional supporting file path inside the skill folder, relative to it.' },
        offset: { type: 'integer', description: 'The nextOffset of an earlier result.' }
      },
      additionalProperties: false
    },
    async execute(args = {}) {
      const { name, path: rel, offset = 0 } = args
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new ToolError('INVALID_ARGUMENT', 'offset must be a non-negative integer')
      }
      if (name === undefined) {
        if (rel !== undefined) throw new ToolError('INVALID_ARGUMENT', 'path needs a skill name')
        return { skills: catalog.list.map(skill => ({ name: skill.name, description: skill.description, path: skill.path })) }
      }
      if (typeof name !== 'string' || !name.trim()) {
        throw new ToolError('INVALID_ARGUMENT', 'name must be a non-empty skill name')
      }
      const record = catalog.get(name.trim())
      if (!record) {
        const available = names.length ? ` Available: ${names.join(', ')}.` : ''
        throw new ToolError('UNKNOWN_SKILL', `Unknown skill '${clip(name, 64)}'.${available}`)
      }
      // A skill often names its own SKILL.md, which is the body.
      if (rel !== undefined && rel !== SKILL_FILE) {
        if (typeof rel !== 'string' || !validRelative(rel)) {
          throw new ToolError('INVALID_ARGUMENT', 'path must be a relative path inside the skill folder')
        }
        const result = record.readFile(rel)
        if (!result) {
          const note = record.files.length
            ? ` Files: ${record.files.map(file => file.path).join(', ')}.`
            : ' This skill has no supporting files.'
          throw new ToolError('NOT_FOUND', `Skill '${record.name}' has no text file '${clip(rel, 128)}'.${note}`)
        }
        const { text, ...more } = page(result.text, offset, maxBodyBytes)
        return {
          name: record.name, path: rel, text, ...more,
          // The file is over what can be read at all.
          ...(result.truncated && !more.truncated && { truncated: true, originalBytes: result.bytes })
        }
      }
      const { text: body, ...more } = page(record.body, offset, maxBodyBytes)
      if (offset > 0) return { name: record.name, body, ...more }
      return {
        name: record.name,
        description: record.description,
        path: record.path,
        body,
        ...more,
        ...(record.files.length > 0 && { files: record.files })
      }
    }
  }
}
