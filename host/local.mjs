import { emit, error, id, reply, summary, transport } from './transport.mjs'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { resolveChoice, nextStep } from './native.mjs'
import { checkout, digest, execute, exportPatch, fixtureSpec, scriptedModel, verify } from './fixture.mjs'

const fields = {
  harness: '/harness/id', sandbox: '/sandbox/id', model: '/model/id',
  provider: '/provider/id', maxCalls: '/limits/modelCalls'
}

function rejectPlan({ code, path, message, row, alternatives = [] }, choice = {}) {
  // Translate the flat native protocol to pointers in the client's nested spec.
  const suggestions = alternatives.map(candidate => {
    const changes = {}
    for (const [field, pointer] of Object.entries(fields)) {
      if (choice[field] !== candidate[field]) changes[pointer] = candidate[field]
    }
    return {
      changes, requiresNewPlan: true, reason: candidate.reason,
      row: candidate.row, launchableOffline: candidate.launchableOffline
    }
  })
  return reply({
    ready: false, resourcesAllocated: false, row,
    issues: [{ code, message, path: fields[path.slice(1)] ?? (path || '/'), alternatives: suggestions }]
  })
}

function readyPlan({ id, digest, maxCalls, expires }) {
  const resolved = { ...fixtureSpec, limits: { modelCalls: maxCalls } }
  return reply({ id, digest, ready: true, resolved, row: 'LOCAL', expiresAt: new Date(expires).toISOString() })
}

function finish(run, outcome, reason) {
  let verification = { status: 'skipped' }
  if (outcome === 'succeeded') {
    verification = verify(run.files)
    emit(run, 'verification.finished', verification)
    if (verification.status !== 'passed') outcome = 'verification_failed'
  }
  run.phase = 'finished'
  run.result = {
    runId: run.id, outcome, reason, verification,
    patch: exportPatch(run.files), generation: run.generation,
    usage: { modelCalls: run.calls, inferenceMicrosUSD: 0 }
  }
  emit(run, 'run.finished', { outcome })
}

function advance(run) {
  const action = nextStep(run.maxCalls, run.facts)
  switch (action.kind) {
    case 'model': {
      const fact = scriptedModel(run.facts)
      run.calls++
      run.facts.push(fact)
      emit(run, 'model.completed', { call: run.calls, kind: fact.kind })
      break
    }
    case 'tool': {
      const { name, args, callId } = action
      const proposal = run.facts.at(-1)
      if (proposal?.kind !== 'call' || proposal.callId !== callId ||
          proposal.name !== name || proposal.args !== args) throw new Error('Unmatched tool intent')
      emit(run, 'tool.started', { name, callId })
      const output = execute(run.files, action)
      if (name === 'apply_patch') {
        run.generation++
        emit(run, 'journal.committed', { generation: run.generation, digest: output.digest, callId })
      }
      run.facts.push({ kind: 'result', callId, name, args: JSON.stringify(output) })
      emit(run, 'tool.finished', { name, callId })
      break
    }
    case 'finish': finish(run, 'succeeded', action.reason); break
    case 'stop':
      finish(run, action.code === 'budget_exhausted' ? 'budget_exhausted' : 'failed', action.code)
      break
    default: throw new Error('Unknown harness decision')
  }
}

