// Cloudflare Workers orchestrate a remote CLI. No local processes, disk or journal.
import { createExternalHarness, createSandboxConnector } from './external/index.mjs'

export * from './client/index.mjs'
export * from './external/index.mjs'
export * from './providers/index.mjs'
export { buildRepoMap } from './providers/repo-map.mjs'
export {
  createBoatSandboxDriver, createDaytonaSandboxDriver, createE2BSandboxDriver,
  createFlySandboxDriver, createModalSandboxDriver, createVercelSandboxDriver, SandboxDriverError, isSandboxDriverError
} from './sandboxes/index.mjs'
import { createSandboxDriver as createDriver } from './sandboxes/index.mjs'

export const SUPPORTED_SANDBOX_DRIVERS = Object.freeze(['e2b', 'vercel', 'boat', 'daytona', 'fly', 'modal'])

function checkSandbox(sandbox) {
  if (!SUPPORTED_SANDBOX_DRIVERS.includes(sandbox?.id) && typeof sandbox?.create !== 'function') {
    throw new TypeError('Choose a remote sandbox (e2b, vercel, boat, daytona, fly, modal). For Docker use createClient() with an ONeg Cloud Host.')
  }
}

export function createSandboxDriver(options) {
  checkSandbox(options)
  return createDriver(options)
}

const fields = new Set([
  'harness', 'sandbox', 'provider', 'upstream', 'model', 'apiKey', 'files', 'writable', 'runId', 'maxCalls', 'signal',
  'shell', 'allowCreateDelete', 'verifyModelMatch', 'wallMs', 'rpcTimeoutMs', 'cancelGraceMs', 'cleanupTimeoutMs',
  'maxLineBytes', 'maxTotalBytes', 'resources', 'maxOutputTokens', 'contextTokens', 'fetch', 'onAllocated', 'ctx'
])

/** Run an external harness within this request and return its checked text workspace and usage. */
export async function oneg(task, options = {}) {
  const {
    harness, sandbox, provider, upstream, model, files, writable, runId = crypto.randomUUID(), maxCalls = 8, signal,
    shell, allowCreateDelete, verifyModelMatch, wallMs, rpcTimeoutMs, cancelGraceMs, cleanupTimeoutMs,
    maxLineBytes, maxTotalBytes, ctx, ...connector
  } = options
  if (!harness || harness === 'agentred' || harness === 'blood') {
    throw new TypeError('Workers require an external harness. For AgentRed use createClient() with an ONeg Cloud Host.')
  }
  // Never silently ignore a requested verification command, budget or local filesystem option.
  for (const key of Object.keys(options)) {
    if (!fields.has(key)) throw new TypeError(`Unsupported Workers option: ${key}`)
  }
  checkSandbox(sandbox)
  if (ctx !== undefined && typeof ctx?.waitUntil !== 'function') throw new TypeError('Expected a Worker execution context')
  const connect = createSandboxConnector({ ...connector, harness, sandbox, provider, upstream, model, shell, allowCreateDelete })
  const agent = createExternalHarness({
    id: harness, connect, shell, allowCreateDelete, verifyModelMatch, wallMs, rpcTimeoutMs, cancelGraceMs,
    cleanupTimeoutMs, maxLineBytes, maxTotalBytes, waitUntil: ctx && (pending => ctx.waitUntil(pending))
  })
  const run = agent.run({
    task, files, writable, signal, runId, maxCalls, model,
    provider: { id: typeof provider === 'string' ? provider : provider.id, upstream }
  })
  // Keep the run's cancellation and cleanup handlers alive on client disconnect.
  ctx?.waitUntil(run.then(() => {}, () => {}))
  return run
}

export default oneg
