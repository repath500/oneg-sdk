// The Vercel Node SDK uses undici dispatchers that workerd cannot load.
// Use the same HTTPS API, with the shared bounded shell/file protocol.
import {
  assertProviderId, createHttpClient, createRemoteDriver, defaultSleep, maxResponseBytes,
  policyError, protocolError, resolveFunction
} from './remote.mjs'

const provider = 'vercel'
const invalid = () => protocolError('Invalid or incomplete Vercel command stream', provider)

// The synchronous command endpoint delivers NDJSON, even for one command.
// Never replay a command when its final status is missing.
function commandResult(raw) {
  let id
  let exitCode
  let stdout = ''
  for (const line of raw.toString('utf8').split('\n')) {
    if (!line.trim()) continue
    let frame
    try { frame = JSON.parse(line) } catch { throw invalid() }
    if (exitCode !== undefined) throw invalid()
    if (frame?.command) {
      if (!id) id = assertProviderId(frame.command.id, provider)
      else {
        if (id !== frame.command.id || !Number.isInteger(frame.command.exitCode)) throw invalid()
        exitCode = frame.command.exitCode
      }
    } else {
      if (!id || !['stdout', 'stderr'].includes(frame?.stream) || typeof frame.data !== 'string') throw invalid()
      if (frame.stream === 'stdout') stdout += frame.data
    }
  }
  if (exitCode === undefined) throw invalid()
  return { exitCode, stdout }
}

export function vercelFetchDriver({ credentials, limits, resources, region, image, snapshotId, workspaceBaseDir, fetch, sleep }) {
  const { token, teamId, projectId, baseUrl = 'https://api.vercel.com' } = credentials
  const url = (path, query) => baseUrl.replace(/\/+$/, '') + path + '?' + new URLSearchParams({ teamId, ...query })
  const secrets = new Set([token])
  const request = createHttpClient({
    provider, secrets, fetch: resolveFunction(fetch, globalThis.fetch, 'fetch', provider),
    headers: { Authorization: 'Bearer ' + token }, maxResponseBytes: maxResponseBytes(limits)
  })

  return createRemoteDriver({
    provider, limits, secrets, workspaceBaseDir, sleep: resolveFunction(sleep, defaultSleep, 'sleep', provider),
    async allocate({ runId, timeoutMs, signal }) {
      const { sandbox, session, routes } = await request('POST', url('/v3/sandboxes'), {
        signal, timeoutMs: 120_000,
        body: {
          projectId, timeout: timeoutMs, resources, region, image, persistent: false, ports: [], env: {},
          networkPolicy: { mode: 'deny-all' }, tags: { runId, onegManaged: 'true' },
          ...(snapshotId && { source: { type: 'snapshot', snapshotId } })
        }
      })
      return {
        id: assertProviderId(sandbox?.name, provider),
        sessionId: session?.id,
        verify() {
          assertProviderId(session?.id, provider)
          const policies = [session.networkPolicy, sandbox.networkPolicy].filter(Boolean)
          if (sandbox.persistent !== false || !Array.isArray(routes) || routes.length ||
              !policies.length || policies.some(policy => policy.mode !== 'deny-all')) {
            throw policyError('Vercel did not confirm a private ephemeral sandbox with deny-all networking', provider)
          }
        }
      }
    },
    async exec({ sessionId }, command, { stdin, signal, timeoutMs, clientTimeoutMs }) {
      // Feed the file protocol through positional arguments, never shell source.
      // Split encoded input below the Linux per-argument size limit.
      let argv = command
      if (stdin !== undefined) {
        const chunks = Buffer.from(stdin).toString('base64').match(/.{1,32768}/g) ?? []
        const feed = 'n=$1; shift; data=; while [ "$n" -gt 0 ]; do data=$data$1; shift; n=$((n-1)); done; printf %s "$data" | base64 -d | "$@"'
        argv = ['/bin/sh', '-c', feed, 'oneg', String(chunks.length), ...chunks, ...command]
      }
      const raw = await request('POST', url('/v2/sandboxes/sessions/' + sessionId + '/cmd'), {
        signal, timeoutMs: clientTimeoutMs, as: 'buffer',
        body: { command: argv[0], args: argv.slice(1), wait: true, logs: true, timeout: timeoutMs, env: {}, sudo: false }
      })
      return commandResult(raw)
    },
    async destroy(id) {
      await request('DELETE', url('/v2/sandboxes/' + encodeURIComponent(id), { projectId, deleteOrphanSnapshots: 'true' }))
    },
    async list() {
      const active = []
      const cursors = new Set()
      let cursor
      do {
        const query = { project: projectId, limit: '100', ...(cursor && { cursor }) }
        const result = await request('GET', url('/v2/sandboxes', query))
        if (!Array.isArray(result?.sandboxes)) throw protocolError('Vercel response missing sandboxes', provider)
        for (const row of result.sandboxes) {
          if (!['pending', 'running'].includes(row.status)) continue
          active.push({
            id: assertProviderId(row.name, provider), state: row.status,
            runId: row.tags?.onegManaged === 'true' ? row.tags.runId : undefined,
            createdAt: Number.isFinite(row.createdAt) ? new Date(row.createdAt).toISOString() : undefined
          })
        }
        cursor = result.pagination?.next
        if (cursor && (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 100)) {
          throw protocolError('Invalid Vercel sandbox pagination', provider)
        }
        cursors.add(cursor)
      } while (cursor)
      return active
    }
  })
}
