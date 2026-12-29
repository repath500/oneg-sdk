import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { emit, error, id, reply, summary, transport } from './transport.mjs'
import { registerRoute, registerTemplate } from './workspace.mjs'
import { dispatch, finish, prepare, settle } from './worker.mjs'

const reject = code => reply({ ready: false, resourcesAllocated: false, issues: [{ code, path: '/' }] })
const progress = run => run && ({ ...summary(run), generation: run.generation, pending: run.pending })

// A trusted process registers complete routes and/or reusable policy templates.
// Requests can select a route or instantiate a registered template within its
// policy bounds, but cannot install adapters or widen allowed commands/limits.
// onDelta receives live provisional text. It is never journaled or replayed.
export function createCloudHost({ database = ':memory:', routes = [], templates = [], onDelta }) {
  if (!Array.isArray(routes) || !Array.isArray(templates) || (!routes.length && !templates.length)) {
    throw new TypeError('Expected registered routes or templates')
  }
  if (onDelta !== undefined && typeof onDelta !== 'function') throw new TypeError('Expected onDelta function')
  const catalog = routes.map(registerRoute)
  const templateList = templates.map(registerTemplate)
  const byHash = new Map(catalog.map(route => [route.hash, route]))
  if (new Set(catalog.map(route => JSON.stringify(route.spec))).size !== catalog.length) {
    throw new TypeError('Ambiguous routes')
  }
  if (new Set(templateList.map(t => t.id)).size !== templateList.length) {
    throw new TypeError('Ambiguous templates')
  }
  const active = new Map()
  const devGuests = new Map()
  const subscribers = new Map()
  const db = new DatabaseSync(database)
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS cloud_plans (id TEXT PRIMARY KEY, digest TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS cloud_runs (id TEXT PRIMARY KEY, launchKey TEXT UNIQUE, state TEXT);
  `)
  const stmtBegin = db.prepare('BEGIN IMMEDIATE')
  const stmtCommit = db.prepare('COMMIT')
  const stmtRollback = db.prepare('ROLLBACK')
  const stmtRead = db.prepare('SELECT state FROM cloud_runs WHERE id = ?')
  const stmtByKey = db.prepare('SELECT state FROM cloud_runs WHERE launchKey = ?')
  const stmtListRuns = db.prepare('SELECT state FROM cloud_runs')
  const stmtSavedPlan = db.prepare('SELECT * FROM cloud_plans WHERE id = ?')
  const stmtUpdate = db.prepare('UPDATE cloud_runs SET state = ? WHERE id = ?')
  const stmtInsertPlan = db.prepare('INSERT INTO cloud_plans VALUES (?, ?, ?)')
  const stmtInsertRun = db.prepare('INSERT INTO cloud_runs VALUES (?, ?, ?)')
  const decode = row => row && JSON.parse(row.state)
  const read = runId => decode(stmtRead.get(runId))
  const getByKey = key => decode(stmtByKey.get(key))
  const savedPlan = planId => stmtSavedPlan.get(planId)

  function notify(runId, events) {
    const set = subscribers.get(runId)
    if (!set || !set.size) return
    for (const evt of events) {
      for (const listener of [...set]) {
        try { listener(evt) } catch {}
      }
    }
  }

  function subscribe(runId, listener) {
    if (typeof listener !== 'function') throw new TypeError('Expected listener function')
    let set = subscribers.get(runId)
    if (!set) {
      set = new Set()
      subscribers.set(runId, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (!set.size) subscribers.delete(runId)
    }
  }

  function atomic(fn) {
    stmtBegin.run()
    try {
      const result = fn()
      stmtCommit.run()
      return result
    } catch (cause) {
      stmtRollback.run()
      throw cause
    }
  }
  function update(runId, change) {
    let emitted = []
    const run = atomic(() => {
      const current = read(runId)
      if (!current || current.result) return current
      const before = current.events.length
      change(current)
      emitted = current.events.slice(before)
      stmtUpdate.run(JSON.stringify(current), runId)
      return current
    })
    if (emitted.length) notify(runId, emitted)
    return run
  }
  function resolveSpecRoute(spec) {
    const exact = catalog.find(entry => isDeepStrictEqual(entry.spec, spec))
    if (exact) return exact
    if (typeof spec?.template === 'string') {
      for (const tmpl of templateList) {
        if (tmpl.id !== spec.template) continue
        let materialized
        try { materialized = tmpl.materialize(spec) } catch { return null }
        if (materialized) {
          byHash.set(materialized.hash, materialized)
          return materialized
        }
      }
    }
    return null
  }
  function getPlan(planId) {
    const saved = savedPlan(planId)
    if (!saved) return error('NOT_FOUND', 'Unknown plan', 404)
    const route = byHash.get(saved.digest)
    if (!route || saved.expires <= Date.now()) return reject('PLAN_STALE')
    return reply({
      id: planId, digest: saved.digest, expiresAt: new Date(saved.expires).toISOString(),
      ready: true, resolved: route.spec, row: route.row, limits: route.spec.limits,
      evidence: { status: 'experimental' }, warnings: ['Uncertified route. Real adapters incur charges.']
    })
  }
  function plan(spec) {
    const route = resolveSpecRoute(spec)
    if (!route) return reject('ROUTE_NOT_REGISTERED')
    const planId = id('plan')
    stmtInsertPlan.run(planId, route.hash, Date.now() + 300000)
    return getPlan(planId)
  }
  function insert(route, planId, key, extra = {}) {
    const run = {
      id: id('run'), attemptId: id('attempt'), sessionId: id('session'), phase: 'accepted',
      planId, digest: route.hash, row: route.row, facts: [], events: [],
      base: route.source, files: route.source, generation: 0, cleanup: 'not_started',
      deadline: Date.now() + route.spec.limits.wallSeconds * 1000,
      usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0, inferenceMicrosUSD: route.pricing ? 0 : null },
      scope: { source: route.spec.source, policy: route.spec.policy, task: route.spec.task },
      ...extra
    }
    emit(run, 'run.accepted', { row: route.row, ...(run.continuedFrom && { continuedFrom: run.continuedFrom }) })
    stmtInsertRun.run(run.id, key, JSON.stringify(run))
    return run
  }
  function start(body, key) {
    if (!key?.trim() || key.length > 200 || typeof body?.planId !== 'string' ||
        typeof body.digest !== 'string' || Object.keys(body).length !== 2) {
      return error('INVALID_LAUNCH', 'Expected idempotency key, planId and digest')
    }
    return atomic(() => {
      const prior = getByKey(key)
      if (prior) {
        if (prior.digest !== body.digest || prior.planId !== body.planId) {
          return error('KEY_CONFLICT', 'Launch key already bound', 409)
        }
        return reply(summary(prior), 202)
      }
      const saved = savedPlan(body.planId)
      const route = byHash.get(body.digest)
      if (!route || saved?.digest !== body.digest || saved.expires <= Date.now()) {
        return error('PLAN_STALE', 'Resolve a new plan', 409)
      }
      return reply(summary(insert(route, saved.id, key)), 202)
    })
  }

  function listRuns(query = {}) {
    const phaseFilter = typeof query.phase === 'string' && query.phase.length ? query.phase : null
    const rawLimit = query.limit !== undefined ? Number(query.limit) : 50
    if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 200) {
      throw new TypeError('limit must be an integer between 1 and 200')
    }
    const rows = stmtListRuns.all()
    const runs = []
    for (const row of rows) {
      const run = JSON.parse(row.state)
      if (phaseFilter && run.phase !== phaseFilter) continue
      runs.push({
        ...summary(run),
        generation: run.generation,
        ...(run.result?.outcome && { outcome: run.result.outcome }),
        ...(run.continuedFrom && { continuedFrom: run.continuedFrom })
      })
      if (runs.length >= rawLimit) break
    }
    return { runs }
  }

  function listActiveRuns() {
    const rows = stmtListRuns.all()
    const out = []
    for (const row of rows) {
      const run = JSON.parse(row.state)
      if (run.phase !== 'finished' && !run.pending) out.push(summary(run))
    }
    return out
  }

  // Continue a stopped run on another registered route. Only host-journaled
  // files move. Provider transcripts, guest state and call IDs never do. The
  // new route has its own limits, so an operator must opt in to each handoff.
  function handoff(runId, spec, { idempotencyKey: key } = {}) {
    if (typeof key !== 'string' || !/^[!-~]{1,200}$/.test(key)) throw new TypeError('Expected idempotencyKey')
    const route = resolveSpecRoute(spec)
    if (!route) throw new Error('Route not registered')
    return atomic(() => {
      const prior = getByKey(key)
      if (prior) {
        if (prior.continuedFrom !== runId || prior.digest !== route.hash) throw new Error('Launch key already bound')
        return progress(prior)
      }
      const from = read(runId)
      if (!from?.result) throw new Error('Only a finished run can be handed off')
      if (from.result.outcome === 'succeeded') throw new Error('Run already succeeded')
      const { source, policy, task } = route.spec
      const same = isDeepStrictEqual(from.base, route.source) && from.scope &&
        isDeepStrictEqual(from.scope, { source, policy, task })
      if (!same) throw new Error('Route differs in source, task or allowed files')
      return progress(insert(route, null, key, {
        continuedFrom: runId, files: from.files, generation: from.generation
      }))
    })
  }

  async function closeDevGuest(runId) {
    const dev = devGuests.get(runId)
    if (!dev) return 'not_started'
    devGuests.delete(runId)
    let guest = dev.guest
    if (!guest && dev.pending) {
      try { guest = await dev.pending } catch { return 'not_started' }
    }
    if (!guest) return 'not_started'
    try {
      await guest.close()
      return 'confirmed'
    } catch {
      return 'unconfirmed'
    }
  }

  function devHandle(runId) {
    return {
      hasWarm() {
        return devGuests.has(runId)
      },
      prewarm(createGuest) {
        if (devGuests.has(runId)) return
        const entry = { guest: null, paths: new Set(), pending: null }
        entry.pending = Promise.resolve()
          .then(() => createGuest())
          .then(guest => {
            entry.guest = guest
            entry.pending = null
            if (devGuests.get(runId) !== entry) {
              // Run already finished or closed while booting — destroy immediately.
              void guest.close().catch(() => {})
              return null
            }
            return guest
          })
          .catch(() => {
            entry.pending = null
            if (devGuests.get(runId) === entry) devGuests.delete(runId)
            return null
          })
        devGuests.set(runId, entry)
      },
      async acquire(createGuest) {
        let dev = devGuests.get(runId)
        if (dev?.pending) {
          await dev.pending
          dev = devGuests.get(runId)
        }
        if (!dev || !dev.guest) {
          const guest = await createGuest()
          dev = { guest, paths: new Set(), pending: null }
          devGuests.set(runId, dev)
        }
        return dev
      },
      close: () => closeDevGuest(runId)
    }
  }

  function cancel(runId) {
    const run = update(runId, state => {
      if (!state.pending) return finish(state, 'cancelled', 'cancelled')
      if (state.phase !== 'cancelling') emit(state, 'cancellation.requested')
      state.phase = 'cancelling'
    })
    active.get(runId)?.abort()
    if (!active.has(runId) && devGuests.has(runId)) void closeDevGuest(runId)
    return summary(run)
  }

  function prepareNext(state) {
    const route = byHash.get(state.digest)
    if (!route) { finish(state, 'interrupted', 'route_changed'); return undefined }
    try { return prepare(state, route) } catch { finish(state, 'failed', 'engine_error'); return undefined }
  }

  function advanceToAsync(state) {
    for (let i = 0; i < 16 && !state.result && !state.pending; i++) {
      const intent = prepareNext(state)
      if (intent) return intent
    }
    return undefined
  }

  async function executeIntent(runId, run, intent) {
    const controller = new AbortController()
    active.set(runId, controller)
    const timer = setTimeout(() => controller.abort(), Math.max(0, run.deadline - Date.now()))
    const recordLease = sandboxId => update(runId, state => {
      if (state.pending?.id !== intent.id) throw new Error('Lost operation')
      state.pending.sandboxId = sandboxId
      state.cleanup = 'pending'
      emit(state, 'sandbox.created', { sandboxId })
      if (state.phase === 'cancelling') controller.abort()
    })
    const forward = (onDelta || subscribers.has(runId)) ? (text => {
      // A broken viewer must not turn a completed model call into an uncertain one.
      if (!controller.signal.aborted) {
        if (onDelta) try { onDelta({ runId, operationId: intent.id, text }) } catch {}
        notify(runId, [{ kind: 'text.delta', runId, data: { operationId: intent.id, text } }])
      }
    }) : undefined
    const route = byHash.get(run.digest)
    const dev = devHandle(runId)
    // Pre-warm the dev sandbox in parallel with the first model call so exec()
    // or verifyMode === 'reuse' starts immediately with zero cold-boot wait.
    if (intent.kind === 'model' && route?.prewarmSandbox && (route.exec || route.verifyMode === 'reuse') && run.usage.modelCalls === 1 && !devGuests.has(runId)) {
      const remaining = Math.max(1000, run.deadline - Date.now())
      dev.prewarm(() => route.create({ runId: run.id + '-dev', timeoutMs: remaining, signal: controller.signal }))
    }
    let response
    try {
      response = await dispatch(run, route, controller.signal, recordLease, forward, dev)
    } catch {
      // Unknown network outcome. Do not retry or expose provider error text.
    } finally {
      clearTimeout(timer)
      active.delete(runId)
    }
    return { response, route }
  }

  async function ensureDevClosed(runId, run) {
    if (!run || run.phase !== 'finished' || !devGuests.has(runId)) return run
    const status = await closeDevGuest(runId)
    let emitted = []
    const updated = atomic(() => {
      const current = read(runId)
      if (!current) return current
      const before = current.events.length
      // Never overwrite an unconfirmed verification VM cleanup with confirmed from the dev VM.
      const merged = current.cleanup === 'unconfirmed' ? 'unconfirmed' : status
      current.cleanup = merged
      if (current.result) current.result.cleanup = merged
      emit(current, 'sandbox.cleanup', { status })
      emitted = current.events.slice(before)
      stmtUpdate.run(JSON.stringify(current), runId)
      return current
    })
    if (emitted.length) notify(runId, emitted)
    return updated
  }

  async function step(runId) {
    let intent
    const run = update(runId, state => {
      // Only the transaction which creates an intent may send it. On a
      // restart a prior pending operation requires explicit reconciliation.
      if (state.pending) return
      intent = prepareNext(state)
    })
    if (!intent) return progress(await ensureDevClosed(runId, run))
    const { response, route } = await executeIntent(runId, run, intent)
    const settled = update(runId, state => {
      if (state.pending?.id === intent.id) settle(state, response, route)
    })
    return progress(await ensureDevClosed(runId, settled))
  }

  // Coalesce pure local tool steps with the next outbox intent inside one
  // SQLite transaction so drain commits once per external operation while
  // keeping step() strictly one-step-at-a-time.
  async function drain(runId) {
    let intent
    let run = update(runId, state => {
      if (state.pending) return
      intent = advanceToAsync(state)
    })
    for (let i = 0; i < 512; i++) {
      if (!intent) return progress(await ensureDevClosed(runId, run))
      const current = intent
      const { response, route } = await executeIntent(runId, run, current)
      intent = undefined
      run = update(runId, state => {
        if (state.pending?.id === current.id) settle(state, response, route)
        if (!state.result && !state.pending) intent = advanceToAsync(state)
      })
      if (!run || run.phase === 'finished') return progress(await ensureDevClosed(runId, run))
      if (!intent && run.pending) return progress(run)
    }
    throw new Error('Step limit exceeded')
  }

  function interrupt(runId, operationId) {
    if (active.has(runId)) throw new Error('Operation still running')
    const res = progress(update(runId, state => {
      if (!state.pending || state.pending.id !== operationId) throw new Error('Operation mismatch')
      if (!['model', 'reads'].includes(state.pending.kind)) state.cleanup = 'unknown'
      finish(state, 'interrupted', 'worker_lost')
    }))
    if (devGuests.has(runId)) void closeDevGuest(runId)
    return res
  }

  return {
    specs: catalog.map(route => structuredClone(route.spec)),
    fetch: transport({ plan, start, read, listRuns, getPlan, getByKey, cancel, handoff, interrupt }),
    step,
    handoff,
    drain,
    interrupt,
    subscribe,
    listActiveRuns,
    getFiles(runId) {
      const run = read(runId)
      return run ? { ...run.files } : undefined
    },
    getBaseFiles(runId) {
      const run = read(runId)
      return run ? { ...run.base } : undefined
    },
    close() {
      if (active.size) throw new Error('Wait for pending operations before closing')
      for (const runId of [...devGuests.keys()]) void closeDevGuest(runId)
      db.close()
    },
    async shutdown() {
      if (active.size) throw new Error('Wait for pending operations before closing')
      await Promise.allSettled([...devGuests.keys()].map(id => closeDevGuest(id)))
      db.close()
    }
  }
}
