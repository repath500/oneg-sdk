/**
 * Unified external tool registry combining custom host tools, GitHub tools,
 * and MCP servers with collision checking, bounded outputs, secret redaction,
 * and idempotent cleanup.
 */

import { createGitHubTools } from './github.mjs'
import {
  DEFAULT_MAX_RESULT_BYTES,
  SAFE_TOOL_NAME,
  ToolError,
  boundJsonResult,
  collectEnvSecrets,
  deepFreeze,
  isPlainObject,
  redactSecrets,
  truncateUtf8,
  validateHeaders,
  validatePositiveInt,
} from './helpers.mjs'
import { connectMcpServer } from './mcp-client.mjs'

export const RESERVED_BUILTIN_TOOLS = Object.freeze(new Set([
  'read',
  'read_many',
  'list',
  'search',
  'glob',
  'apply_patch',
  'write_file',
  'delete_file',
  'run_recipe',
  'exec',
]))

const MAX_ERROR_MESSAGE_BYTES = 2048

function createReadOnlySet(values) {
  const set = new Set(values)
  const deny = () => { throw new TypeError('names is read-only') }
  Object.defineProperties(set, {
    add: { value: deny },
    delete: { value: deny },
    clear: { value: deny },
  })
  return Object.freeze(set)
}

function validateCustomTool(tool) {
  if (!isPlainObject(tool)) {
    throw new TypeError('Each custom tool must be a plain object')
  }
  if (typeof tool.name !== 'string' || !SAFE_TOOL_NAME.test(tool.name)) {
    throw new TypeError(`Custom tool name must match ${SAFE_TOOL_NAME}`)
  }
  if (typeof tool.description !== 'string' || tool.description.trim().length === 0) {
    throw new TypeError(`Custom tool '${tool.name}' requires a non-empty description string`)
  }
  if (!isPlainObject(tool.parameters)) {
    throw new TypeError(`Custom tool '${tool.name}' requires a JSON Schema object for parameters`)
  }
  if (typeof tool.execute !== 'function') {
    throw new TypeError(`Custom tool '${tool.name}' requires an execute function`)
  }
  const clonedParams = structuredClone(tool.parameters)
  if (clonedParams.type === undefined) clonedParams.type = 'object'
  if (clonedParams.type !== 'object') {
    throw new TypeError(`Custom tool '${tool.name}' parameters schema must have type 'object'`)
  }
  return {
    name: tool.name,
    description: tool.description,
    parameters: deepFreeze(clonedParams),
    execute: tool.execute,
  }
}

function sanitizeErrorCode(code) {
  if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) {
    return code
  }
  return 'tool_error'
}

function validateMaxResultBytes(rawMaxResultBytes) {
  return validatePositiveInt(rawMaxResultBytes, 'maxResultBytes', {
    min: 128,
    max: 4 * 1024 * 1024,
    fallback: DEFAULT_MAX_RESULT_BYTES,
  })
}

function createRegistryCore(maxResultBytes) {
  const secrets = []
  const entries = new Map()
  const definitions = []

  function register({ name, description, parameters, execute }) {
    if (RESERVED_BUILTIN_TOOLS.has(name)) {
      throw new ToolError(
        'TOOL_NAME_COLLISION',
        `External tool '${name}' collides with reserved built-in tool`
      )
    }
    if (entries.has(name)) {
      throw new ToolError(
        'DUPLICATE_TOOL_NAME',
        `Duplicate external tool name '${name}'`
      )
    }
    entries.set(name, execute)
    definitions.push(deepFreeze({
      type: 'function',
      function: {
        name,
        description,
        parameters: structuredClone(parameters),
      },
    }))
  }

  function build(clients = []) {
    const frozenDefinitions = Object.freeze(definitions)
    const readOnlyNames = createReadOnlySet(entries.keys())
    let closed = false
    let closePromise = null

    return {
      definitions: frozenDefinitions,
      names: readOnlyNames,
      has(name) {
        return entries.has(name)
      },
      async execute(name, args = {}, ctx = {}) {
        if (closed) {
          return { error: 'REGISTRY_CLOSED', message: 'External tool registry is closed' }
        }
        if (typeof name !== 'string' || !entries.has(name)) {
          return {
            error: 'UNKNOWN_TOOL',
            message: `Unknown external tool '${truncateUtf8(String(name ?? ''), 64)}'`,
          }
        }
        if (args !== undefined && args !== null && !isPlainObject(args)) {
          return {
            error: 'INVALID_ARGUMENT',
            message: 'Tool arguments must be a plain object',
          }
        }

        const executeFn = entries.get(name)
        try {
          const raw = await executeFn(args ?? {}, { ...ctx, signal: ctx?.signal, timeoutMs: ctx?.timeoutMs })
          const serialized = typeof raw === 'string' ? raw : JSON.stringify(raw === undefined ? null : raw)
          return boundJsonResult(redactSecrets(serialized, secrets), maxResultBytes)
        } catch (err) {
          const code = err instanceof ToolError ? sanitizeErrorCode(err.code) : 'tool_error'
          const rawMessage = err instanceof Error ? err.message : String(err ?? 'Tool execution failed')
          const safeMessage = redactSecrets(
            truncateUtf8(rawMessage || 'Tool execution failed', MAX_ERROR_MESSAGE_BYTES),
            secrets
          )
          return { error: code, message: safeMessage }
        }
      },
      close() {
        if (closePromise) return closePromise
        closed = true
        closePromise = Promise.allSettled(clients.map((client) => client.close())).then(() => {})
        return closePromise
      },
    }
  }

  return { secrets, register, build }
}

