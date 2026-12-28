import { fail } from './rpc.mjs'

/** One process per turn. Only the broker can report usage and model identity. */
export function createCustomHarness({ id, buildInvocation, parseOutput } = {}) {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(id) ||
      ['opencode', 'codex'].includes(id) || typeof buildInvocation !== 'function' || typeof parseOutput !== 'function') {
    fail('invalid_input', 'Invalid CLI harness definition')
  }
  return Object.freeze({ id, buildInvocation, parseOutput })
}

export function createCliClient(adapter, { transport, limits, ...context }) {
  return {
    async run(prompt) {
      const invocation = adapter.buildInvocation({ ...context, ...transport.relay, prompt })
      const { command, args, env = {}, stdin = '' } = invocation ?? {}
      const valid = value => typeof value === 'string' && !value.includes('\0')
      if (!valid(command) || !command || !Array.isArray(args) || !args.every(valid) ||
          !valid(stdin) || !env || typeof env !== 'object' || Array.isArray(env) ||
          !Object.entries(env).every(([key, value]) => /^[A-Za-z_][A-Za-z_0-9]*$/.test(key) && valid(value))) {
        fail('invalid_input', 'Invalid CLI invocation')
      }
      const [code, bytes] = await Promise.all([
        transport.launch({ command, args, env, stdin }),
        collectOutput(transport.output, limits)
      ])
      if (code !== 0) fail('agent_error', 'CLI did not exit successfully')
      let accepted
      try {
        const stdout = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        accepted = await adapter.parseOutput(stdout)
      } catch {
        fail('protocol_error', 'Invalid CLI output')
      }
      if (accepted === false) fail('agent_stopped', 'CLI did not complete the task')
    },
    // The common stop path kills the complete guest process tree.
    async cancel() {}
  }
}

async function collectOutput(output, { maxLineBytes, maxTotalBytes }) {
  const chunks = []
  let total = 0
  let line = 0
  for await (const data of output) {
    const chunk = Buffer.from(data)
    total += chunk.length
    if (total > maxTotalBytes) fail('protocol_error', 'CLI output too large')
    for (const byte of chunk) {
      line = byte === 10 ? 0 : line + 1
      if (line > maxLineBytes) fail('protocol_error', 'CLI output line too large')
    }
    if (chunk.length) chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
