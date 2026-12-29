// The journal, split so that each step writes only what changed:
//
//   cloud_runs_meta   one small row a run: phase, counters and the run's state
//   cloud_run_files   'base' once at insert, then only the paths that differ:
//                     'seed' for files a handoff or fork began with, 'head' for edits
//   cloud_run_facts   append-only, with the provider context of each model turn
//   cloud_run_events  append-only, read in pages
//
// The caller owns the transaction. Loaded file maps are frozen and shared, and an
// edit replaces the whole map, so the same map always means the same files.

import { closeSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const MAX_CACHED_RUNS = 16

/**
 * Opens a journal. It holds source code and conversations, so a new file is private to
 * this user. SQLite gives its -wal and -shm files the same mode. An existing file keeps
 * the mode that its owner chose.
 */
export function openDatabase(database) {
  if (typeof database === 'string' && database && database !== ':memory:' && !database.startsWith('file:')) {
    try { closeSync(openSync(database, 'wx', 0o600)) } catch (error) {
      // SQLite gives the better error for a folder that does not exist.
      if (!['EEXIST', 'ENOENT'].includes(error.code)) throw error
    }
  }
  return new DatabaseSync(database)
}

const overlay = (files, rows) => {
  if (!rows.length) return files
  const next = { ...files }
  for (const { path, text } of rows) {
    if (text === null) delete next[path]
    else Object.defineProperty(next, path, { value: text, enumerable: true, writable: true, configurable: true })
  }
  return Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1)))
}

/** The files, limits and engine of a stored run, for a process that will fork it. */
export function readStoredRun(database, runId) {
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    const row = db.prepare('SELECT state FROM cloud_runs_meta WHERE id = ?').get(runId)
    if (!row) return
    const { scope, engine, workspace } = JSON.parse(row.state)
    const files = db.prepare("SELECT path, text FROM cloud_run_files WHERE runId = ? AND kind = 'base' ORDER BY path").all(runId)
    return { scope, engine, workspace, files: Object.fromEntries(files.map(({ path, text }) => [path, text])) }
  } finally {
    db.close()
  }
}