/**
 * Builds a synchronous external tool registry from custom tools only. Useful
 * for host modules that register a tool while constructing a route.
 */
export function createCustomToolRegistry(custom = [], options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('options must be a plain object')
  }
  const { maxResultBytes: rawMaxResultBytes } = options
  const maxResultBytes = validateMaxResultBytes(rawMaxResultBytes)
  if (!Array.isArray(custom)) {
    throw new TypeError('custom must be an array of tool definitions')
  }
  const core = createRegistryCore(maxResultBytes)
  for (const rawTool of custom) {
    core.register(validateCustomTool(rawTool))
  }
  return core.build([])
}

/**
 * Combines registries into one. Tool names must be unique across them. The
 * combined registry's close() closes every part once.
 */
export function combineToolRegistries(...registries) {
  const active = registries.filter((registry) => registry !== undefined && registry !== null)
  if (active.length === 0) return null
  if (active.length === 1) return active[0]
  for (const registry of active) {
    if (
      typeof registry.has !== 'function' ||
      typeof registry.execute !== 'function' ||
      !Array.isArray(registry.definitions) ||
      !(registry.names instanceof Set)
    ) {
      throw new TypeError('Expected tool registries')
    }
  }

  const byName = new Map()
  const definitions = []
  for (const registry of active) {
    for (const name of registry.names) {
      if (byName.has(name)) {
        throw new ToolError('DUPLICATE_TOOL_NAME', `Duplicate external tool name '${name}'`)
      }
      byName.set(name, registry)
    }
    definitions.push(...registry.definitions)
  }

  const frozenDefinitions = Object.freeze(definitions)
  const readOnlyNames = createReadOnlySet(byName.keys())
  let closePromise = null

  return {
    definitions: frozenDefinitions,
    names: readOnlyNames,
    has(name) {
      return byName.has(name)
    },
    async execute(name, args = {}, ctx = {}) {
      const registry = byName.get(name)
      if (!registry) {
        return {
          error: 'UNKNOWN_TOOL',
          message: `Unknown external tool '${truncateUtf8(String(name ?? ''), 64)}'`,
        }
      }
      return registry.execute(name, args, ctx)
    },
    close() {
      if (closePromise) return closePromise
      closePromise = Promise.allSettled(active.map((registry) => {
        try {
          return Promise.resolve(registry.close?.())
        } catch (err) {
          return Promise.reject(err)
        }
      })).then(() => {})
      return closePromise
    },
  }
}

/**
 * Builds an external tool registry from custom tools, optional GitHub access,
 * and zero or more MCP servers. If connecting a later MCP server fails (or a
 * tool name collides), all previously connected servers are closed before
 * rejecting.
 */
export async function createExternalToolRegistry(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('options must be a plain object')
  }
  const {
    custom = [],
    github,
    mcpServers = [],
    maxResultBytes: rawMaxResultBytes,
  } = options

  const maxResultBytes = validateMaxResultBytes(rawMaxResultBytes)

  if (!Array.isArray(custom)) {
    throw new TypeError('custom must be an array of tool definitions')
  }
  if (!Array.isArray(mcpServers)) {
    throw new TypeError('mcpServers must be an array of MCP server configs')
  }

  const core = createRegistryCore(maxResultBytes)
  const { secrets, register } = core
  const clients = []

  // 1. Validate and register custom tools first (fail fast before spawning MCP servers).
  for (const rawTool of custom) {
    register(validateCustomTool(rawTool))
  }

  // 2. Build and register GitHub tools if configured.
  if (github !== undefined) {
    const gh = createGitHubTools({ maxResultBytes, ...github })
    if (Array.isArray(gh._secrets)) secrets.push(...gh._secrets)
    for (const tool of gh.tools) {
      register({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        execute: (args, ctx) => tool.execute(args, ctx),
      })
    }
  }

  // 3. Connect MCP servers; clean up any already-connected servers on failure.
  try {
    for (const serverConfig of mcpServers) {
      if (isPlainObject(serverConfig)) {
        if (typeof serverConfig.token === 'string') secrets.push(serverConfig.token)
        if (serverConfig.headers && isPlainObject(serverConfig.headers)) {
          try {
            secrets.push(...validateHeaders(serverConfig.headers).secrets)
          } catch {
            // connectMcpServer will report the validation error cleanly.
          }
        }
        if (serverConfig.env) {
          secrets.push(...collectEnvSecrets(serverConfig.env))
        }
      }

      const client = await connectMcpServer(serverConfig)
      clients.push(client)

      for (const tool of client.tools) {
        register({
          name: tool.name,
          description: tool.description || `MCP tool ${tool.rawName} from ${client.name}`,
          parameters: tool.parameters,
          async execute(args, ctx) {
            const result = await client.callTool(tool.name, args, ctx)
            if (result.isError) {
              const message = redactSecrets(
                truncateUtf8(result.text || `MCP tool '${tool.rawName}' reported an error`, MAX_ERROR_MESSAGE_BYTES),
                secrets
              )
              throw new ToolError('TOOL_ERROR', message)
            }
            if (result.structuredContent !== undefined) {
              return result.structuredContent
            }
            if (result.content.length > 0 && result.content.every((c) => isPlainObject(c) && c.type === 'text')) {
              return result.text
            }
            return result
          },
        })
      }
    }
  } catch (err) {
    await Promise.allSettled(clients.map((client) => client.close()))
    if (err instanceof ToolError) {
      throw new ToolError(err.code, redactSecrets(err.message, secrets), {
        status: err.status,
        rpcCode: err.rpcCode,
      })
    }
    throw err
  }

  return core.build(clients)
}
