import { isDeepStrictEqual } from 'node:util'
import { createTelemetry } from './otel.mjs'
import { createStore, openDatabase } from './store.mjs'
import { emit, error, id, reply, summary, transport } from './transport.mjs'
import { registerRoute, registerTemplate } from './workspace.mjs'
import { bootDevGuest, dispatch, finish, prepare, replayEdits, reportTools, settle } from './worker.mjs'

const reject = code => reply({ ready: false, resourcesAllocated: false, issues: [{ code, path: '/' }] })
// One model turn holds at most 32 calls, then one step asks for the next turn.
const MAX_LOCAL_STEPS = 64
const BUILTIN_TOOLS = new Set([
  'read', 'read_many', 'list', 'search', 'glob', 'apply_patch', 'write_file', 'delete_file', 'move_file', 'run_recipe', 'exec'
])

// The part of a turn's context that any provider can read. Reasoning and native
// content are signed or encoded by the vendor that wrote them.
const portable = ({ content, callIds, toolArguments }) => ({
  ...(content && { content }), ...(callIds && { callIds }), ...(toolArguments && { toolArguments })
})

// Cuts a history at the end of a model turn. A turn is one response of the model,
// with the results of every call in it.
function keepTurns(facts, { atFactIndex, atStep }) {
  const ends = []
  let turns = 0
  facts.forEach((fact, i) => {
    if (fact.kind === 'call' || fact.kind === 'model_error') turns++
    // The turn goes on while another call of the same response follows.
    if (fact.kind !== 'done' && fact.kind !== 'call' && fact.kind !== 'next_call' && facts[i + 1]?.kind !== 'next_call') {
      ends.push({ count: i + 1, turns })
    }
  })
  const kept = ends.findLast(end => atStep !== undefined ? end.turns <= atStep : end.count <= (atFactIndex ?? Infinity))
  return { facts: facts.slice(0, kept?.count ?? 0), turns: kept?.turns ?? 0 }
}
// Routes made from templates stay in memory while a plan or a run may still need them.
const MAX_TEMPLATE_ROUTES = 1000
const MAX_TEMPLATE_BYTES = 256 * 1024 * 1024
const PLAN_MS = 300_000

const progress = run => run && ({ ...summary(run), generation: run.generation, pending: run.pending })

