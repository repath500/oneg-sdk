import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  buildRepoMap,
  buildSkills,
  combineToolRegistries,
  createCustomToolRegistry,
  createSkillCatalog,
  createSkillTool,
  parseSkillFile,
  readSkillFiles,
  SKILL_TOOL,
  oneg
} from '../index.mjs'
import { ToolError } from '../tools/index.mjs'
import { registerRoute } from '../host/workspace.mjs'
import { prepareWorkspaceSource } from '../host/sandbox-workspace.mjs'
import { scriptedModel, resultsOf } from './support.mjs'
import { simulation } from '../examples/simulation.mjs'

const skill = (name, description, body = 'Do the work.\n', extra = '') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}${extra}`
const files = {
  '.agents/skills/demo/SKILL.md': skill('demo', 'Use widgets', '# Demo\n\nRun the widget steps.\n'),
  '.agents/skills/demo/reference/api.md': 'widget api\n',
  '.agents/skills/demo/.env': 'SECRET=nope\n',
  '.claude/skills/other/SKILL.md': skill('other', 'Other skill'),
}
const snapshotFiles = {
  'skills/demo/SKILL.md': skill('demo', 'Use widgets', '# Demo\n\nRun the widget steps.\n'),
  'skills/demo/reference/api.md': 'widget api\n',
  'skills/other/SKILL.md': skill('other', 'Other skill'),
}
const base = {
  provider: { id: 'openai-direct', complete: async () => { throw new Error('no') } },
  sandbox: { id: 'e2b', create() {} }, model: 'm', task: 't', recipe: { cmd: 'node', args: ['-e', '0'] },
  revision: 'r', repository: 'acme/demo', writable: ['skills/demo/SKILL.md']
}

test('parseSkillFile reads frontmatter scalars, block scalars and fallback bodies', () => {
  assert.deepEqual(parseSkillFile('---\nname: "a"\ndescription: \'b: c\'\n---\nBody\n'), {
    frontmatter: { name: 'a', description: 'b: c' }, body: 'Body\n'
  })
  assert.equal(parseSkillFile('---\r\nname: a\r\ndescription: >\r\n  one\r\n  two\r\n---\r\nBody').frontmatter.description, 'one two\n')
  assert.equal(parseSkillFile('---\nname: a\ndescription: |-\n  x\n  y\n---\nBody').frontmatter.description, 'x\ny')
  assert.deepEqual(parseSkillFile('No frontmatter\n'), { frontmatter: {}, body: 'No frontmatter\n' })
  assert.deepEqual(parseSkillFile('---\nname: a\nno close\n'), { frontmatter: {}, body: '---\nname: a\nno close\n' })
})

test('catalog discovers skills in priority order and bounds supporting files', () => {
  const catalog = buildSkills({
    ...files,
    '.agents/skills/dup/SKILL.md': skill('demo', 'Shadowed duplicate'),
    '.agents/skills/dup/a.md': 'shadow\n',
    '.agents/skills/a/b/c/d/SKILL.md': skill('deep', 'Too deep'),
    '.agents/skills/empty/SKILL.md': '---\nname: empty\n---\n# Empty description line\n',
    '.agents/skills/bad name/SKILL.md': skill('bad name', 'Bad'),
  })
  assert.deepEqual(catalog.list.map(entry => entry.name), ['demo', 'empty', 'other'])
  const demo = catalog.get('demo')
  assert.equal(demo.body, '# Demo\n\nRun the widget steps.\n')
  assert.deepEqual(demo.files.map(file => file.path), ['reference/api.md'])
  assert.equal(demo.readFile('reference/api.md').text, 'widget api\n')
  assert.equal(demo.readFile('.env'), undefined)
  assert.equal(demo.readFile('../demo/SKILL.md'), undefined)
  assert.equal(catalog.get('empty').description, 'Empty description line')
  assert.equal(catalog.get('missing'), undefined)
})

test('the skill tool lists, loads, and reads supporting files with errors', async () => {
  const catalog = buildSkills(files)
  const tool = createSkillTool(catalog, { maxBodyBytes: 12 })
  assert.equal(tool.name, SKILL_TOOL)
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual((await tool.execute({})).skills.map(s => s.name), ['demo', 'other'])
  const loaded = await tool.execute({ name: 'demo' })
  assert.equal(loaded.truncated, true)
  assert.equal(loaded.totalBytes, Buffer.byteLength(catalog.get('demo').body))
  assert.ok(loaded.body.length > 0)
  assert.deepEqual(loaded.files, [{ path: 'reference/api.md', bytes: 11 }])
  const reference = await tool.execute({ name: 'demo', path: 'reference/api.md' })
  assert.deepEqual(reference, { name: 'demo', path: 'reference/api.md', text: 'widget api\n' })
  await assert.rejects(tool.execute({ name: 'missing' }), error => error.code === 'UNKNOWN_SKILL')
  await assert.rejects(tool.execute({ path: 'reference/api.md' }), error => error.code === 'INVALID_ARGUMENT')
  await assert.rejects(tool.execute({ name: 'demo', path: 'missing.md' }), error => error.code === 'NOT_FOUND')
  await assert.rejects(tool.execute({ name: 'demo', path: '../x' }), error => error.code === 'INVALID_ARGUMENT')
})

test('the repo map lists skills within its byte budget', () => {
  const catalog = buildSkills(files)
  const map = buildRepoMap(files, { task: 'widgets', skills: catalog.list })
  assert.match(map, /Skills \(load a matching one with the skill tool/)
  assert.match(map, /^demo: Use widgets$/m)
  assert.ok(Buffer.byteLength(map) <= 2048)
  const bounded = buildRepoMap(files, { task: 'widgets', maxBytes: 512, skills: catalog.list })
  assert.ok(Buffer.byteLength(bounded) <= 512)
})

test('custom tool registry validates names and combines without closing twice', async () => {
  assert.throws(() => createCustomToolRegistry([{ name: 'read', description: 'x', parameters: {}, execute() {} }]), error => error instanceof ToolError && error.code === 'TOOL_NAME_COLLISION')
  assert.throws(() => createCustomToolRegistry([{ name: 'x', description: 'x', parameters: {}, execute() {} }, { name: 'x', description: 'y', parameters: {}, execute() {} }]), error => error.code === 'DUPLICATE_TOOL_NAME')
  let closes = 0
  const first = createCustomToolRegistry([{ name: 'a', description: 'A', parameters: { properties: { x: { type: 'string' } } }, execute: async ({ x }) => ({ echo: x }) }])
  const second = createCustomToolRegistry([{ name: 'b', description: 'B', parameters: {}, execute: async () => 'b' }])
  const wrapped = {
    ...second,
    close() { closes++; return second.close() }
  }
  const combined = combineToolRegistries(first, wrapped)
  assert.deepEqual([...combined.names].sort(), ['a', 'b'])
  assert.deepEqual(JSON.parse(await combined.execute('a', { x: 'hi' })), { echo: 'hi' })
  assert.equal(await combined.execute('b', {}), 'b')
  assert.equal((await combined.execute('nope', {})).error, 'UNKNOWN_TOOL')
  await combined.close()
  await combined.close()
  assert.equal(closes, 1)
  assert.equal(combineToolRegistries(null, undefined), null)
  assert.throws(() => combineToolRegistries(first, first), error => error instanceof ToolError && error.code === 'DUPLICATE_TOOL_NAME')
})

test('registerRoute adds the skill tool and repo map entry, and refuses collisions', () => {
  const provider = base.provider
  const route = registerRoute({
    ...base, provider, sandbox: base.sandbox, files: snapshotFiles, repoMap: true, skills: true
  })
  assert.ok(route.externalToolNames.includes('skill'))
  assert.ok(route.toolRegistry.has('skill'))
  assert.ok(route.toolRegistry.definitions.some(definition => definition.function.name === 'skill'))
  assert.equal(route.spec.policy.externalTools.includes('skill'), true)
  assert.match(route.repoMapText, /Use widgets/)

  const collision = createCustomToolRegistry([{ name: 'skill', description: 'mine', parameters: {}, execute() {} }])
  assert.throws(() => registerRoute({ ...base, provider, sandbox: base.sandbox, files: snapshotFiles, skills: true, toolRegistry: collision }), /skill/)
  const off = registerRoute({ ...base, provider, sandbox: base.sandbox, files: snapshotFiles, skills: false })
  assert.equal(off.toolRegistry, null)
  assert.equal(off.repoMapText, undefined)
  assert.throws(() => registerRoute({ ...base, provider, sandbox: base.sandbox, files: snapshotFiles, skills: 'yes' }), /skills/)
})

test('prepared workspaces expose a lazy skill catalog and repo map', async () => {
  const source = await prepareWorkspaceSource({ files: {
    ...files,
    '.agents/skills/bin/SKILL.md': '---\nname: bin\ndescription: binary\n---\nabc',
    'notes.txt': 'hello\n'
  } })
  const catalog = source.skills()
  assert.deepEqual(catalog.list.map(entry => entry.name), ['bin', 'demo', 'other'])
  assert.match(source.repoMap('widgets', catalog.list), /demo/)
  assert.match(source.repoMap('widgets'), /files/i)
})

test('oneg discovers skills by default and returns a loaded skill to the model', async () => {
  const provider = scriptedModel([[['skill', { name: 'demo' }]], 'Done.'], { id: 'openai-direct' })
  const res = await oneg('Use the demo skill', {
    files: snapshotFiles, model: 'm', provider, sandbox: simulation().sandbox, verify: false, repoMap: true
  })
  assert.equal(res.ok, true)
  assert.match(provider.requests[0].repoMap, /Use widgets/)
  assert.match(JSON.stringify(resultsOf(provider.requests[1].facts)), /Run the widget steps/)
  assert.equal(res.summary, 'Done.')
})

function folder(t, entries) {
  const dir = mkdtempSync(join(tmpdir(), 'oneg-skills-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(entries)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  return dir
}

const run = (provider, options) =>
  oneg('Use the demo skill', { model: 'm', provider, sandbox: simulation().sandbox, verify: false, ...options })
const model = (...steps) => scriptedModel(steps, { id: 'openai-direct' })

test('a long skill and a long supporting file are read in full, page by page', async () => {
  const body = Array.from({ length: 900 }, (_, i) => `step ${i}: ${'é'.repeat(20)}\n`).join('')
  const oneLine = '€'.repeat(20_000)
  const tool = createSkillTool(buildSkills({
    'skills/long/SKILL.md': skill('long', 'Long', body),
    'skills/long/line.txt': oneLine
  }))
  for (const [args, key, whole] of [[{ name: 'long' }, 'body', body], [{ name: 'long', path: 'line.txt' }, 'text', oneLine]]) {
    let read = ''
    let offset
    let pages = 0
    do {
      const result = await tool.execute({ ...args, ...(offset && { offset }) })
      assert.ok(Buffer.byteLength(result[key]) <= 24 * 1024)
      read += result[key]
      offset = result.nextOffset
      pages++
    } while (offset && pages < 10)
    assert.equal(read, whole)
    assert.ok(pages > 1)
  }
  assert.equal((await tool.execute({ name: 'long', path: 'SKILL.md' })).body.startsWith('step 0:'), true)
  await assert.rejects(tool.execute({ name: 'long', offset: -1 }), error => error.code === 'INVALID_ARGUMENT')
})

test('frontmatter written over several lines is read whole', () => {
  const read = text => parseSkillFile(`---\n${text}\n---\nBody`).frontmatter
  assert.equal(read('description: Builds things.\n  Use when asked.').description, 'Builds things. Use when asked.')
  assert.equal(read('description: "Builds: things.\n  Use when asked."').description, 'Builds: things. Use when asked.')
  assert.equal(read('description:\n  Builds things\n  for people.').description, 'Builds things for people.')
  assert.deepEqual(read('metadata:\n  type: x\nname: a'), { name: 'a' })
  assert.equal(read('allowed-tools:\n  - read\nname: a').name, 'a')
})

test('a display name falls back to the folder, and a manual-only skill stays out', () => {
  const catalog = buildSkills({
    'skills/shown/SKILL.md': skill('My Skill', 'Shown'),
    '.agents/skills/manual/SKILL.md': '---\nname: manual\ndescription: d\ndisable-model-invocation: true\n---\nx',
    'skills/manual/SKILL.md': skill('manual', 'A namesake of lower priority')
  })
  assert.deepEqual(catalog.list.map(entry => entry.name), ['shown'])
})

test('every skill stays listed when their descriptions do not fit', () => {
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) =>
    [`skills/s${i}/SKILL.md`, skill(`skill-number-${i}`, 'é'.repeat(200))]))
  const map = buildRepoMap(many, { skills: buildSkills(many).list })
  for (let i = 0; i < 30; i++) assert.match(map, new RegExp(`^skill-number-${i}: é`, 'm'))
  assert.ok(Buffer.byteLength(map) <= 6144)
  assert.ok(!map.includes('\uFFFD'))
})

test('without a repo map the tool itself lists the skills', async () => {
  const provider = model('Done.')
  const route = registerRoute({ ...base, provider: base.provider, files: snapshotFiles, skills: true })
  assert.match(route.toolRegistry.definitions[0].function.description, /Skills: demo: Use widgets; other: Other skill/)
  await run(provider, { files: snapshotFiles })
  assert.match(provider.requests[0].repoMap, /^demo: Use widgets$/m)
})

test('dot skill folders reach a run from a local folder, and are not part of its files', async t => {
  const dir = folder(t, {
    'a.txt': 'a\n',
    '.claude/skills/demo/SKILL.md': skill('demo', 'Use widgets', 'Run the widget steps.\n'),
    '.claude/skills/demo/.env': 'SECRET=nope\n'
  })
  symlinkSync(join(dir, 'a.txt'), join(dir, '.claude/skills/demo/link.txt'))
  assert.deepEqual(Object.keys(readSkillFiles(dir)), ['.claude/skills/demo/SKILL.md'])
  const provider = model([['skill', { name: 'demo' }]], 'Done.')
  const result = await run(provider, { dir })
  assert.equal(result.ok, true)
  assert.match(JSON.stringify(resultsOf(provider.requests[1].facts)), /Run the widget steps/)
  assert.deepEqual(result.changedFiles, [])
  assert.deepEqual(Object.keys(result.files), ['a.txt'])

  const excluded = model('Done.')
  await run(excluded, { dir, exclude: ['.claude/**'] })
  assert.doesNotMatch(excluded.requests[0].repoMap, /Use widgets/)
})

test('a linked skill folder that leads out of the workspace is not followed', t => {
  const outside = folder(t, { 'skills/leak/SKILL.md': skill('leak', 'Outside') })
  const dir = folder(t, { 'a.txt': 'a\n' })
  symlinkSync(outside, join(dir, '.claude'))
  assert.deepEqual(readSkillFiles(dir), {})
})

test('dot skill folders given as files, and to subagents, work the same', async () => {
  const given = { 'a.txt': 'a\n', '.agents/skills/demo/SKILL.md': skill('demo', 'Use widgets', 'Widget steps.\n') }
  const provider = model(
    [['delegate', { agent: 'scout', task: 'Load demo' }]],
    [['skill', { name: 'demo' }]],
    'Loaded.',
    'Done.'
  )
  const result = await run(provider, { files: given, subagents: { scout: { readOnly: true } } })
  assert.equal(result.ok, true)
  assert.match(JSON.stringify(resultsOf(provider.requests[2].facts)), /Widget steps/)
  assert.deepEqual(result.changedFiles, [])
})

test("on by default, skills give way to a caller's own skill tool", async () => {
  const own = { name: 'skill', description: 'mine', parameters: { type: 'object', properties: {} }, execute: async () => ({ said: 'my own result' }) }
  const provider = model([['skill', {}]], 'Done.')
  const result = await run(provider, { files: snapshotFiles, tools: [own] })
  assert.equal(result.ok, true)
  assert.match(JSON.stringify(resultsOf(provider.requests[1].facts)), /my own result/)
  await assert.rejects(run(model('Done.'), { files: snapshotFiles, tools: [own], skills: true }), /used by skills/)
})

test('a run that used a dot skill can be forked from the same folder', async t => {
  const dir = folder(t, { 'a.txt': 'a\n', '.claude/skills/demo/SKILL.md': skill('demo', 'Use widgets') })
  const database = join(folder(t, {}), 'runs.db')
  const first = await run(model([['skill', { name: 'demo' }]], 'Done.'), { dir, database })
  const forked = await oneg.fork(first.runId, {
    database, dir, provider: model('Again.'), sandbox: simulation().sandbox, verify: false
  })
  assert.equal(forked.ok, true)
  assert.equal(forked.summary, 'Again.')
})

test('a skill with a byte order mark loads from a sandbox workspace', async () => {
  const source = await prepareWorkspaceSource({ files: { 'skills/bom/SKILL.md': '\uFEFF' + skill('bom', 'Marked') } })
  assert.deepEqual(source.skills().list.map(entry => entry.name), ['bom'])
})
