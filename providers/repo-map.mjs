// A short, deterministic map of a workspace: which files there are, what the most
// relevant ones define, and the project's own notes for agents. It goes into the
// first message once, so the model can skip its first round of listing and searching.

const DEFAULT_MAX_BYTES = 6144
const MAX_SCAN_CHARS = 256 * 1024
const MAX_LINE_CHARS = 240
const MAX_SYMBOLS_PER_FILE = 24
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md']

const JS = [
  /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var|interface|type|enum|namespace)\s+([\w$]+)/,
  /^(?:async\s+)?(?:function\s*\*?|class)\s+([\w$]+)/
]
const LANGUAGES = [
  [/\.(?:[cm]?[jt]s|[jt]sx)$/, JS],
  [/\.pyi?$/, [/^(?: {4}|\t)?(?:async\s+)?(?:def|class)\s+(\w+)/]],
  [/\.go$/, [/^func\s+(?:\([^)]*\)\s*)?(\w+)/, /^type\s+(\w+)/]],
  [/\.rs$/, [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)?(?:fn|struct|enum|trait|type|mod)\s+(\w+)/]],
  [/\.blood$/, [/^\s*(?:pub\s+|priv\s+)?(?:fn|struct|enum)\s+([\w.]+)/]]
]

const COMMON_WORDS = new Set(('the and for with that this from into all any are not its use make add fix run file files ' +
  'code test tests should when then new only you your must can also each one two').split(' '))

/** Lowercase words of a text, with camelCase and snake_case names split as well. */
function words(text) {
  const found = new Set()
  for (const [name] of text.matchAll(/[A-Za-z][A-Za-z0-9_]{2,}/g)) {
    for (const part of [name, ...name.split(/_|(?<=[a-z0-9])(?=[A-Z])/)]) {
      const word = part.toLowerCase()
      if (word.length > 2 && !COMMON_WORDS.has(word)) found.add(word)
    }
  }
  return found
}

function symbolsOf(path, text) {
  const patterns = LANGUAGES.find(([extension]) => extension.test(path))?.[1]
  if (!patterns) return []
  const symbols = []
  const lines = text.slice(0, MAX_SCAN_CHARS).split('\n')
  for (let i = 0; i < lines.length && symbols.length < MAX_SYMBOLS_PER_FILE; i++) {
    const line = lines[i].slice(0, MAX_LINE_CHARS)
    const name = patterns.map(pattern => pattern.exec(line)?.[1]).find(Boolean)
    if (name) symbols.push(`${name}:${i + 1}`)
  }
  return symbols
}

const size = bytes => bytes < 1000 ? `${bytes}` : `${(bytes / 1000).toFixed(bytes < 10_000 ? 1 : 0)}k`

/** Joins lines while they fit, and says how many did not. */
function fit(lines, maxBytes, more) {
  const kept = []
  // Leaves room for the closing line.
  let left = maxBytes - 64
  for (const line of lines) {
    const bytes = Buffer.byteLength(line) + 1
    if (bytes > left) break
    kept.push(line)
    left -= bytes
  }
  if (kept.length < lines.length) kept.push(`(${lines.length - kept.length} more ${more})`)
  return kept.join('\n')
}

function excerpt(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text
  const cut = Buffer.from(text).subarray(0, Math.max(0, maxBytes - 16)).toString('utf8').replace(/\uFFFD+$/, '')
  return cut.slice(0, Math.max(cut.lastIndexOf('\n'), 0) || cut.length) + '\n[...]'
}

// Every name matters more than any one description, so descriptions give way first.
function skillLines(skills, maxBytes) {
  const lines = skills.map(({ name, description }) => `${name}: ${description}`)
  if (lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0) <= maxBytes - 64) return lines
  const each = Math.max(48, Math.floor((maxBytes - 64) / lines.length) - 1)
  return lines.map(line => Buffer.byteLength(line) <= each
    ? line
    : Buffer.from(line).subarray(0, each - 3).toString('utf8').replace(/\uFFFD+$/, '') + '...')
}

