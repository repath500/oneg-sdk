import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createGuest, createMockServer, seedRows, testDriverContract } from './remote.mock.mjs'
import { createVercelSandboxDriver } from './vercel.mjs'

const credentials = { teamId: 'team', projectId: 'project', token: 'secret' }

function setup(guest, { policy = 'deny-all', truncated = false } = {}) {
  const rows = seedRows()
  const server = createMockServer(call => {
    assert.equal(call.origin, 'https://api.vercel.com')
    assert.equal(call.query.teamId, 'team')
    assert.equal(call.headers.Authorization, 'Bearer secret')
    const { method, path, body } = call
    if (method === 'POST' && path === '/v3/sandboxes') {
      assert.deepEqual(body.source, { type: 'snapshot', snapshotId: 'snap_id' })
      assert.deepEqual(body.networkPolicy, { mode: 'deny-all' })
      assert.equal(body.persistent, false)
      assert.equal(body.tags.onegManaged, 'true')
      return { sandbox: { name: 'box', persistent: false }, routes: [], session: { id: 'sess', networkPolicy: { mode: policy } } }
    }
    if (method === 'GET' && path === '/v2/sandboxes') {
      assert.equal(call.query.project, 'project')
      if (!call.query.cursor) return { sandboxes: [], pagination: { next: 'page2' } }
      assert.equal(call.query.cursor, 'page2')
      return { sandboxes: Array.from(rows, ([name, { runId, createdAt }]) => ({
        name, status: 'running', tags: runId ? { runId, onegManaged: 'true' } : { runId: 'other-app' },
        createdAt: createdAt ? Date.parse(createdAt) : undefined
      })) }
    }
    if (method === 'DELETE') {
      assert.equal(call.query.projectId, 'project')
      const name = path.split('/').pop()
      rows.delete(name)
      server.destroyed.push(name)
      return {}
    }
    if (path === '/v2/sandboxes/sessions/sess/cmd') {
      assert.equal(body.wait && body.logs, true)
      const result = guest.exec([body.command, ...body.args])
      const frames = [{ command: { id: 'cmd' } }, { stream: 'stdout', data: result.stdout }]
      if (!truncated) frames.push({ command: { id: 'cmd', exitCode: result.exitCode } })
      return new Response(frames.map(frame => JSON.stringify(frame)).join('\n'))
    }
  })
  const driver = createVercelSandboxDriver({
    credentials, snapshotId: 'snap_id', fetch: server.fetch, workspaceBaseDir: guest.baseDir, sleep: async () => {}
  })
  return { driver, server }
}

testDriverContract('vercel fetch', setup)

test('Vercel fetch tears down on inconsistent policy or incomplete command logs', async t => {
  const guest = createGuest()
  t.after(() => guest.dispose())
  for (const [options, code] of [[{ policy: 'allow-all' }, 'POLICY_NOT_ENFORCED'], [{ truncated: true }, 'PROTOCOL_ERROR']]) {
    const { driver, server } = setup(guest, options)
    await assert.rejects(driver.create({ runId: 'r' }), { code })
    assert.deepEqual(server.destroyed, ['box'])
    assert.equal(server.calls.filter(call => call.path.endsWith('/cmd')).length, options.truncated ? 1 : 0)
  }
})
