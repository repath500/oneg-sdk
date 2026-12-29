// These dependencies require a Node host. Keep them out of workerd's module graph.
export { createDockerSandboxDriver } from './docker.mjs'
export const loadVercelSdk = () => import('@vercel/sandbox')
export const nodeHost = true
