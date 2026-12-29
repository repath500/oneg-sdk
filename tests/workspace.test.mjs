import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { oneg } from '../oneg.mjs'
import { createSandboxSession } from '../session.mjs'
import { callTool, readBatch } from '../host/native.mjs'
import { WorkspaceError, globs, prepareWorkspaceSource } from '../host/sandbox-workspace.mjs'
import { digest } from '../host/workspace.mjs'
import { folderSandbox, nodeOnlyPath, resultsOf, scriptedModel, tempDir, writeTree } from './support.mjs'

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim()
const model = 'openrouter/test/model'
const policy = { writable: ['**'], allowCreate: true, deleteFile: true, moveFile: true, lenient: true }
const call = (name, args) => ({ name, args: JSON.stringify(args) })

/** A bare "GitHub" that git can fetch from with file://. */
function remote(files) {
  const base = tempDir()
  const work = writeTree(path.join(base, 'work'), files)
  git(work, 'init', '-q', '-b', 'main')
  git(work, 'add', '-A')
  git(work, 'commit', '-qm', 'first')
  mkdirSync(path.join(base, 'acme'))
  git(base, 'clone', '-q', '--bare', 'work', 'acme/app')
  return { gitBaseUrl: `file://${base}`, commit: git(work, 'rev-parse', 'HEAD'), work }
}

test('an edit of the same size in the second of the first commit is exported', async () => {
  const { gitBaseUrl } = remote({ 'n.mjs': 'export const n = 1\n' })
  const edit = "require('fs').writeFileSync('n.mjs', 'export const n = 2\\n'); setTimeout(() => {}, 1100)"
  const res = await oneg('Set n to 2', {
    repo: 'acme/app', gitBaseUrl, model, sandbox: folderSandbox(), exec: { allow: ['node'] },
    provider: scriptedModel([[['exec', { cmd: 'node', args: ['-e', edit] }]], 'Done.'])
  })
  assert.deepEqual(res.changedFiles, ['n.mjs'])
})

test('oneg({ repo }) edits, tests and exports a repository that stays in the sandbox', async () => {
  const { gitBaseUrl, commit } = remote({
    '.github/workflows/ci.yml': 'on: push\n', 'app/[id]/page.mjs': 'export const n = 1\n',
    'src/old name.mjs': 'export const old = 1\n', 'src/gone.mjs': 'bye\n',
    'check.mjs': "import { n } from './app/[id]/page.mjs'\nprocess.exit(n === 2 ? 0 : 1)\n"
  })
  const sandbox = folderSandbox()
  const provider = scriptedModel([
    [['list', {}], ['search', { query: 'const n' }], ['read', { path: 'app/[id]/page.mjs' }]],
    [['apply_patch', { path: 'app/[id]/page.mjs', before: 'n = 1', after: 'n = 2' }]],
    [['delete_file', { path: 'src/gone.mjs' }], ['write_file', { path: 'src/new.mjs', text: 'export {}\n' }], ['move_file', { from: 'src/old name.mjs', to: 'src/moved.mjs' }]],
    [['exec', { cmd: 'node', args: ['-e', "require('fs').writeFileSync('from-exec.txt', 'made by a command\\n')"] }]],
    'All fixed.'
  ])
  const res = await oneg('Set n to 2', { repo: 'acme/app', gitBaseUrl, model, provider, sandbox, test: 'node check.mjs' })
  assert.equal(res.reason, 'verified')
  assert.equal(res.ok && res.verified, true)
  assert.equal(res.summary, 'All fixed.')
  assert.deepEqual(res.changedFiles, ['app/[id]/page.mjs', 'from-exec.txt', 'src/gone.mjs', 'src/moved.mjs', 'src/new.mjs', 'src/old name.mjs'])
  assert.deepEqual(res.raw.workspace.deletedFiles, ['src/gone.mjs', 'src/old name.mjs'])
  assert.deepEqual(res.raw.workspace.createdFiles, ['from-exec.txt', 'src/moved.mjs', 'src/new.mjs'])
  assert.equal(res.files['app/[id]/page.mjs'], 'export const n = 2\n')
  // One sandbox for the agent and a clean one for the check.
  assert.deepEqual([sandbox.stats.created, sandbox.stats.closed, res.verification.mode], [2, 2, 'fresh'])
  assert.equal(res.cleanup, 'confirmed')

  // git accepts the patch on the commit it was made from.
  const fresh = tempDir()
  git(fresh, 'clone', '-q', `${gitBaseUrl}/acme/app`, 'copy')
  assert.equal(git(path.join(fresh, 'copy'), 'rev-parse', 'HEAD'), commit)
  execFileSync('git', ['apply', '-'], { cwd: path.join(fresh, 'copy'), input: res.patch })
  assert.equal(readFileSync(path.join(fresh, 'copy/from-exec.txt'), 'utf8'), 'made by a command\n')
  // The model saw the repository map once, and the listing holds names a snapshot refuses.
  assert.match(provider.requests[0].repoMap, /page\.mjs/)
  assert.ok(resultsOf(provider.requests[1].facts).t1c0.files.some(file => file.path === '.github/workflows/ci.yml'))
})

