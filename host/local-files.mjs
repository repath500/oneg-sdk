// What may be read from a folder on this machine. Everything read here can reach a
// sandbox and a model, so ignored files and untracked secrets stay behind.
import { execFileSync } from 'node:child_process'
import path from 'node:path'

/** Left out unless the repository tracks them. */
export const SECRET_FILES = new RegExp('(?:^|/)(?:' + [
  '\\.env(?:\\.(?!example$|sample$|template$)[^/]*)?', '\\.envrc', '\\.dev\\.vars', '\\.npmrc', '\\.netrc', '_netrc', '\\.pypirc', '\\.pgpass', '\\.git-credentials', '\\.htpasswd',
  'id_(?:rsa|dsa|ecdsa|ed25519)', '[^/]*\\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)',
  '(?:client_secret|service[-_]account|credentials)[^/]*\\.json', '[^/]*\\.tfstate(?:\\.[^/]*)?', '[^/]*\\.tfvars(?:\\.json)?',
  '\\.(?:aws|ssh|gnupg|kube|docker)/.*'
].join('|') + ')$', 'i')

// Nothing from the operator's own Git settings applies: no credential helpers,
// hooks or URL rewrites.
export const GIT_ENV = Object.freeze({
  PATH: process.env.PATH, HOME: '/nonexistent', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1'
})

/** Arguments that list a folder. A repository can name a program in core.fsmonitor. */
export const listArgs = (root, ...args) => ['-C', root, '-c', 'core.fsmonitor=false', 'ls-files', '-z', ...args]

/**
 * Decides which files of a folder may be read.
 *
 * @param {string} dir
 * @returns {{ file: (rel: string) => boolean, folder: (rel: string) => boolean }}
 */
export function readableFiles(dir) {
  const root = path.resolve(dir)
  const list = (...args) => execFileSync('git', listArgs(root, ...args), {
    env: GIT_ENV, maxBuffer: 64 * 1024 * 1024, timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore']
  }).toString('utf8').split('\0').filter(Boolean)
  let tracked = new Set()
  let known = null
  try {
    tracked = new Set(list('-c'))
    known = new Set([...tracked, ...list('-o', '--exclude-standard')])
  } catch {}
  // Not a repository, or a folder that an outer repository ignores as a whole.
  if (!known?.size) return { file: rel => !SECRET_FILES.test(rel), folder: () => true }
  const folders = new Set()
  for (const rel of known) {
    for (let at = rel.lastIndexOf('/'); at > 0; at = rel.lastIndexOf('/', at - 1)) {
      const folder = rel.slice(0, at)
      if (folders.has(folder)) break
      folders.add(folder)
    }
  }
  return {
    file: rel => known.has(rel) && (tracked.has(rel) || !SECRET_FILES.test(rel)),
    folder: rel => folders.has(rel)
  }
}

/** Tests a path against the files, and the folders written as 'name/', that were not loaded. */
export function skippedMatcher(skipped) {
  const names = new Set(skipped)
  return rel => names.has(rel) || rel.split('/').some((_, i, parts) => i > 0 && names.has(parts.slice(0, i).join('/') + '/'))
}