export function createStore(db, atomic) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cloud_runs_meta (
      id TEXT PRIMARY KEY, launchKey TEXT UNIQUE, phase TEXT NOT NULL, generation INTEGER NOT NULL,
      factCount INTEGER NOT NULL, eventCount INTEGER NOT NULL, pending TEXT, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cloud_run_files (
      runId TEXT, kind TEXT, path TEXT, text TEXT, PRIMARY KEY (runId, kind, path)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS cloud_run_facts (
      runId TEXT, seq INTEGER, fact TEXT NOT NULL, context TEXT, PRIMARY KEY (runId, seq)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS cloud_run_events (
      runId TEXT, seq INTEGER, event TEXT NOT NULL, PRIMARY KEY (runId, seq)) WITHOUT ROWID;
  `)
  const byId = db.prepare('SELECT * FROM cloud_runs_meta WHERE id = ?')
  const byKey = db.prepare('SELECT state FROM cloud_runs_meta WHERE launchKey = ?')
  const addMeta = db.prepare('INSERT INTO cloud_runs_meta VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const setMeta = db.prepare(`UPDATE cloud_runs_meta
    SET phase = ?, generation = ?, factCount = ?, eventCount = ?, pending = ?, state = ? WHERE id = ?`)
  const listMeta = db.prepare('SELECT state FROM cloud_runs_meta WHERE ? IS NULL OR phase = ? ORDER BY rowid LIMIT ?')
  const activeMeta = db.prepare("SELECT state FROM cloud_runs_meta WHERE phase != 'finished' AND pending IS NULL ORDER BY rowid")
  const openDigests = db.prepare("SELECT DISTINCT json_extract(state, '$.digest') AS digest FROM cloud_runs_meta WHERE phase != 'finished'")
  const putFile = db.prepare('INSERT OR REPLACE INTO cloud_run_files VALUES (?, ?, ?, ?)')
  const filesOf = db.prepare('SELECT path, text FROM cloud_run_files WHERE runId = ? AND kind = ? ORDER BY path')
  const addFact = db.prepare('INSERT INTO cloud_run_facts VALUES (?, ?, ?, ?)')
  const factsAfter = db.prepare('SELECT seq, fact, context FROM cloud_run_facts WHERE runId = ? AND seq > ? ORDER BY seq')
  const addEvent = db.prepare('INSERT INTO cloud_run_events VALUES (?, ?, ?)')
  const eventsAfter = db.prepare('SELECT event FROM cloud_run_events WHERE runId = ? AND seq > ? ORDER BY seq LIMIT ?')

  // Holds committed data only. forget() drops it when a transaction rolls back.
  const cache = new Map()
  // What each loaded run looked like in the journal, so save() can find the changes.
  const loaded = new WeakMap()
  const decode = row => row && JSON.parse(row.state)

  function entry(id) {
    let found = cache.get(id)
    if (found) cache.delete(id)
    else found = { facts: [], lastSeq: 0 }
    cache.set(id, found)
    if (cache.size > MAX_CACHED_RUNS) cache.delete(cache.keys().next().value)
    return found
  }
  function baseOf(id) {
    const held = entry(id)
    held.base ??= Object.freeze(overlay({}, filesOf.all(id, 'base')))
    return held.base
  }
  // The files a run began with. A handoff or fork begins with someone else's edits.
  const startOf = id => overlay(baseOf(id), filesOf.all(id, 'seed'))
  function headOf({ id, generation }) {
    const held = entry(id)
    if (held.head?.generation !== generation) {
      held.head = { generation, files: Object.freeze(overlay(startOf(id), filesOf.all(id, 'head'))) }
    }
    return held.head.files
  }
  function factsOf(id) {
    const held = entry(id)
    for (const { seq, fact, context } of factsAfter.all(id, held.lastSeq)) {
      held.facts.push({ seq, fact: Object.freeze(JSON.parse(fact)), context: context && JSON.parse(context) })
      held.lastSeq = seq
    }
    return held.facts
  }

  function read(id) {
    const row = byId.get(id)
    if (!row) return
    const run = decode(row)
    const replaced = new Set(run.replacedFacts)
    const facts = factsOf(id).filter(({ seq }) => !replaced.has(seq))
    const contexts = facts.filter(({ context }) => context).map(({ fact, context }) => [fact.callId, context])
    run.base = baseOf(id)
    run.files = headOf(row)
    run.facts = facts.map(({ fact }) => fact)
    // Only the length matters: it numbers the next event. page() reads the contents.
    run.events = new Array(row.eventCount)
    if (contexts.length) run.turnContext = Object.fromEntries(contexts)
    loaded.set(run, { row, files: run.files, facts })
    return run
  }

  function writeChanges(id, kind, before, after) {
    for (const path of Object.keys(before)) if (!Object.hasOwn(after, path)) putFile.run(id, kind, path, null)
    for (const [path, text] of Object.entries(after)) {
      if (!Object.hasOwn(before, path) || before[path] !== text) putFile.run(id, kind, path, text)
    }
  }

  function save(run, launchKey) {
    // `start` is given once, for a new run whose files already hold edits of its own journal.
    const { files, base, start = files, events, facts, turnContext, ...state } = run
    const previous = loaded.get(run)
    const { id } = run
    if (!previous) {
      for (const [path, text] of Object.entries(base)) putFile.run(id, 'base', path, text)
      if (start !== base) writeChanges(id, 'seed', base, start)
      if (files !== start) writeChanges(id, 'head', start, files)
    } else if (previous.row.generation !== run.generation) {
      writeChanges(id, 'head', previous.files, files)
      entry(id).head = { generation: run.generation, files: Object.freeze(files) }
    }
    // A committed fact is never rewritten. One that a later step took back stays
    // in the table, and the run's state lists it as replaced.
    let kept = 0
    const before = previous?.facts ?? []
    while (kept < before.length && before[kept].fact === facts[kept]) kept++
    if (kept < before.length) {
      state.replacedFacts = [...state.replacedFacts ?? [], ...before.slice(kept).map(({ seq }) => seq)]
    }
    let factCount = previous?.row.factCount ?? 0
    for (const fact of facts.slice(kept)) {
      const context = fact.kind === 'call' ? turnContext?.[fact.callId] : undefined
      addFact.run(id, ++factCount, JSON.stringify(fact), context ? JSON.stringify(context) : null)
    }
    for (let i = previous?.row.eventCount ?? 0; i < events.length; i++) addEvent.run(id, i + 1, JSON.stringify(events[i]))
    const columns = [run.phase, run.generation, factCount, events.length, run.pending?.id ?? null, JSON.stringify(state)]
    if (previous) setMeta.run(...columns, id)
    else addMeta.run(id, launchKey, ...columns)
  }

  // Databases from 0.3 and earlier keep a whole run in one row.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cloud_runs'").get()) {
    const old = db.prepare('SELECT id, launchKey, state FROM cloud_runs WHERE id = ?')
    const missing = db.prepare('SELECT id FROM cloud_runs WHERE id NOT IN (SELECT id FROM cloud_runs_meta) ORDER BY rowid')
    atomic(() => {
      for (const { id } of missing.all()) {
        const row = old.get(id)
        save(decode(row), row.launchKey)
      }
    })
  }

  return {
    read,
    save,
    forget: () => cache.clear(),
    meta: id => decode(byId.get(id)),
    getByKey: key => decode(byKey.get(key)),
    list: (phase, limit) => listMeta.all(phase, phase, limit).map(decode),
    active: () => activeMeta.all().map(decode),
    openDigests: () => openDigests.all().map(({ digest }) => digest),
    base: id => byId.get(id) && baseOf(id),
    start: id => byId.get(id) && startOf(id),
    head(id) {
      const row = byId.get(id)
      return row && headOf(row)
    },
    page(id, after, limit) {
      const rows = eventsAfter.all(id, after, limit + 1)
      return { events: rows.slice(0, limit).map(({ event }) => JSON.parse(event)), hasMore: rows.length > limit }
    }
  }
}