test('a sandbox run keeps no repository text in the database', async () => {
  const marker = 'UNTOUCHED-CONTENT-MARKER'
  const dir = writeTree(tempDir(), { 'big.txt': `${marker}\n`.repeat(20_000), 'a.mjs': 'let a = 1\n' })
  const database = path.join(tempDir(), 'runs.db')
  const provider = scriptedModel([[['apply_patch', { path: 'a.mjs', before: '1', after: '2' }]]])
  const res = await oneg('Edit a', { dir, workspaceMode: 'sandbox', model, provider, sandbox: folderSandbox(), database, repoMap: false, apply: true })
  assert.equal(res.ok, true)
  assert.equal(readFileSync(path.join(dir, 'a.mjs'), 'utf8'), 'let a = 2\n')
  assert.equal(readFileSync(database).includes(marker), false)
  await assert.rejects(oneg.fork(res.runId, { database, provider, sandbox: folderSandbox() }), /cannot be forked/)
})

test('writable globs, create and delete limits hold for tools and for commands', async () => {
  const dir = writeTree(tempDir(), { 'src/a.mjs': 'let a = 1\n', 'lock.json': '{}\n', 'src/keep.mjs': 'keep\n' })
  const provider = scriptedModel([
    [['apply_patch', { path: 'lock.json', before: '{}', after: '[]' }], ['write_file', { path: '../out.txt', text: 'x' }],
      ['write_file', { path: '.git/hooks/post-commit', text: 'x' }], ['delete_file', { path: 'src/keep.mjs' }]],
    [['exec', { cmd: 'node', args: ['-e', "const fs=require('fs');fs.writeFileSync('lock.json','[]');fs.writeFileSync('src/a.mjs','let a = 3\\n');fs.rmSync('src/keep.mjs')"] }]]
  ])
  const res = await oneg('Try', {
    dir, workspaceMode: 'sandbox', writable: ['src/**'], deleteFile: false, model, provider, sandbox: folderSandbox(), exec: { allow: ['node'] }
  })
  const results = resultsOf(provider.requests[1].facts)
  assert.deepEqual([results.t1c0.error, results.t1c1.error, results.t1c2.error, results.t1c3.error],
    ['not_writable', 'invalid_path', 'invalid_path', 'delete_not_allowed'])
  assert.deepEqual(res.changedFiles, ['src/a.mjs'])
  assert.deepEqual(res.raw.workspace.discardedFiles.toSorted(), ['lock.json', 'src/keep.mjs'])
  assert.doesNotMatch(res.patch, /lock\.json|keep/)
})

test('links cannot lead a tool out of the workspace', async () => {
  const outside = writeTree(tempDir(), { 'secret.txt': 'secret\n' })
  const dir = writeTree(tempDir(), { 'a.txt': 'a\n' })
  symlinkSync('a.txt', path.join(dir, 'inside'))
  symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'escape'))
  const source = await prepareWorkspaceSource({ dir })
  assert.deepEqual(source.skippedFiles, ['escape'])
  const guest = await folderSandbox().create({})
  await source.open(guest)
  await guest.run({ cmd: 'ln', args: ['-s', outside, 'folder'] })
  const results = await source.call(guest, [
    call('read', { path: 'folder/secret.txt' }), call('write_file', { path: 'folder/new.txt', text: 'x' }),
    call('read', { path: 'inside' }), call('apply_patch', { path: 'inside', before: 'a', after: 'b' })
  ], policy)
  assert.deepEqual([results[0].error, results[1].error], ['invalid_path', 'invalid_path'])
  assert.equal(JSON.parse(results[2].output).text, 'a\n')
  assert.equal(results[3].error, 'not_writable')
  assert.equal(existsSync(path.join(outside, 'new.txt')), false)
  await guest.close()
})

