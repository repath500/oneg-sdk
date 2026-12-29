// Checked by tsc only. It uses the new API the way a caller would.
import {
  oneg, launch, createCloudHost, createProvider, createTelemetry, prepareWorkspaceSource, validateSchema, buildRepoMap, createGitHubApi,
  type Hooks, type OnegResult, type OnegOptions, type Pricing
} from '../index.mjs'
import { createSandboxSession } from '../session.mjs'
import { createAgentToolset, settingFrom } from '../agent/index.mjs'
import { createCloudHost as fromHost } from '../host/index.mjs'

const hooks: Hooks = {
  beforeTool: ({ name, args }) => name === 'exec' && args.cmd === 'rm' ? { deny: true, reason: 'No.' } : undefined,
  approveTool: async () => true, afterTool: ({ output }) => output.length, timeoutMs: 1000
}
const pricing: Pricing = {
  inputMicrosPerMillion: 1, outputMicrosPerMillion: 1, cachedInputMicrosPerMillion: 1, cacheWriteInputMicrosPerMillion: 1,
  maxInputTokens: 1, inferenceMicrosUSD: 1
}
const options: OnegOptions = {
  repo: 'a/b', ref: 'main', workspaceMode: 'sandbox', hooks, pricing, schema: { type: 'object' }, telemetry: { otlpEndpoint: 'https://x' },
  provider: { id: 'anthropic', apiKey: 'x', cacheTtl: '1h' }, maxDepth: 1,
  subagents: { scout: { readOnly: true, maxCalls: 3, budget: 0.1, subagents: true }, fixer: { subagents: { deep: { model: 'm' } } } }
}
export async function use() {
  const result: OnegResult = await oneg('t', options)
  const numbers: (number | null)[] = [result.cacheHitRate, result.cacheSavingsUSD, result.costUSD]
  const forked = await oneg.fork(result.runId, { database: 'x.db', atStep: 1, hint: 'h', model: 'm' })
  const opened = await oneg.pr('t', { repo: 'a/b', draft: false, allowCiChanges: true })
  const url: string = opened.pr ? opened.pr.url : opened.prError.message
  // @ts-expect-error A pull request needs a repository.
  await oneg.pr('t', {})
  // @ts-expect-error A fork takes its files from the original.
  await oneg.fork('r', { database: 'x.db', files: {} })
  // @ts-expect-error The cache lifetime is for Anthropic.
  createProvider({ id: 'groq', apiKey: 'x', cacheTtl: '1h' })
  createProvider({ id: 'openai-direct', apiKey: 'x', promptCacheRetention: '24h' })
  const workspace = await prepareWorkspaceSource({ dir: '.' })
  const job = await launch({
    task: 't', model: 'm', provider: { id: 'openai-direct', apiKey: 'x' }, sandbox: { id: 'docker' }, workspaceMode: 'sandbox',
    workspaceSource: workspace, enhancedTools: true, syncMode: 'delta', synchronous: 'FULL'
  })
  const again = await job.fork({ atStep: 0 })
  const host = createCloudHost({ synchronous: 'NORMAL', telemetry: { otlpEndpoint: 'https://x' } })
  host.fork('r', { idempotencyKey: 'k', atFactIndex: 2 })
  const box = await createSandboxSession({ sandbox: 'docker' })
  const { synced } = await box.exec('ls', { sync: true })
  const paths: string[] = [...synced?.changed ?? [], ...(await box.sync()).deleted, ...box.skippedFiles]
  const toolset = createAgentToolset({ defaults: { hooks, allowedPrRepos: ['a/b'], allowedRepos: ['a/*'], gitRoots: ['/src'], allowCiChanges: false } })
  createTelemetry({ otlpEndpoint: 'https://x' }).flush()
  await createGitHubApi({ token: 'x' }).request('GET', '/user')
  return { numbers, forked, url, again, paths, toolset, map: buildRepoMap({}), valid: validateSchema({}, 1).valid, fromHost, setting: settingFrom({}, 'MODEL') }
}
