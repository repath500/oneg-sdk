import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { broker, closeNativeBridge, nextStep, resolveChoice } from '../host/native.mjs'
import { checkout, digest, execute, scriptedModel, verify } from '../host/fixture.mjs'

test('native harness replays a fixed tool sequence and rejects unmatched results', () => {
  const files = checkout()
  const facts = []
  const tools = []
  for (let i = 0; i < 10; i++) {
    const action = nextStep(8, facts)
    assert.deepEqual(nextStep(8, facts), action)
    if (action.kind === 'finish') break
    if (action.kind === 'model') {
      facts.push(scriptedModel(facts))
      continue
    }
    assert.equal(action.kind, 'tool')
    tools.push(action.name)
    const result = { kind: 'result', callId: action.callId, name: action.name, args: JSON.stringify(execute(files, action)) }
    const invalid = nextStep(8, [...facts, { ...result, callId: 'stale' }])
    assert.equal(invalid.code, 'malformed_history')
    assert.equal(invalid.unresolvedCallId, action.callId)
    facts.push(result)
  }
  assert.equal(nextStep(8, facts).kind, 'finish')
  assert.deepEqual(tools, ['read', 'apply_patch', 'run_recipe'])
  assert.equal(verify(files).status, 'passed')
})

const fact = (kind, callId = '', name = '', args = '') => ({ kind, callId, name, args })
const ask = (files, name, args) => broker(files, { name, args: JSON.stringify(args) })
const file = (path, text, writable = true) => ({ path, text, digest: digest(text), writable })
const refused = JSON.stringify({ error: 'no_match', message: 'm' })

// PIDs of this process's live Blood children. A killed child may stay a zombie.
function children(name) {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,stat=,command='], { encoding: 'utf8' })
  return rows.split('\n').flatMap(row => {
    const [, pid, ppid, stat, command] = row.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/) ?? []
    return Number(ppid) === process.pid && !stat.startsWith('Z') && command.endsWith('/bin/' + name) ? [Number(pid)] : []
  })
}

async function exited(pid) {
  for (let i = 0; i < 100; i++) {
    let stat = ''
    try { stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim() } catch {}
    if (!stat || stat.startsWith('Z')) return true
    await sleep(20)
  }
  return false
}

test('a model error uses one response, then three in a row stop the run', () => {
  const bad = fact('model_error', '', '', 'arguments were not JSON')
  assert.deepEqual([nextStep(8, [bad]).kind, nextStep(8, [bad]).modelCalls], ['model', 1])
  assert.equal(nextStep(8, [bad, bad]).kind, 'model')
  assert.equal(nextStep(8, [bad, bad, bad]).code, 'repeated_call')
  assert.equal(nextStep(1, [bad]).code, 'budget_exhausted')
  const recovered = [bad, bad, fact('call', 'c1', 'list', '{}'), fact('result', 'c1', 'list', 'x'), bad, bad]
  assert.equal(nextStep(8, recovered).kind, 'model')
})

test('several calls from one response use one model call', () => {
  const facts = [fact('call', 'c1', 'glob', '{}'), fact('result', 'c1', 'glob', 'x')]
  for (const id of ['c2', 'c3']) {
    facts.push(fact('next_call', id, 'read', JSON.stringify({ path: id })))
    const action = nextStep(8, facts)
    assert.deepEqual([action.kind, action.callId, action.modelCalls], ['tool', id, 1])
    facts.push(fact('result', id, 'read', 'x'))
  }
  assert.equal(nextStep(8, facts).kind, 'model')
  assert.equal(nextStep(8, [fact('next_call', 'c1', 'read', '{}')]).code, 'malformed_history')
})

test('refused edits stop, while an accepted write allows tests to repeat', () => {
  const facts = []
  for (let i = 0; i < 5; i++) {
    assert.equal(nextStep(50, facts).kind, 'model')
    const name = i % 2 ? 'write_file' : 'apply_patch'
    facts.push(fact('call', 'c' + i, name, JSON.stringify({ i })), fact('result', 'c' + i, name, refused))
  }
  assert.equal(nextStep(50, facts).code, 'repeated_call')

  const run = id => [fact('call', id, 'run_recipe', '{}'), fact('result', id, 'run_recipe', 'fail')]
  const edit = result => [...run('r1'), ...run('r2'), fact('call', 'e', 'write_file', '{}'),
    fact('result', 'e', 'write_file', result), fact('call', 'r3', 'run_recipe', '{}')]
  assert.equal(nextStep(50, edit(refused)).code, 'repeated_call')
  assert.equal(nextStep(50, edit('{"path":"a"}')).kind, 'tool')
})

