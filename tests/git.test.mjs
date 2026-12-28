import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { exportUnifiedDiff, readGitSource } from '../host/git.mjs'

test('pinned Git source ignores worktree changes and refuses links, directories and missing paths', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pinned-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null' }
  }).trim()
  git('init', '-q')
  writeFileSync(join(cwd, 'file.txt'), '\ufeffbase\n')
  writeFileSync(join(cwd, 'binary'), Buffer.from([255]))
  symlinkSync('file.txt', join(cwd, 'alias'))
  git('add', '--all')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
  const commit = git('rev-parse', 'HEAD')
  writeFileSync(join(cwd, 'file.txt'), 'working change')
  const read = (...paths) => readGitSource({ cwd, commit, paths })
  assert.equal(read('file.txt').files['file.txt'], '\ufeffbase\n')
  for (const path of ['alias', 'missing', '../other', '.', 'binary', '.git/config', '*', ':!foo']) {
    assert.throws(() => read(path))
  }
  assert.throws(() => readGitSource({ cwd, commit: 'HEAD', paths: ['file.txt'] }))
})

test('readGitSource supports large repos and omitted paths (skipping binary/NUL and symlinks)', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'git-tree-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null' }
  }).trim()
  git('init', '-q')

  const expectedPaths = []
  mkdirSync(join(cwd, 'src'), { recursive: true })
  for (let i = 0; i < 45; i++) {
    const rel = `src/mod_${String(i).padStart(2, '0')}.js`
    writeFileSync(join(cwd, rel), `export const n = ${i}\n`)
    expectedPaths.push(rel)
  }
  // Binary / NUL file and symlink should be skipped when paths is omitted
  writeFileSync(join(cwd, 'src/nul.bin'), Buffer.from('abc\0def'))
  writeFileSync(join(cwd, 'src/badutf8.bin'), Buffer.from([0xff, 0xfe, 0xfd]))
  symlinkSync('mod_00.js', join(cwd, 'src/link.js'))

  git('add', '--all')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'large')
  const commit = git('rev-parse', 'HEAD')

  // 1. Explicit paths > 32 works (up to 500)
  const explicit = readGitSource({ cwd, commit, paths: expectedPaths })
  assert.equal(Object.keys(explicit.files).length, 45)
  assert.equal(explicit.files['src/mod_44.js'], 'export const n = 44\n')

  // 2. Omitted paths reads full tree, skipping binary/NUL/symlinks
  const auto = readGitSource({ cwd, commit })
  assert.deepEqual(Object.keys(auto.files).sort(), expectedPaths)
  assert.equal(auto.files['src/nul.bin'], undefined)
  assert.equal(auto.files['src/badutf8.bin'], undefined)
  assert.equal(auto.files['src/link.js'], undefined)

  // 3. maxFiles and maxTotalBytes bounds are respected
  const cappedCount = readGitSource({ cwd, commit, maxFiles: 10 })
  assert.equal(Object.keys(cappedCount.files).length, 10)
  const cappedBytes = readGitSource({ cwd, commit, maxTotalBytes: 60 })
  const totalBytes = Object.values(cappedBytes.files).reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0)
  assert.ok(totalBytes > 0 && totalBytes <= 60)
})

test('exportUnifiedDiff generates minimal hunks, created/deleted/empty files, Unicode and missing trailing newlines verified by git apply', t => {
  const dir = mkdtempSync(join(tmpdir(), 'udiff-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))

  const bigBase = Array.from({ length: 50 }, (_, i) => `line ${i + 1}\n`).join('')
  const bigLines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}\n`)
  bigLines[2] = 'line 3 EDITED\n'
  bigLines[44] = 'line 45 EDITED\n'
  const bigNext = bigLines.join('')

  const base = {
    'unchanged.txt': 'same\n',
    'multi.txt': bigBase,
    'deleted.txt': 'goodbye\nworld\n',
    'deleted-empty.txt': '',
    'empty-to-text.txt': '',
    'text-to-empty.txt': 'ümlaut\n',
    'no-nl-add.txt': 'alpha\nbeta',
    'no-nl-remove.txt': 'alpha\nbeta\n',
    'no-nl-keep.txt': 'first\nsecond\nlast',
    'sub/unicode.txt': 'π ≈ 3.14\n',
  }

  const next = {
    'unchanged.txt': 'same\n',
    'multi.txt': bigNext,
    'created.txt': 'brand new\nfile 🚀\n',
    'created-empty.txt': '',
    'created-no-nl.txt': 'single line no nl',
    'empty-to-text.txt': 'now has text',
    'text-to-empty.txt': '',
    'no-nl-add.txt': 'alpha\nbeta\n',
    'no-nl-remove.txt': 'alpha\nbeta',
    'no-nl-keep.txt': 'first\nCHANGED\nlast',
    'sub/unicode.txt': 'π ≈ 3.14159\n',
  }

  const patch = exportUnifiedDiff(base, next)
  assert.ok(patch.length > 0)
  // Unchanged file must not appear in patch
  assert.equal(patch.includes('unchanged.txt'), false)
  // multi.txt should produce 2 minimal hunks with 3 lines of context (not middle lines like line 25)
  const multiHunks = patch.match(/^@@ .+ @@$/gm) ?? []
  assert.ok(multiHunks.length >= 2)
  assert.equal(patch.includes('line 25'), false)
  // Created & deleted file headers present
  assert.match(patch, /--- \/dev\/null\n\+\+\+ b\/created\.txt/)
  assert.match(patch, /--- a\/deleted\.txt\n\+\+\+ \/dev\/null/)

  // Materialize base files and apply patch with real `git apply`
  for (const [rel, content] of Object.entries(base)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }

  execFileSync('git', ['apply', '-'], { cwd: dir, input: patch })

  // Verify deleted files are gone
  assert.equal(existsSync(join(dir, 'deleted.txt')), false)
  assert.equal(existsSync(join(dir, 'deleted-empty.txt')), false)

  // Verify every file in `next` matches byte-for-byte
  for (const [rel, content] of Object.entries(next)) {
    assert.equal(readFileSync(join(dir, rel), 'utf8'), content, `mismatch for ${rel}`)
  }

  // Identical trees produce empty patch
  assert.equal(exportUnifiedDiff(next, next), '')
})
