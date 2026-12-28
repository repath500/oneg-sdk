#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createAgentToolset } from './index.mjs'

const PROTOCOL_VERSION = '2025-03-26'
const SERVER_INFO = Object.freeze({
  name: 'turnkeep',
  version: '0.1.0'
})

export function createMcpServerHandler(toolset) {
  let initialized = false

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' }
      }
    }

    const { id, method, params } = msg
    const isNotification = id === undefined

    if (method === 'notifications/initialized') {
      initialized = true
      return null
    }

    if (method === 'initialize') {
      initialized = true
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: SERVER_INFO
        }
      }
    }

    if (method === 'ping') {
      return isNotification ? null : { jsonrpc: '2.0', id, result: {} }
    }

    if (method === 'tools/list') {
      const tools = toolset.definitions.map(def => ({
        name: def.name,
        description: def.description,
        inputSchema: def.inputSchema
      }))
      return isNotification ? null : { jsonrpc: '2.0', id, result: { tools } }
    }

    if (method === 'tools/call') {
      if (isNotification) return null
      const toolName = params?.name
      const toolArgs = params?.arguments ?? {}
      if (typeof toolName !== 'string' || !toolName) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'tools/call requires params.name' }
        }
      }
      try {
        const data = await toolset.execute(toolName, toolArgs)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            structuredContent: data,
            isError: false
          }
        }
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: err?.message ?? 'Tool execution failed', code: err?.code ?? 'ERROR' })
              }
            ],
            isError: true
          }
        }
      }
    }

    if (isNotification) return null
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: initialized ? `Method not found: ${method}` : `Server not initialized or unknown method: ${method}`
      }
    }
  }
}

export function startMcpServer({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  toolset: customToolset,
  defaults = {}
} = {}) {
  const toolset =
    customToolset ??
    createAgentToolset({
      env,
      baseUrl: env?.TURNKEEP_URL,
      token: env?.TURNKEEP_TOKEN,
      defaults: {
        ...(env?.TURNKEEP_MODEL ? { model: env.TURNKEEP_MODEL } : {}),
        ...(env?.TURNKEEP_PROVIDER ? { providerId: env.TURNKEEP_PROVIDER } : {}),
        ...(env?.TURNKEEP_SANDBOX ? { sandboxId: env.TURNKEEP_SANDBOX } : {}),
        ...(env?.TURNKEEP_SANDBOX_TIER ? { sandboxTier: env.TURNKEEP_SANDBOX_TIER } : {}),
        ...defaults
      }
    })

  const handle = createMcpServerHandler(toolset)
  const rl = createInterface({ input, crlfDelay: Infinity })
  let pending = Promise.resolve()
  const calls = new Set()

  const writeResponse = resp => {
    if (!resp) return
    output.write(JSON.stringify(resp) + '\n')
  }

  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    pending = pending.then(async () => {
      let msg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        writeResponse({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' }
        })
        return
      }
      // Tool calls run side by side. A launch that waits for its result must not
      // hold up the status or cancel call that follows it.
      if (msg?.method === 'tools/call') {
        const call = handle(msg).then(writeResponse).finally(() => calls.delete(call))
        calls.add(call)
        return
      }
      writeResponse(await handle(msg))
    })
  })

  const closed = new Promise(resolve => {
    rl.once('close', async () => {
      await pending
      await Promise.allSettled(calls)
      await toolset.close()
      resolve()
    })
  })

  return {
    toolset,
    closed,
    async stop() {
      rl.close()
      await closed
    }
  }
}

// npm installs a bin as a symlink, so compare the real path of the entry file.
function isEntryPoint() {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isEntryPoint()) startMcpServer()