// A trusted process registers complete routes and/or reusable policy templates.
// Requests can select a route or instantiate a registered template within its
// policy bounds, but cannot install adapters or widen allowed commands/limits.
// onDelta receives live provisional text. It is never journaled or replayed.
// synchronous 'NORMAL' survives a process crash. 'FULL' also survives power loss,
// at the cost of one disk flush a commit.
export function createCloudHost({ database = ':memory:', routes = [], templates = [], synchronous = 'NORMAL', onDelta, telemetry: exporter }) {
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
  if (!['NORMAL', 'FULL'].includes(synchronous)) throw new TypeError("Expected synchronous 'NORMAL' or 'FULL'")
  const telemetry = createTelemetry(exporter)
  // hash -> { bytes, until }, oldest first.
  const fromTemplate = new Map()
  const active = new Map()
  const devGuests = new Map()
  const subscribers = new Map()
  const db = openDatabase(database)
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = ${synchronous};
    CREATE TABLE IF NOT EXISTS cloud_plans (id TEXT PRIMARY KEY, digest TEXT, expires INTEGER);
  `)
  const stmtBegin = db.prepare('BEGIN IMMEDIATE')
  const stmtCommit = db.prepare('COMMIT')
  const stmtRollback = db.prepare('ROLLBACK')
  let store
  store = createStore(db, atomic)
  const { read, save, getByKey } = store
  const stmtSavedPlan = db.prepare('SELECT * FROM cloud_plans WHERE id = ?')
  const stmtInsertPlan = db.prepare('INSERT INTO cloud_plans VALUES (?, ?, ?)')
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
      store?.forget()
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
      save(current)
      return current
    })
    if (emitted.length) notify(runId, emitted)
    // A guest that is still open adds its cleanup to the journal first.
    if (emitted.length && run.result && !devGuests.has(runId)) report(runId)
    return run
  }

  // Send the trace of a finished run once. Content leaves the host only on request.
  function report(runId) {
    if (!telemetry) return
    const run = store.meta(runId)
    const events = []
    for (let page; !page || page.hasMore;) {
      page = store.page(runId, events.length, 200)
      events.push(...page.events)
    }
    telemetry.record({ run, events, facts: telemetry.captureContent ? read(runId).facts : [] })
  }
  // False when the host already holds as many routes as it may.
  function remember(route) {
    const now = Date.now()
    const known = fromTemplate.get(route.hash)
    fromTemplate.delete(route.hash)
    const bytes = known?.bytes ?? Object.entries(route.source).reduce((sum, [file, text]) => sum + 2 * (file.length + text.length), 0)
    const held = () => [...fromTemplate.values()].reduce((sum, entry) => sum + entry.bytes, bytes)
    if (fromTemplate.size >= MAX_TEMPLATE_ROUTES || held() > MAX_TEMPLATE_BYTES) {
      const inUse = new Set(store.openDigests())
      for (const [hash, { until }] of fromTemplate) {
        if (until > now || inUse.has(hash)) continue
        fromTemplate.delete(hash)
        byHash.delete(hash)
      }
      if (fromTemplate.size >= MAX_TEMPLATE_ROUTES || held() > MAX_TEMPLATE_BYTES) {
        if (known) fromTemplate.set(route.hash, known)
        return !!known
      }
    }
    fromTemplate.set(route.hash, { bytes, until: now + PLAN_MS })
    byHash.set(route.hash, route)
    return true
  }
  function resolveSpecRoute(spec) {
    const exact = catalog.find(entry => isDeepStrictEqual(entry.spec, spec))
    if (exact) return exact
    if (typeof spec?.template === 'string') {
      for (const tmpl of templateList) {
        if (tmpl.id !== spec.template) continue
        let materialized
        try { materialized = tmpl.materialize(spec) } catch { return null }
        if (materialized) return remember(materialized) ? materialized : null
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
    stmtInsertPlan.run(planId, route.hash, Date.now() + PLAN_MS)
    return getPlan(planId)
  }
  function insert(route, planId, key, extra = {}, modelCalls = 0) {
    const run = {
      id: id('run'), attemptId: id('attempt'), sessionId: id('session'), phase: 'accepted',
      planId, digest: route.hash, row: route.row, facts: [], events: [],
      base: route.source, files: route.source, generation: 0, cleanup: 'not_started',
      deadline: Date.now() + route.spec.limits.wallSeconds * 1000,
      usage: { modelCalls, inputTokens: 0, outputTokens: 0, inferenceMicrosUSD: route.pricing ? 0 : null },
      scope: { source: route.spec.source, policy: route.spec.policy, task: route.spec.task },
      engine: { provider: route.spec.provider.id, model: route.spec.model.id, sandbox: route.spec.sandbox.id },
      ...extra
    }
    emit(run, 'run.accepted', { row: route.row, ...(run.continuedFrom && { continuedFrom: run.continuedFrom }),
      ...(run.forkedFrom && { forkedFrom: run.forkedFrom }) })
    save(run, key)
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
    const runs = store.list(phaseFilter, rawLimit).map(run => ({
      ...summary(run),
      generation: run.generation,
      ...(run.result?.outcome && { outcome: run.result.outcome }),
      ...(run.continuedFrom && { continuedFrom: run.continuedFrom })
    }))
    return { runs }
  }

  const listActiveRuns = () => store.active().map(summary)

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
      if (from.workspace || route.workspace) throw new Error('A run whose files live in a sandbox cannot be handed off')
      const { source, policy, task } = route.spec
      const same = isDeepStrictEqual(from.base, route.source) && from.scope &&
        isDeepStrictEqual(from.scope, { source, policy, task })
      if (!same) throw new Error('Route differs in source, task or allowed files')
      return progress(insert(route, null, key, {
        continuedFrom: runId, files: from.files, generation: from.generation
      }))
    })
  }

  // Start a new run from any point of an earlier one, on the same route or another
  // one with the same source. The kept part of the journal is copied, so the model
  // continues the conversation, and the files are rebuilt from the edits in it.
  function fork(runId, { atFactIndex, atStep, spec, idempotencyKey: key, hint } = {}) {
    if (typeof key !== 'string' || !/^[!-~]{1,200}$/.test(key)) throw new TypeError('Expected idempotencyKey')
    for (const [name, value] of Object.entries({ atFactIndex, atStep })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new TypeError(`${name} must be a non-negative integer`)
    }
    if (atFactIndex !== undefined && atStep !== undefined) throw new TypeError('Pass atFactIndex or atStep, not both')
    if (hint !== undefined && (typeof hint !== 'string' || !hint.trim() || !hint.isWellFormed() || Buffer.byteLength(hint) > 16384)) {
      throw new TypeError('hint must be a non-empty string of at most 16 KiB')
    }
    const request = JSON.stringify([runId, atFactIndex ?? null, atStep ?? null, hint ?? null])
    return atomic(() => {
      const from = read(runId)
      if (!from) throw new Error('Unknown run')
      const route = spec === undefined ? byHash.get(from.digest) : resolveSpecRoute(spec)
      if (!route) throw new Error('Route not registered')
      const prior = getByKey(key)
      if (prior) {
        if (prior.forkRequest !== request || prior.digest !== route.hash) throw new Error('Launch key already bound')
        return progress(prior)
      }
      if (from.workspace || route.workspace || route.external) throw new Error('Only a run whose files are in the journal can be forked')
      if (!isDeepStrictEqual(from.base, route.source)) throw new Error('Route differs in source files')

      const { facts, turns } = keepTurns(from.facts, { atFactIndex, atStep })
      const known = new Set(route.externalToolNames)
      for (const { kind, name } of facts) {
        if (kind !== 'result' && name && !BUILTIN_TOOLS.has(name) && !known.has(name)) {
          throw new Error(`The new route lacks the tool '${name}' that the kept history uses`)
        }
      }
      if (turns >= route.spec.limits.modelCalls) throw new Error('The kept history already uses every model call of the route')
      const start = store.start(runId)
      const { files, edits } = replayEdits(start, facts)
      const seeded = !isDeepStrictEqual(start, from.base)
      const { engine } = from
      const sameModel = engine?.provider === route.spec.provider.id && engine?.model === route.spec.model.id
      const turnContext = Object.fromEntries(facts.filter(({ callId }) => from.turnContext?.[callId])
        .map(({ callId }) => [callId, sameModel ? from.turnContext[callId] : portable(from.turnContext[callId])]))
      if (hint) facts.push({ kind: 'steer', callId: '', name: '', args: hint })
      return progress(insert(route, null, key, {
        facts, turnContext, start: seeded ? start : route.source, files: edits || seeded ? files : route.source, generation: edits + (seeded ? 1 : 0),
        forkRequest: request, forkedFrom: { runId, facts: facts.length - (hint ? 1 : 0), modelCalls: turns }
      }, turns))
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
    // Edits that only the sandbox had are gone when it is, for instance after a restart.
    if (state.workspace?.open && !devGuests.has(state.id)) { finish(state, 'interrupted', 'workspace_lost'); return undefined }
    try { return prepare(state, route) } catch { finish(state, 'failed', 'engine_error'); return undefined }
  }

  function advanceToAsync(state) {
    for (let i = 0; i < MAX_LOCAL_STEPS && !state.result && !state.pending; i++) {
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
    const usesDev = route?.exec || route?.verifyMode === 'reuse' || route?.workspace
    if (intent.kind === 'model' && route?.prewarmSandbox && usesDev && run.usage.modelCalls === 1 && !devGuests.has(runId)) {
      dev.prewarm(() => bootDevGuest(run, route, controller.signal))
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
      save(current)
      return current
    })
    if (emitted.length) notify(runId, emitted)
    report(runId)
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
    await reportTools(run, byHash.get(run?.digest))
    if (!intent) return progress(await ensureDevClosed(runId, run))
    const { response, route } = await executeIntent(runId, run, intent)
    const settled = update(runId, state => {
      if (state.pending?.id === intent.id) settle(state, response, route)
    })
    await reportTools(settled, route)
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
    await reportTools(run, byHash.get(run?.digest))
    // Enough for a long run whose every turn queues several sandbox or external calls.
    const ceiling = Math.max(512, (byHash.get(run?.digest)?.spec.limits.modelCalls ?? 0) * 32)
    for (let i = 0; i < ceiling; i++) {
      if (!intent) return progress(await ensureDevClosed(runId, run))
      const current = intent
      const { response, route } = await executeIntent(runId, run, current)
      intent = undefined
      run = update(runId, state => {
        if (state.pending?.id === current.id) settle(state, response, route)
        if (!state.result && !state.pending) intent = advanceToAsync(state)
      })
      await reportTools(run, route)
      if (!run || run.phase === 'finished') return progress(await ensureDevClosed(runId, run))
      if (!intent && run.pending) return progress(run)
    }
    throw new Error('Step limit exceeded')
  }

  function interrupt(runId, operationId) {
    if (active.has(runId)) throw new Error('Operation still running')
    const res = progress(update(runId, state => {
      if (!state.pending || state.pending.id !== operationId) throw new Error('Operation mismatch')
      if (!['model', 'reads', 'hook'].includes(state.pending.kind)) state.cleanup = 'unknown'
      finish(state, 'interrupted', 'worker_lost')
    }))
    if (devGuests.has(runId)) void closeDevGuest(runId)
    return res
  }

  return {
    specs: catalog.map(route => structuredClone(route.spec)),
    fetch: transport({ plan, start, read: store.meta, page: store.page, listRuns, getPlan, getByKey, cancel, handoff, interrupt }),
    step,
    listRuns,
    handoff,
    fork,
    drain,
    interrupt,
    subscribe,
    listActiveRuns,
    getFiles(runId) {
      const files = store.head(runId)
      return files && { ...files }
    },
    getBaseFiles(runId) {
      // A sandbox workspace journals only the files that changed.
      const files = store.meta(runId)?.workspace?.before ?? store.base(runId)
      return files && { ...files }
    },
    close() {
      if (active.size) throw new Error('Wait for pending operations before closing')
      for (const runId of [...devGuests.keys()]) void closeDevGuest(runId)
      db.close()
    },
    async shutdown() {
      if (active.size) throw new Error('Wait for pending operations before closing')
      await Promise.allSettled([...devGuests.keys()].map(id => closeDevGuest(id)))
      await telemetry?.flush()
      db.close()
    }
  }
}