test('binary files, modes and large replies survive the trip', async () => {
  const dir = writeTree(tempDir(), { 'run.sh': '#!/bin/sh\necho hi\n', 'big.txt': 'x'.repeat(99) + '\n' })
  chmodSync(path.join(dir, 'run.sh'), 0o755)
  writeFileSync(path.join(dir, 'logo.bin'), Buffer.from([0, 1, 2, 255]))
  const source = await prepareWorkspaceSource({ dir })
  const sandbox = folderSandbox()
  const guest = await sandbox.create({})
  await source.open(guest)
  assert.equal(statSync(path.join(sandbox.stats.roots[0], 'run.sh')).mode & 0o111, 0o111)
  const [binary] = await source.call(guest, [call('read', { path: 'logo.bin' })], policy)
  assert.equal(binary.error, 'binary_file')
  const text = 'é'.repeat(200_000)
  const [wrote] = await source.call(guest, [call('write_file', { path: 'wide.txt', text })], policy)
  assert.equal(wrote.edit.digest, digest(text))
  writeFileSync(path.join(sandbox.stats.roots[0], 'logo.bin'), Buffer.from([0, 9]))
  const changes = await source.export(guest, policy)
  assert.deepEqual(changes.changedFiles, ['logo.bin', 'wide.txt'])
  assert.deepEqual(changes.binaryFiles, ['logo.bin'])
  assert.equal(changes.files['wide.txt'], text)
  assert.match(changes.patch, /GIT binary patch/)
  await guest.close()
})

test('a sandbox without git still edits and exports', async () => {
  const dir = writeTree(tempDir(), { 'a.mjs': 'let a = 1\n', 'b.mjs': 'b\n' })
  const provider = scriptedModel([
    [['search', { query: 'let' }], ['apply_patch', { path: 'a.mjs', before: '1', after: '2' }], ['write_file', { path: 'c.mjs', text: 'c\n' }], ['delete_file', { path: 'b.mjs' }]]
  ])
  const res = await oneg('Edit', { dir, workspaceMode: 'sandbox', model, provider, sandbox: folderSandbox({ PATH: nodeOnlyPath() }) })
  assert.equal(res.ok, true)
  assert.deepEqual(res.changedFiles, ['a.mjs', 'b.mjs', 'c.mjs'])
  assert.match(res.patch, /\+let a = 2/)
  assert.equal(resultsOf(provider.requests[1].facts).t1c0.matches.length, 1)
})

