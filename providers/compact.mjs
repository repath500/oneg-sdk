// Trims tool output that a later step has made obsolete from what the model
// sees. The journal and the Blood reducer always keep the full facts.
//
// The result depends only on the turns, and a trim decided after turn k uses
// only turns up to k. Every later request repeats the same decisions, so the
// history stays append-only, and prompt caches stay warm, between two trims.

/** Turns at the end that are never touched. */
const KEEP_TURNS = 4
/** Shorter results are not worth replacing. */
const MIN_RESULT_BYTES = 512
/** A trim costs one cache miss, so it has to free at least this share of the limit. */
const MIN_SAVING = 1 / 4
/** With `trimLarge`, an old result above this is cut to its start and end. */
const LARGE_RESULT_BYTES = 8192
const PREVIEW_CHARS = 1024

export const TRIMMED_RESULT = JSON.stringify({
  trimmed: true,
  message: 'Removed to save context. A later edit or a repeat of this call replaced this output. Call the tool again if you need it.'
})
const TRIMMED_BYTES = Buffer.byteLength(TRIMMED_RESULT)

const EDITS = new Set(['apply_patch', 'write_file', 'delete_file', 'move_file'])
// Their output describes the whole workspace, so any accepted edit outdates it.
const WORKSPACE_READS = new Set(['list', 'glob', 'search', 'exec', 'run_recipe'])
/** The other built-in tools return little, or a listing that a repeat of the call replaces. */
const SMALL_RESULTS = new Set([...EDITS, 'list', 'glob', 'search', 'run_recipe', 'submit_result'])

function parse(args) {
  try { return JSON.parse(args) ?? {} } catch { return {} }
}

// A file that failed in a batch looks like { path, error }. File contents may hold
// that text too, so look at the entries and not at the string.
function hasFailedFile(result) {
  const entries = parse(result)
  return Array.isArray(entries) && entries.some(entry => entry?.error !== undefined)
}

function preview(result) {
  const head = result.slice(0, PREVIEW_CHARS).toWellFormed()
  const tail = result.slice(-PREVIEW_CHARS).toWellFormed()
  return JSON.stringify({
    trimmed: true, originalBytes: Buffer.byteLength(result), preview: `${head}\n[...]\n${tail}`
  })
}

// The turn after which each call's output is obsolete. Walking backwards means
// the nearest later replacement is always the one on record.
function findReplacements(turns) {
  const editedAt = new Map()
  const readAt = new Map()
  const repeatedAt = new Map()
  let anyEditAt = Infinity
  const calls = []
  for (let turn = turns.length - 1; turn >= 0; turn--) {
    for (const call of (turns[turn].calls ?? []).toReversed()) {
      const { name } = call
      const args = parse(call.args)
      const failed = call.result.startsWith('{"error":')
      const signature = name + '\0' + call.args
      let staleAt = Infinity
      if (name === 'read' || name === 'read_many') {
        const paths = name === 'read' ? [args.path] : args.paths ?? []
        const replaced = paths.map(path => Math.min(editedAt.get(path) ?? Infinity, readAt.get(path) ?? Infinity))
        // A batch goes only when every file in it has been replaced.
        staleAt = Math.min(paths.length ? Math.max(...replaced) : Infinity, repeatedAt.get(signature) ?? Infinity)
        const whole = args.startLine === undefined && args.endLine === undefined
        if (!failed && whole && !(name === 'read_many' && hasFailedFile(call.result))) {
          for (const path of paths) readAt.set(path, turn)
        }
      } else if (WORKSPACE_READS.has(name)) {
        staleAt = Math.min(anyEditAt, repeatedAt.get(signature) ?? Infinity)
      } else if (EDITS.has(name) && !failed) {
        for (const path of name === 'move_file' ? [args.from, args.to] : [args.path]) editedAt.set(path, turn)
        anyEditAt = turn
      }
      if (!failed) repeatedAt.set(signature, turn)
      // External tools have unknown meaning, so staleAt stays Infinity for them.
      calls.push({ call, turn, staleAt, bytes: Buffer.byteLength(call.result) })
    }
  }
  return calls
}

/**
 * Replaces obsolete results in place once a history passes `limit` bytes.
 *
 * @param {Array<{ calls?: Array<{ name: string, args: string, result: string }> }>} turns
 * @param {number} limit
 * @param {{ minSaving?: number, trimLarge?: boolean }} [options] `trimLarge` also cuts old
 *   results that are still current, once removing the obsolete ones is not enough.
 * @returns {number} bytes removed
 */
export function compactTurns(turns, limit, { minSaving = MIN_SAVING, trimLarge = false } = {}) {
  const sizes = turns.map(({ calls = [] }) =>
    calls.reduce((sum, { args, result }) => sum + Buffer.byteLength(args) + Buffer.byteLength(result), 0))
  if (sizes.reduce((sum, size) => sum + size, 0) <= limit) return 0

  const calls = findReplacements(turns)
  let obsolete = calls.filter(({ staleAt, bytes }) => staleAt !== Infinity && bytes >= MIN_RESULT_BYTES)
  let large = trimLarge
    ? calls.filter(({ call, bytes }) => bytes > LARGE_RESULT_BYTES && !SMALL_RESULTS.has(call.name))
      .map(entry => ({ ...entry, short: preview(entry.call.result) }))
    : []
  let live = 0
  let removed = 0
  for (let last = 0; last < turns.length && (obsolete.length || large.length); last++) {
    live += sizes[last]
    if (live <= limit) continue
    const old = ({ turn }) => turn <= last - KEEP_TURNS
    const stale = obsolete.filter(entry => entry.staleAt <= last && old(entry))
    const gone = new Set(stale.map(({ call }) => call))
    let saving = stale.reduce((sum, { bytes }) => sum + bytes - TRIMMED_BYTES, 0)
    const cut = live - saving > limit ? large.filter(entry => old(entry) && !gone.has(entry.call)) : []
    saving += cut.reduce((sum, { bytes, short }) => sum + bytes - Buffer.byteLength(short), 0)
    if (saving < limit * minSaving) continue
    for (const { call } of stale) call.result = TRIMMED_RESULT
    for (const { call, short } of cut) {
      call.result = short
      gone.add(call)
    }
    obsolete = obsolete.filter(({ call }) => !gone.has(call))
    large = large.filter(({ call }) => !gone.has(call))
    live -= saving
    removed += saving
  }
  return removed
}
