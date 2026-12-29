import { oneg, createClient, createSandboxDriver, type WorkerOptions } from 'oneg-sdk/workers'

const options: WorkerOptions = {
  harness: 'hermes', provider: 'openrouter', model: 'vendor/model', upstream: 'vendor', apiKey: 'key',
  sandbox: { id: 'boat', credentials: { apiKey: 'api-key' }, binary: '/usr/local/bin/hermes', from: 'agent-image' },
  files: { 'lib.ts': 'export const limit = 2' }, writable: ['lib.ts']
}
export async function check() {
  const result = await oneg('Edit', options)
  await oneg('Edit', { ...options, sandbox: {
    id: 'vercel', credentials: { token: 't', teamId: 'team', projectId: 'project' }, snapshotId: 'snap', binary: '/cli'
  } })
  const text: string = result.files['lib.ts']
  const driver = createSandboxDriver({ id: 'e2b', credentials: { apiKey: 'e2b' }, template: 'agent' })
  const client = createClient({ baseUrl: 'https://example.com/v1' })
  // @ts-expect-error Worker sandboxes are remote.
  createSandboxDriver({ id: 'docker' })
  // @ts-expect-error A CLI cannot opt out of network enforcement.
  await oneg('Edit', { ...options, sandbox: { id: 'boat', credentials: { apiKey: 'key' }, binary: '/cli', enforceNetworkPolicy: false } })
  // @ts-expect-error Local filesystem options require Node.
  await oneg('Edit', { ...options, dir: './src' })
  return { text, driver, client }
}