// Single-user local conformance host. No server, customer credentials or network.
// One synchronous transaction covers each *simulated* operation and its result.
// A real external operation needs the fenced outbox described in runtime.md.
export function createLocalHost(database = ':memory:') {
  const db = new DatabaseSync(database)
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS plans (id TEXT PRIMARY KEY, digest TEXT, maxCalls INTEGER, expires INTEGER);
    CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, launchKey TEXT UNIQUE, planId TEXT, digest TEXT, state TEXT);
  `)
  const stmtRead = db.prepare('SELECT state FROM runs WHERE id = ?')
  const stmtInsertPlan = db.prepare('INSERT INTO plans VALUES (?, ?, ?, ?)')
  const stmtGetPlan = db.prepare('SELECT * FROM plans WHERE id = ?')
  const stmtGetByKey = db.prepare('SELECT * FROM runs WHERE launchKey = ?')
  const stmtInsertRun = db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?)')
  const stmtUpdateRun = db.prepare('UPDATE runs SET state = ? WHERE id = ?')
  const read = runId => {
    const row = stmtRead.get(runId)
    return row && JSON.parse(row.state)
  }
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (cause) {
      db.exec('ROLLBACK')
      throw cause
    }
  }

  function plan(spec) {
    const choice = {
      harness: spec?.harness?.id, sandbox: spec?.sandbox?.id, model: spec?.model?.id,
      provider: spec?.provider?.id, maxCalls: spec?.limits?.modelCalls
    }
    if (![choice.harness, choice.sandbox, choice.model, choice.provider].every(s => typeof s === 'string' && s.length <= 128) ||
        !Number.isSafeInteger(choice.maxCalls)) {
      return rejectPlan({ code: 'INVALID_SPEC', path: '/' })
    }
    const result = resolveChoice(choice)
    if (!result.ready) return rejectPlan(result, choice)
    const allowed = { ...fixtureSpec, limits: { modelCalls: choice.maxCalls } }
    if (result.row !== 'LOCAL' || !isDeepStrictEqual(spec, allowed)) {
      return rejectPlan({ code: 'FIXTURE_ONLY', path: '/' })
    }
    const planId = id('plan')
    const hash = digest(JSON.stringify(allowed))
    const expires = Date.now() + 300000
    stmtInsertPlan.run(planId, hash, choice.maxCalls, expires)
    return readyPlan({ id: planId, digest: hash, maxCalls: choice.maxCalls, expires })
  }

  function start(body, key) {
    if (!key?.trim() || key.length > 200 || typeof body?.planId !== 'string' ||
        typeof body.digest !== 'string' || Object.keys(body).length !== 2) {
      return error('INVALID_LAUNCH', 'Expected idempotency key, planId and digest')
    }
    return transaction(() => {
      const prior = stmtGetByKey.get(key)
      if (prior) {
        if (prior.planId !== body.planId || prior.digest !== body.digest) {
          return error('KEY_CONFLICT', 'Key already used for a different launch', 409)
        }
        return reply(summary(JSON.parse(prior.state)), 202)
      }
      const accepted = stmtGetPlan.get(body.planId)
      if (!accepted || accepted.digest !== body.digest || accepted.expires <= Date.now()) {
        return error('PLAN_STALE', 'Resolve a new plan', 409)
      }
      const run = {
        id: id('run'), attemptId: id('attempt'), sessionId: id('session'), phase: 'accepted',
        facts: [], events: [], files: checkout(), generation: 0, calls: 0, maxCalls: accepted.maxCalls
      }
      emit(run, 'run.accepted')
      stmtInsertRun.run(
        run.id, key, body.planId, body.digest, JSON.stringify(run))
      return reply(summary(run), 202)
    })
  }

  function step(runId, cancel = false) {
    return transaction(() => {
      const run = read(runId)
      if (!run || run.phase === 'finished') return run && summary(run)
      if (cancel) {
        // A proposed fixture action never runs until its own transaction.
        // Cancellation can therefore discard an unexecuted proposal safely.
        run.facts.push({ kind: 'cancel', callId: '', name: '', args: '' })
        const action = nextStep(run.maxCalls, run.facts)
        if (action.code !== 'cancelled') throw new Error('Harness did not stop')
        finish(run, 'cancelled', action.code)
      } else {
        if (run.phase === 'accepted') {
          run.phase = 'running'
          emit(run, 'attempt.started')
        }
        advance(run)
        // Finalize a completed response in this transaction. No cancellation
        // may be appended after a terminal model fact.
        if (run.facts.at(-1)?.kind === 'done') advance(run)
      }
      stmtUpdateRun.run(JSON.stringify(run), runId)
      return { ...summary(run), generation: run.generation }
    })
  }

  const localFetch = transport({
    plan, start, read, cancel: runId => step(runId, true),
    getPlan(planId) {
      const saved = stmtGetPlan.get(planId)
      if (!saved) return error('NOT_FOUND', 'Unknown plan', 404)
      if (saved.expires <= Date.now()) return rejectPlan({ code: 'PLAN_STALE', path: '/' })
      return readyPlan(saved)
    },
    getByKey(key) {
      const row = stmtGetByKey.get(key)
      return row && JSON.parse(row.state)
    }
  })

  return {
    fetch: localFetch,
    step: runId => step(runId),
    drain(runId) {
      for (let steps = 0; steps < 64; steps++) {
        const run = step(runId)
        if (!run || run.phase === 'finished') return run
      }
      throw new Error('Local step limit exceeded')
    },
    close: () => db.close()
  }
}