test('the host refuses an export that breaks the policy', async () => {
  const source = await prepareWorkspaceSource({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n' } })
  const lie = changes => ({
    writeFiles: async () => {},
    run: async ({ args }) => {
      const { nonce } = JSON.parse(Buffer.from(args[1], 'base64'))
      return { exitCode: 0, stdout: JSON.stringify({ nonce, reply: { changes, discarded: [] } }) }
    }
  })
  const only = { ...policy, writable: ['a.txt'] }
  const text = 'evil\n'
  for (const change of [
    { path: 'b.txt', status: 'M', text, digest: digest(text) }, { path: '../x', status: 'A', text, digest: digest(text) },
    { path: 'a.txt', status: 'A', text, digest: digest(text) }, { path: 'a.txt', status: 'M', text, digest: digest('other') }
  ]) await assert.rejects(source.export(lie([change]), only), WorkspaceError)
  await assert.rejects(source.export({ writeFiles: async () => {}, run: async () => ({ exitCode: 0, stdout: '{"nonce":"guess","reply":{}}' }) }, only), { code: 'RUNNER_FAILED' })
})

test('a failed check goes back to the model, and a lost sandbox interrupts the run', async () => {
  const dir = writeTree(tempDir(), { 'a.mjs': 'export const a = 1\n', 'check.mjs': "import { a } from './a.mjs'\nprocess.exit(a === 3 ? 0 : 1)\n" })
  const repaired = await oneg('Set a to 3', {
    dir, workspaceMode: 'sandbox', model, sandbox: folderSandbox(), test: 'node check.mjs',
    provider: scriptedModel([[['apply_patch', { path: 'a.mjs', before: '1', after: '2' }]], 'Done', [['apply_patch', { path: 'a.mjs', before: '2', after: '3' }]], 'Done'])
  })
  assert.equal(repaired.verified, true)
  assert.match(repaired.patch, /\+export const a = 3/)

  let calls = 0
  const lost = await oneg('Set a to 3', {
    dir, workspaceMode: 'sandbox', model, provider: scriptedModel([[['read', { path: 'a.mjs' }]], [['read', { path: 'check.mjs' }]]]),
    sandbox: folderSandbox({ onRun: () => { if (++calls > 2) throw new Error('gone') } })
  })
  assert.equal(lost.ok, false)
  assert.equal(lost.reason, 'workspace_lost')
})

test('a fetch error names the problem and never the token', async () => {
  const { gitBaseUrl } = remote({ 'a.txt': 'a\n' })
  const token = 'ghp_verysecrettoken0123456789'
  await assert.rejects(prepareWorkspaceSource({ repo: 'acme/app', ref: 'missing', gitBaseUrl, token }), error => {
    assert.equal(error.code, 'FETCH_FAILED')
    assert.doesNotMatch(error.message, /verysecret/)
    return true
  })
  await assert.rejects(prepareWorkspaceSource({ repo: '../x' }), /owner\/repo/)
  await assert.rejects(prepareWorkspaceSource({ repo: 'a/b', ref: '--upload-pack=x' }), /ref must/)
  await assert.rejects(prepareWorkspaceSource({ repo: 'a/b', gitBaseUrl: 'https://user:pass@example.com' }), /without credentials/)
  await assert.rejects(prepareWorkspaceSource({ files: { 'a.txt': 'abc' }, maxBytes: 2 }), { code: 'WORKSPACE_TOO_LARGE' })
})

test('a local folder leaves out ignored files and untracked secrets', async () => {
  const dir = writeTree(tempDir(), { '.gitignore': 'out/\n', 'a.txt': 'a\n', 'out/x.txt': 'x\n', '.env': 'KEY=1\n', '.env.example': 'KEY=\n', 'deploy.pem': 'x\n' })
  git(dir, 'init', '-q')
  const source = await prepareWorkspaceSource({ dir })
  assert.equal(source.fileCount, 3)
  assert.deepEqual(source.skippedFiles, ['.env', 'deploy.pem'])
})

test('the sandbox tools give the same edits and errors as the Blood tools', async () => {
  const files = {
    'a.txt': 'one\n  two  x\nthree\nthree\nfour', 'crlf.txt': 'first\r\n\tsecond\r\nthird\r\n', 'empty.txt': '',
    'wide.txt': 'naïve — “quotes”\nΩmega line\nplain\n', 'dup.txt': 'x y\nx  y\n'
  }
  const entries = Object.entries(files).map(([file, text]) => ({ path: file, text, digest: digest(text), writable: true }))
    .sort((a, b) => (a.path < b.path ? -1 : 1))
  const blood = (name, args) => callTool('parity', entries, { name, args: JSON.stringify(args) }, { lenient: true })
  const { text: shown } = JSON.parse(blood('read', { path: 'a.txt', hashline: true }).output)
  const [one, two] = shown.split('\n').map(line => line.split('|')[0])
  const cases = [
    ['read', { path: 'a.txt' }], ['read', { path: 'a.txt', startLine: 2, endLine: 3 }], ['read', { path: 'a.txt', startLine: 9 }],
    ['read', { path: 'crlf.txt', hashline: true }], ['read', { path: 'wide.txt', hashline: true }], ['read', { path: 'nope.txt' }],
    ['read_many', { paths: ['a.txt', 'nope.txt', 'empty.txt'] }],
    ['search', { query: 'THREE', caseInsensitive: true }], ['search', { query: 'three', countOnly: true }],
    ['search', { query: 'e', filesOnly: true }], ['search', { query: 'line', pathGlob: 'w*.txt' }],
    ['apply_patch', { path: 'a.txt', before: 'two  x', after: 'TWO' }], ['apply_patch', { path: 'a.txt', before: 'three', after: 'x' }],
    ['apply_patch', { path: 'a.txt', before: 'two x\nthree', after: 'TWO\nTHREE' }],
    ['apply_patch', { path: 'a.txt', before: 'nothing like it', after: 'x' }], ['apply_patch', { path: 'empty.txt', before: 'x', after: 'y' }],
    ['apply_patch', { path: 'crlf.txt', before: 'first\nsecond\n', after: 'one\n' }], ['apply_patch', { path: 'dup.txt', before: 'x\ty', after: 'z' }],
    ['apply_patch', { path: 'wide.txt', before: 'Ωmega  line', after: 'Omega' }], ['apply_patch', { path: 'wide.txt', before: 'naive quotes', after: 'x' }],
    ['apply_patch', { path: 'a.txt', edits: [{ before: 'four', after: '4' }, { before: 'one', after: '1' }] }],
    ['apply_patch', { path: 'a.txt', edits: [{ before: 'one', after: '1' }, { before: 'ne\n', after: 'x' }] }],
    ['apply_patch', { path: 'a.txt', edits: [{ before: 'one', after: '1' }, { before: 'zzz', after: 'x' }] }],
    ['apply_patch', { path: 'a.txt', before: 'one', after: '1', expected: '0'.repeat(64) }],
    ['apply_patch', { path: 'a.txt', startAnchor: '1:00', after: 'x' }],
    ['apply_patch', { path: 'a.txt', startAnchor: one, after: 'ONE' }], ['apply_patch', { path: 'a.txt', startAnchor: one, endAnchor: two, after: 'x\ny\n' }],
    ['write_file', { path: 'a.txt', text: 'new' }], ['write_file', { path: 'b/c.txt', text: 'new\n' }], ['write_file', { path: 'a.txt/b', text: 'x' }],
    ['delete_file', { path: 'a.txt' }], ['delete_file', { path: 'nope.txt' }],
    ['move_file', { from: 'a.txt', to: 'z/a.txt' }], ['move_file', { from: 'a.txt', to: 'empty.txt' }], ['move_file', { from: 'nope.txt', to: 'b' }]
  ]
  const source = await prepareWorkspaceSource({ files })
  const sandbox = folderSandbox({ PATH: nodeOnlyPath() })
  await Promise.all(cases.map(async ([name, args]) => {
    const guest = await sandbox.create({})
    await source.open(guest)
    const [theirs] = await source.call(guest, [call(name, args)], policy)
    const label = `${name} ${JSON.stringify(args)}`
    if (name === 'read_many') {
      assert.deepEqual(JSON.parse(theirs.output), await readBatch(entries, args.paths, undefined, 'parity'), label)
      return guest.close()
    }
    const ours = blood(name, args)
    if (ours.kind === 'result') assert.deepEqual(JSON.parse(theirs.output), JSON.parse(ours.output), label)
    else if (ours.kind === 'reject') assert.deepEqual([theirs.error, theirs.message], [ours.code, ours.message.replace('workspace snapshot', 'workspace')], label)
    else if (ours.kind === 'edit') assert.deepEqual([theirs.edit?.path, theirs.edit?.digest, theirs.edit?.hashline], [ours.path, digest(ours.text), ours.hashline || undefined], label)
    else if (ours.kind === 'delete') assert.deepEqual(theirs.edit, { path: ours.path, deleted: true }, label)
    else assert.deepEqual([theirs.edit?.from, theirs.edit?.path], [ours.from, ours.to], label)
    await guest.close()
  }))
})

test('globs match the way the broker does', () => {
  const match = globs(['src/**/*.mjs', '*.md', 'docs/**'])
  assert.deepEqual(['src/a.mjs', 'src/x/y/a.mjs', 'README.md', 'docs/a/b', 'x/README.md', 'src/a.js'].map(match), [true, true, true, true, false, false])
})

test('session.run() starts from what session.exec() left on the disk', async () => {
  const sandbox = folderSandbox()
  const box = await createSandboxSession({ sandbox, files: { 'a.mjs': 'let a = 1\n', 'old.txt': 'old\n' } })
  try {
    await box.exec(['node', '-e', "const fs=require('fs');fs.writeFileSync('a.mjs','let a = 5\\n');fs.writeFileSync('made.txt','made\\n');fs.rmSync('old.txt')"])
    assert.equal(box.files['made.txt'], undefined)
    const provider = scriptedModel([[['read', { path: 'made.txt' }], ['apply_patch', { path: 'a.mjs', before: '5', after: '6' }]]])
    const res = await box.run('Edit', { model, provider })
    assert.equal(res.ok, true)
    assert.deepEqual(res.changedFiles, ['a.mjs'])
    assert.deepEqual(box.files, { 'a.mjs': 'let a = 6\n', 'made.txt': 'made\n' })
    const { synced } = await box.exec(['node', '-e', "require('fs').rmSync('made.txt')"], { sync: true })
    assert.deepEqual(synced, { changed: [], deleted: ['made.txt'] })
    assert.match(box.diff(), /old\.txt/)
  } finally { await box.close() }
})