test('broker creates, replaces, deletes, globs and reads ranges', () => {
  const files = [file('src/a.ts', 'one\ntwo\nthree\n'), file('README.md', 'hi', false)]
  assert.deepEqual(ask(files, 'write_file', { path: 'src/new.ts', text: 'x' }), { kind: 'edit', path: 'src/new.ts', text: 'x' })
  assert.deepEqual(ask(files, 'write_file', { path: 'src/a.ts', text: 'y', expected: digest('one\ntwo\nthree\n') }),
    { kind: 'edit', path: 'src/a.ts', text: 'y' })
  assert.equal(ask(files, 'write_file', { path: 'README.md', text: 'y' }).code, 'not_writable')
  assert.deepEqual(ask(files, 'delete_file', { path: 'src/a.ts' }), { kind: 'delete', path: 'src/a.ts' })
  const found = JSON.parse(ask(files, 'glob', { pattern: '**/*.ts' }).output)
  assert.deepEqual(found.files.map(entry => entry.path), ['src/a.ts'])
  assert.deepEqual(JSON.parse(ask(files, 'read', { path: 'src/a.ts', startLine: 2, endLine: 3 }).output),
    { text: 'two\nthree\n', digest: files[0].digest, startLine: 2, endLine: 3, totalLines: 3 })
  assert.deepEqual(JSON.parse(ask(files, 'read', { path: 'src/a.ts' }).output), { text: files[0].text, digest: files[0].digest })
})

test('refused patches carry what the model needs to retry', () => {
  const files = [file('a.ts', 'let hour = 360\nlet day = 24\n')]
  const missed = ask(files, 'apply_patch', { path: 'a.ts', before: 'let day = 25', after: 'x' })
  assert.equal(missed.code, 'no_match')
  assert.match(missed.message, new RegExp(files[0].digest + '; closest lines:\n2: let day = 24$'))
  const stale = ask(files, 'apply_patch', { path: 'a.ts', expected: digest('old'), before: '24', after: '25' })
  assert.equal(stale.code, 'digest_mismatch')
  assert.ok(stale.message.includes(files[0].digest))
  assert.equal(ask(files, 'apply_patch', { path: 'a.ts', before: '24', after: '25' }).kind, 'edit')
})

test('resolver lists the added cloud candidates up to 200 calls', () => {
  const choice = { harness: 'blood', sandbox: 'docker', model: 'M1', provider: 'anthropic', maxCalls: 200 }
  assert.equal(resolveChoice(choice).nativeCandidate, true)
  assert.equal(resolveChoice({ ...choice, maxCalls: 201 }).nativeCandidate, false)
  assert.equal(resolveChoice({ ...choice, harness: 'claude-code' }).externalCandidate, true)
  for (const harness of ['critique-code', 'hermes', 'openclaw', 'pi']) {
    assert.equal(resolveChoice({ ...choice, sandbox: 'boat', provider: 'openrouter', harness }).externalCandidate, true, harness)
  }
})

test('native bridge carries multi-megabyte histories and refuses larger input', () => {
  const text = 'x'.repeat(1024 * 1024)
  const history = count => Array.from({ length: count }, (_, i) => [
    fact('call', 'c' + i, 'read', JSON.stringify({ i })), fact('result', 'c' + i, 'read', text)
  ]).flat()
  assert.equal(nextStep(24, history(7)).modelCalls, 7)
  assert.throws(() => nextStep(24, history(8)), /exceeds 8 MiB/)
  // The complete new file comes back, so this also covers a large response.
  const big = 'é'.repeat(500_000)
  assert.equal(ask([file('a', big + '!')], 'apply_patch', { path: 'a', before: '!', after: '?' }).text, big + '?')
})

test('a Blood process that died while idle is replaced without an error', async () => {
  assert.equal(nextStep(8, []).kind, 'model')
  const [pid] = children('next-step')
  process.kill(pid, 'SIGKILL')
  assert.equal(await exited(pid), true)
  assert.equal(nextStep(8, []).kind, 'model')
  const now = children('next-step')
  assert.equal(now.length, 1)
  assert.notEqual(now[0], pid)
})

test('a hung Blood process is killed on timeout and the next call works', async () => {
  assert.equal(ask([], 'list', {}).kind, 'result')
  assert.equal(nextStep(8, []).kind, 'model')
  const pids = [...children('broker'), ...children('next-step')]
  assert.equal(pids.length, 2)
  process.kill(children('broker')[0], 'SIGSTOP')
  assert.throws(() => ask([], 'list', {}), /timed out/)
  for (const pid of pids) assert.equal(await exited(pid), true)
  assert.equal(ask([], 'list', {}).kind, 'result')
})

test('closing the bridge stops every Blood process and a later call reopens it', async () => {
  assert.equal(nextStep(8, []).kind, 'model')
  const pids = ['resolve', 'next-step', 'broker'].flatMap(children)
  assert.ok(pids.length)
  await closeNativeBridge()
  await closeNativeBridge()
  for (const pid of pids) assert.equal(await exited(pid), true)
  assert.equal(nextStep(8, []).kind, 'model')
})
