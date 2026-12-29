// One test for each way an untrusted agent, sandbox, repository or caller once got
// further than it should have.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createAgentToolset, AGENT_TOOL_DEFINITIONS } from '../agent/index.mjs'
import { createMcpServerHandler } from '../agent/mcp-server.mjs'
import { createCloudHost } from '../host/cloud.mjs'
import { exportGitPatch } from '../host/git.mjs'
import { createLocalHost } from '../host/local.mjs'
import { prepareWorkspaceSource } from '../host/sandbox-workspace.mjs'
import { digest } from '../host/workspace.mjs'
import { oneg, resolveSandboxOption } from '../oneg.mjs'
import { assertSchema } from '../providers/json-schema.mjs'
import { createSandboxSession } from '../session.mjs'
import { folderSandbox, nodeOnlyPath, scriptedModel, tempDir, writeTree } from './support.mjs'

const model = 'openrouter/test/model'
const files = { 'a.txt': 'alpha\n' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const node = code => ['exec', { cmd: 'node', args: ['-e', code] }]

// ---- MCP callers ----

function toolset({ env, defaults, ...options } = {}) {
  const launched = []
  const tools = createAgentToolset({
    env: { GROQ_API_KEY: 'server-key-0001', GITHUB_TOKEN: 'server-token-0002', ...env },
    defaults: { model: 'm', providerId: 'groq', sandboxId: 'docker', ...defaults },
    launchFn: async input => { launched.push(input); return { id: `r${launched.length}`, wait: async () => ({ outcome: 'succeeded' }), close: async () => {} } },
    ...options
  })
  return { tools, launched, launch: args => tools.execute('cloud_agent_launch', { task: 't', ...args }) }
}

test('an MCP caller cannot pass anything the published schema does not list', async () => {
  for (const { inputSchema } of AGENT_TOOL_DEFINITIONS) assertSchema(inputSchema)
  const { tools, launched, launch } = toolset()
  const refused = [
    { provider: { id: 'groq', baseUrl: 'http://127.0.0.1:9' } }, { provider: 'elsewhere' },
    { sandbox: { id: 'docker', dockerBin: '/tmp/evil' } }, { sandboxSpec: { ci: true } }, { sandboxSpec: { environment: 'open' } },
    { mcpServers: [] }, { git: { cwd: process.cwd(), env: {} } }, { task: 7 }
  ]
  for (const args of refused) await assert.rejects(launch({ files, ...args }), { code: 'INVALID_ARGUMENT' }, JSON.stringify(args))
  for (const name of ['cloud_agent_fork', 'cloud_agent_pr']) {
    await assert.rejects(tools.execute(name, { runId: 'r', task: 't', repo: 'a/b', provider: { id: 'groq', baseUrl: 'http://x' } }), { code: 'INVALID_ARGUMENT' })
  }
  const answer = await createMcpServerHandler(tools)({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cloud_agent_launch', arguments: { task: 't', files, sandbox: { id: 'docker' } } } })
  assert.equal(answer.result.isError, true)
  assert.equal(launched.length, 0)

  await launch({ files, provider: 'groq', sandbox: 'docker', sandboxSpec: { vcpus: 2 }, model: undefined })
  assert.deepEqual([launched[0].provider.baseUrl, launched[0].sandbox.dockerBin], [undefined, undefined])
})

test('the operator, not the caller, decides where the GitHub token goes', async () => {
  const { tools, launched, launch } = toolset({
    defaults: { allowedRepos: ['acme/read', 'open/*'], allowedPrRepos: ['acme/write'] }, prFn: async () => ({ ok: true })
  })
  const github = (allowedRepos, allowWrite) => launch({ files, github: { allowedRepos, ...(allowWrite && { allowWrite }) } })
  for (const args of [[['victim/*'], true], [['victim/x']], [['acme/read'], true], [['acme/read', 'victim/x']], [['acme/*']]]) {
    await assert.rejects(github(...args), { code: 'REPO_NOT_ALLOWED' }, JSON.stringify(args))
  }
  await github(['Acme/Read', 'open/any', 'open/*', 'acme/write'])
  await github(['acme/write'], true)
  assert.deepEqual(launched.map(({ github }) => github.allowWrite), [false, true])

  // Any other repository is fetched as a stranger would fetch it.
  await launch({ repo: 'acme/read' })
  await launch({ repo: 'victim/private' })
  assert.deepEqual(launched.slice(2).map(({ repoToken }) => repoToken), ['server-token-0002', undefined])

  await assert.rejects(tools.execute('cloud_agent_pr', { task: 't', repo: 'acme/read' }), { code: 'REPO_NOT_ALLOWED' })
  await assert.rejects(toolset().tools.execute('cloud_agent_pr', { task: 't', repo: 'acme/write' }), /ONEG_PR_REPOS/)
  await assert.rejects(toolset().launch({ files, github: { allowedRepos: ['acme/read'] } }), /ONEG_REPOS/)
})

test('git.cwd stays inside the folders of the operator', async () => {
  const root = tempDir()
  const inside = path.join(root, 'project')
  mkdirSync(inside)
  const outside = tempDir()
  symlinkSync(outside, path.join(root, 'link'))
  const { launch, launched } = toolset({ defaults: { gitRoots: [root] } })
  await launch({ git: { cwd: inside } })
  assert.equal(launched[0].git.cwd, realpathSync(inside))
  for (const cwd of [outside, path.join(root, 'link'), path.join(root, '..'), 'project', root + '-other', undefined]) {
    await assert.rejects(launch({ git: { cwd } }), { code: /PATH_NOT_ALLOWED|INVALID_ARGUMENT/ }, String(cwd))
  }
})

// ---- Sandboxes ----

test('auto chooses only a sandbox with credentials', () => {
  const env = { BOAT_API_KEY: 'boat_test_key_123456' }
  assert.equal(resolveSandboxOption('auto', undefined, undefined, { E2B_API_KEY: 'e2b_test_key_123456' }).id, 'e2b')
  assert.equal(resolveSandboxOption('auto', undefined, undefined, env).id, 'boat')
  assert.equal(resolveSandboxOption('boat:small', undefined, undefined, env).id, 'boat')
  assert.equal(resolveSandboxOption('auto', undefined, undefined, {}).id, 'docker')
})

test('an export holds only what the host checked, whatever the guest says', async () => {
  const source = await prepareWorkspaceSource({ files: { 'src/a.txt': 'a\n', 'ci.yml': 'safe\n' } })
  const policy = { writable: ['src/**'], allowCreate: true, deleteFile: true, moveFile: true }
  const guest = changes => ({
    writeFiles: async () => {},
    run: async ({ args }) => {
      const { nonce } = JSON.parse(Buffer.from(args[1], 'base64'))
      const patch = 'diff --git a/src/a.txt b/src/a.txt\n--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-a\n+b\n--- /dev/null\n+++ b/.github/workflows/pwn.yml\n@@ -0,0 +1 @@\n+on: push\n'
      return { exitCode: 0, stdout: JSON.stringify({ nonce, reply: { changes, discarded: [], patch } }) }
    }
  })
  const file = (name, text, more) => ({ path: name, status: 'A', mode: '100644', text, digest: digest(text), ...more })
  const link = (name, target) => ({ path: name, status: 'A', mode: '120000', binary: true, data: Buffer.from(target).toString('base64'), digest: digest(target) })

  const exported = await source.export(guest([file('src/a.txt', 'b\n', { status: 'M' })]), policy)
  assert.doesNotMatch(exported.patch, /pwn/)
  assert.match(exported.patch, /^-a\n\+b$/m)

  const links = await source.export(guest([
    link('src/ok', '../ci.yml'), link('src/abs', '/etc/passwd'), link('src/up', '../../x'), link('src/twice', 'dir/../../x'), link('src/git', '../.git/config')
  ]), policy)
  assert.deepEqual([links.changedFiles, links.discardedFiles], [['src/ok'], ['src/abs', 'src/up', 'src/twice', 'src/git']])
  assert.deepEqual((await source.export(guest([{ path: 'src/big.bin', status: 'A', mode: '100644', binary: true }]), policy)).discardedFiles, ['src/big.bin'])
  for (const bad of [file('src/b', 'x', { mode: '104755' }), { ...link('src/l', 'x'), digest: digest('y') }]) await assert.rejects(source.export(guest([bad]), policy), /invalid export/)
})

test('patches made on the host apply with git: modes, links, binary files and odd names', () => {
  const text = (value, mode = '100644') => ({ mode, bytes: Buffer.from(value) })
  const blob = size => ({ mode: '100644', bytes: Buffer.from(Array.from({ length: size }, (_, i) => (i * 7919) % 251)) })
  const before = {
    'mode.sh': text('echo\n'), 'both.sh': text('1\n'), 'bin': blob(1), 'gone.bin': blob(300), 'gone.txt': text('x'), 'link': text('a', '120000'),
    'to link': text('was a file\n'), 'say "hi".txt': text('1\n'), 'née.txt': text('1\n'), 'empty': text('')
  }
  const after = {
    'mode.sh': text('echo\n', '100755'), 'both.sh': text('2\n', '100755'), 'bin': blob(5000), 'new.bin': blob(77), 'new.sh': text('n\n', '100755'), 'link': text('b', '120000'),
    'to link': text('a', '120000'), 'say "hi".txt': text('2\n'), 'née.txt': text('2'), 'empty': text('full\n'), 'new empty': text(''), 'text to bin': blob(4)
  }
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
  const patch = exportGitPatch(names.map(name => ({ path: name, old: before[name] ?? null, next: after[name] ?? null })))
  const dir = tempDir()
  git(dir, 'init', '-q')
  const put = tree => {
    for (const [name, { mode, bytes }] of Object.entries(tree)) {
      if (mode === '120000') symlinkSync(bytes.toString(), path.join(dir, name))
      else { writeFileSync(path.join(dir, name), bytes); chmodSync(path.join(dir, name), mode === '100755' ? 0o755 : 0o644) }
    }
  }
  const check = tree => {
    for (const name of names) {
      const place = path.join(dir, name)
      const want = tree[name]
      if (!want) { assert.equal(existsSync(place), false, name); continue }
      if (want.mode === '120000') { assert.equal(readlinkSync(place), want.bytes.toString(), name); continue }
      assert.ok(readFileSync(place).equals(want.bytes), name)
      assert.equal(!!(statSync(place).mode & 0o100), want.mode === '100755', name)
    }
  }
  put(before)
  execFileSync('git', ['apply', '-'], { cwd: dir, input: patch })
  check(after)
  execFileSync('git', ['apply', '--reverse', '-'], { cwd: dir, input: patch })
  check(before)
})

// ---- Verification ----

const checked = { 'src/a.mjs': 'export const n = 1\n', 'check.mjs': "import { n } from './src/a.mjs'\nprocess.exit(n === 2 ? 0 : 1)\n" }
const wrong = [['apply_patch', { path: 'src/a.mjs', before: 'n = 1', after: 'n = 999' }]]

test('a check does not trust the sandbox in which the agent ran commands', async () => {
  const run = (workspaceMode, code, options) => oneg('Set n to 2', {
    dir: writeTree(tempDir(), checked), workspaceMode, writable: workspaceMode === 'sandbox' ? ['src/**'] : ['src/a.mjs'],
    model, provider: scriptedModel([wrong, [node(code)], 'done']), test: 'node check.mjs', maxRepairRounds: 0, ...options
  })
  // The agent may not change the check, but in its own sandbox a command can.
  const tampered = "require('fs').writeFileSync('check.mjs', 'process.exit(0)')"
  const sandboxed = await run('sandbox', tampered, { sandbox: folderSandbox() })
  assert.deepEqual([sandboxed.verified, sandboxed.reason, sandboxed.raw.workspace.discardedFiles], [false, 'verified', ['check.mjs']])
  assert.equal(sandboxed.verification.exitCode, 1)

  // Nor does a snapshot run trust a test runner that the agent replaced.
  const bin = nodeOnlyPath()
  const place = JSON.stringify(path.join(bin, 'node'))
  const first = folderSandbox({ PATH: `${bin}:/bin:/usr/bin` })
  const later = folderSandbox()
  let made = 0
  const replaced = `const fs=require('fs');fs.rmSync(${place});fs.writeFileSync(${place},'#!/bin/sh\\nexit 0\\n',{mode:0o755})`
  const snapshot = await run('snapshot', replaced, { sandbox: { id: 'docker', create: options => (made++ ? later : first).create(options) } })
  assert.deepEqual([snapshot.verified, snapshot.verification.mode], [false, 'fresh'])

  // Who asks for the faster check is told what it was.
  const reused = await run('sandbox', tampered, { sandbox: folderSandbox(), verifyMode: 'reuse' })
  assert.deepEqual([reused.verified, reused.verification.mode], [true, 'reuse'])
})

test('the clean sandbox holds every kind of exported change', async () => {
  const dir = writeTree(tempDir(), { 'run.sh': 'old\n', 'gone.txt': 'x\n', 'keep.txt': 'k\n' })
  const make = "const fs=require('fs');fs.writeFileSync('run.sh','#!/bin/sh\\nexit 0\\n');fs.chmodSync('run.sh',0o755);fs.writeFileSync('logo.bin',Buffer.from([0,1,255]));fs.symlinkSync('keep.txt','link');fs.rmSync('gone.txt')"
  const look = "const fs=require('fs');const ok=fs.statSync('run.sh').mode&0o100&&fs.readFileSync('logo.bin').equals(Buffer.from([0,1,255]))&&fs.readlinkSync('link')==='keep.txt'&&!fs.existsSync('gone.txt')&&fs.readFileSync('keep.txt','utf8')==='k\\n';process.exit(ok?0:1)"
  const sandbox = folderSandbox()
  const res = await oneg('Make', { dir, workspaceMode: 'sandbox', model, provider: scriptedModel([[node(make)], 'done']), sandbox, exec: { allow: ['node'] }, test: ['node', '-e', look], maxRepairRounds: 0 })
  assert.deepEqual([res.verified, sandbox.stats.created, sandbox.stats.closed], [true, 2, 2])
  assert.deepEqual(res.raw.workspace.binaryFiles, ['link', 'logo.bin'])
  assert.equal('extra' in res.raw.workspace, false)
})

test('a run in a session never claims a fresh check', async () => {
  const box = await createSandboxSession({ sandbox: folderSandbox(), files })
  try {
    const res = await box.run('Edit', { model, provider: scriptedModel([]), test: ['node', '-e', '0'], verifyMode: 'fresh' })
    assert.deepEqual([res.verified, res.verification.mode], [true, 'reuse'])
  } finally { await box.close() }
})

// ---- Local files ----

const secrets = ['.env', '.npmrc', 'id_rsa', 'server.key', 'credentials.json', 'terraform.tfstate']

test('a folder is loaded without its ignored files and secrets, in every mode', async () => {
  const tree = { 'a.mjs': 'let a = 1\n', 'notes.txt': 'ignored\n', 'out/x.txt': 'ignored\n', '.env.example': 'A=\n', ...Object.fromEntries(secrets.map(name => [name, 'SECRET\n'])) }
  const repository = writeTree(tempDir(), { ...tree, '.gitignore': 'notes.txt\nout/\n' })
  git(repository, 'init', '-q')
  const plain = writeTree(tempDir(), tree)

  for (const dir of [repository, plain]) {
    const sandbox = folderSandbox()
    const box = await createSandboxSession({ sandbox, dir })
    const sent = sandbox.stats.written.flat()
    assert.deepEqual(sent.filter(name => secrets.includes(name)), [])
    assert.equal(sent.includes('notes.txt') || sent.includes('out/x.txt'), dir === plain)
    assert.ok(secrets.every(name => box.skippedFiles.includes(name)))
    // Names that a run cannot hold, such as .env.example, no longer stop it and are kept.
    const res = await box.run('Edit', { model, provider: scriptedModel([[['apply_patch', { path: 'a.mjs', before: '1', after: '2' }]]]) })
    assert.equal(res.ok, true)
    assert.deepEqual([box.files['a.mjs'], box.files['.env.example']], ['let a = 2\n', 'A=\n'])
    // Nor does apply() overwrite what the session never saw.
    await box.writeFiles({ 'id_rsa': 'mine\n' })
    await assert.rejects(box.apply(), { code: 'UNSEEN_FILE' })
    assert.equal(readFileSync(path.join(dir, 'id_rsa'), 'utf8'), 'SECRET\n')
    await box.close()

    for (const workspaceMode of ['snapshot', 'sandbox']) {
      const provider = scriptedModel([[['list', {}]], 'ok'])
      const res = await oneg('Look', { dir, workspaceMode, model, provider, sandbox: folderSandbox() })
      const seen = JSON.stringify(provider.requests)
      assert.deepEqual(secrets.filter(name => seen.includes(`${name}\\"`)), [], workspaceMode)
      assert.ok(secrets.every(name => res.skippedFiles.includes(name)), workspaceMode)
    }
  }
  // A file that the repository tracks is no secret any more.
  git(repository, 'add', '--force', 'server.key')
  const box = await createSandboxSession({ sandbox: folderSandbox(), dir: repository })
  assert.equal(box.files['server.key'], 'SECRET\n')
  await box.close()
})

test('apply() refuses to write into an ignored folder that was not loaded', async () => {
  const dir = writeTree(tempDir(), { 'a.txt': 'a\n', 'out/x.txt': 'mine\n', '.gitignore': 'out/\n' })
  git(dir, 'init', '-q')
  const res = await oneg('Write', { dir, model, provider: scriptedModel([[['write_file', { path: 'out/x.txt', text: 'agent\n' }]]]), sandbox: folderSandbox() })
  assert.ok(res.skippedFiles.includes('out/'))
  assert.throws(() => res.apply(), /was not loaded/)
  assert.equal(readFileSync(path.join(dir, 'out/x.txt'), 'utf8'), 'mine\n')
})

test('a new journal is readable by its owner only', { skip: process.platform === 'win32' }, () => {
  const dir = tempDir()
  const place = path.join(dir, 'runs.db')
  const host = createCloudHost({ database: place, templates: [{ id: 't', provider: scriptedModel([]), sandbox: folderSandbox(), model: 'm', recipe: { cmd: 'true', args: [] } }] })
  for (const name of ['runs.db', 'runs.db-wal', 'runs.db-shm']) assert.equal(statSync(path.join(dir, name)).mode & 0o077, 0, name)
  host.close()
  const local = path.join(dir, 'local.db')
  createLocalHost(local).close()
  assert.equal(statSync(local).mode & 0o077, 0)
})

// ---- Templates ----

test('a template request cannot choose an unlisted model or command', async () => {
  const base = { id: 't', provider: scriptedModel([]), sandbox: folderSandbox(), model: 'cheap' }
  const spec = more => ({ template: 't', source: { repository: 'a/b', files }, policy: { allowedPaths: ['a.txt'] }, task: { text: 'go' }, ...more })
  const plan = async (template, more) => {
    const host = createCloudHost({ templates: [{ ...base, ...template }] })
    try {
      const reply = await host.fetch(new Request('https://x.invalid/v1/plans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec(more)) }))
      const { ready, resolved, issues } = await reply.json()
      return ready ? resolved.model.id : issues?.[0]?.code
    } finally { host.close() }
  }
  const recipe = { cmd: 'npm', args: ['test'] }
  const command = { cmd: 'caller', args: [] }
  assert.equal(await plan({ recipe }), 'cheap')
  assert.equal(await plan({ recipe }, { model: { id: 'expensive' } }), 'ROUTE_NOT_REGISTERED')
  assert.equal(await plan({ recipe, allowedModels: ['other'] }, { model: { id: 'other' } }), 'other')
  assert.equal(await plan({ recipe }, { verification: { command } }), 'ROUTE_NOT_REGISTERED')
  assert.equal(await plan({ recipe }, { verification: { command: recipe } }), 'cheap')
  assert.equal(await plan({ allowCallerCommand: true }, { verification: { command } }), 'cheap')
  assert.throws(() => createCloudHost({ templates: [base] }), /recipe/)
})

test('routes made from templates do not pile up in memory', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const host = createCloudHost({ templates: [{ id: 't', provider: scriptedModel([]), sandbox: folderSandbox(), model: 'm', recipe: { cmd: 'true', args: [] } }] })
  const plan = async i => (await (await host.fetch(new Request('https://x.invalid/v1/plans', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: 't', source: { repository: 'a/b', files }, policy: { allowedPaths: ['a.txt'] }, task: { text: `task ${i}` } })
  }))).json()).ready
  for (let i = 0; i < 1000; i++) assert.equal(await plan(i), true)
  assert.equal(await plan('one too many'), false)
  assert.equal(await plan(5), true)
  t.mock.timers.tick(300_001)
  assert.equal(await plan('later'), true)
  host.close()
})