// One line a directory. A directory too long for a line is cut, never the whole map.
function tree(entries) {
  const folders = new Map()
  for (const { path, bytes } of entries) {
    const slash = path.lastIndexOf('/')
    const folder = slash < 0 ? './' : path.slice(0, slash + 1)
    if (!folders.has(folder)) folders.set(folder, [])
    folders.get(folder).push(`${path.slice(slash + 1)} ${size(bytes)}`)
  }
  return [...folders].map(([folder, names]) => {
    const shown = names.slice(0, 40)
    return `${folder} ${shown.join(', ')}${names.length > shown.length ? `, and ${names.length - shown.length} more` : ''}`
  })
}

/**
 * @param {Record<string, string>} files
 * @param {{
 *   task?: string,
 *   maxBytes?: number,
 *   includeInstructions?: boolean,
 *   sizes?: Record<string, number>,
 *   skills?: ReadonlyArray<{ name: string, description: string, path: string }>
 * }} [options]
 *   `sizes` names files whose text is not at hand, for a workspace too large to load.
 *   `skills` adds a short index of workspace skills to load with the skill tool.
 * @returns {string} at most `maxBytes` bytes
 */
export function buildRepoMap(
  files,
  { task = '', maxBytes = DEFAULT_MAX_BYTES, includeInstructions = true, sizes, skills } = {}
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 512 || maxBytes > 65536) {
    throw new RangeError('maxBytes must be an integer between 512 and 65536')
  }
  const wanted = words(task)
  const entries = Object.keys(sizes ? { ...sizes, ...files } : files).sort().map(path => {
    const text = files[path] ?? ''
    const symbols = symbolsOf(path, text)
    const inPath = words(path.replaceAll(/[/.-]/g, ' '))
    const inSymbols = words(symbols.join(' '))
    let score = 0
    for (const word of wanted) score += (inPath.has(word) ? 4 : 0) + (inSymbols.has(word) ? 2 : 0)
    return { path, bytes: sizes?.[path] ?? Buffer.byteLength(text), symbols, score }
  })

  const parts = ['Repository map. Sizes are in bytes, and numbers after names are line numbers.']
  let left = maxBytes - Buffer.byteLength(parts[0])
  const section = (title, share, build) => {
    const room = Math.floor(left * share) - Buffer.byteLength(title) - 4
    const body = room > 80 ? build(room) : ''
    if (!body) return
    parts.push(`${title}\n${body}`)
    left -= Buffer.byteLength(parts.at(-1)) + 2
  }
  if (Array.isArray(skills) && skills.length > 0) {
    section('Skills (load a matching one with the skill tool before starting its task):', 0.35, room =>
      fit(skillLines(skills, room), room, 'skills'))
  }
  const notes = includeInstructions && INSTRUCTION_FILES.find(path => (files[path]?.trim().length ?? 0) > 40)
  if (notes) section(`Project notes from ${notes}:`, 0.3, room => excerpt(files[notes].trim(), room))
  section('Files:', 0.5, room => fit(tree(entries), room, 'folders'))
  const ranked = entries.filter(({ symbols }) => symbols.length)
    .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1))
  if (ranked.length) {
    section('Definitions, most relevant first:', 1, room =>
      fit(ranked.map(({ path, symbols }) => `${path}: ${symbols.join(' ')}`), room, 'files'))
  }
  return parts.join('\n\n')
}

// Only include complete, explicitly named source files. A partial excerpt can
// look like the whole file to a model using write_file. Share the map's cap.
export function withTaskFiles(map, files, task, writable) {
  const paths = new Set(task.match(/[\w./-]+/g)?.map(token => token.replace(/^\.\//, '').replace(/\.+$/, '')))
  const header = '\n\nInitial files (JSON, before any tool calls). Use these directly unless changed:'
  let added = ''
  for (const path of paths) {
    if (!Object.hasOwn(files, path) || !/\.(?:[cm]?[jt]sx?|py|go|rs|blood|md)$/.test(path)) continue
    const text = files[path]
    if (text.length > 2048) continue
    const row = '\n' + JSON.stringify({ path, writable: writable.includes(path), text })
    if (Buffer.byteLength(added + row) <= 2048) added += row
  }
  const seeded = map + header + added
  return added && Buffer.byteLength(seeded) <= DEFAULT_MAX_BYTES ? seeded : map
}
