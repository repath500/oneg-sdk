import { SandboxDriverError } from './common.mjs'

export const nodeHost = false

function unavailable(provider) {
  throw new SandboxDriverError(`${provider} requires a Node host. Use createClient() with an ONeg Cloud Host or choose a Workers-compatible sandbox.`, {
    provider, code: 'UNSUPPORTED_DRIVER'
  })
}

export const createDockerSandboxDriver = () => unavailable('docker')
export const loadVercelSdk = () => unavailable('vercel')
