import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import {
  MCP_PROTOCOL_VERSION,
  RESERVED_BUILTIN_TOOLS,
  SAFE_TOOL_NAME,
  ToolError,
  boundJsonResult,
  connectMcpServer,
  createExternalToolRegistry,
  createGitHubTools,
  formatMcpToolName,
  redactSecrets,
} from './index.mjs'

const FAKE_MCP_SERVER_SOURCE = `
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
const mode = process.argv[2] ?? 'normal'
const children = []

if (mode === 'spawn-grandchild') {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  children.push(grandchild)
  process.stderr.write('grandchild:' + grandchild.pid + '\\n')
}

if (mode === 'noisy-stderr') {
  process.stderr.write('X'.repeat(16384) + '\\n')
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  const { id, method, params } = msg

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return
  }

  if (method === 'initialize') {
    if (mode === 'hang-init') return
    send({
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'test-mcp', version: '1.0.0' },
      },
    })
    return
  }

  if (method === 'tools/list') {
    if (!params?.cursor) {
      send({
        id,
        result: {
          tools: [
            {
              name: 'echo',
              description: 'Echo back a message',
              inputSchema: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message'],
                additionalProperties: false,
              },
            },
            {
              name: 'inspect_env',
              description: 'Return whether specified env keys are set',
              inputSchema: {
                type: 'object',
                properties: { keys: { type: 'array', items: { type: 'string' } } },
                required: ['keys'],
              },
            },
            {
              name: 'danger.tool',
              description: 'Should be filtered out',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
          nextCursor: 'page-2',
        },
      })
    } else if (params.cursor === 'page-2') {
      send({
        id,
        result: {
          tools: [
            {
              name: 'fail_tool',
              description: 'Returns an MCP error',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'rpc_secret_error',
              description: 'Throws RPC error leaking a secret env value',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'slow_tool',
              description: 'Waits longer than timeout',
              inputSchema: { type: 'object', properties: { ms: { type: 'number' } } },
            },
            {
              name: 'get_pid',
              description: 'Returns server pid and grandchild pids',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'very_long_tool_name_that_exceeds_sixty_four_characters_easily_when_prefixed_with_server',
              description: 'Long name test',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        },
      })
    }
    return
  }

  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    if (name === 'echo') {
      send({
        id,
        result: {
          content: [{ type: 'text', text: String(args.message ?? '') }],
          structuredContent: { echoed: args.message ?? '' },
        },
      })
      return
    }
    if (name === 'inspect_env') {
      const out = {}
      for (const k of args.keys ?? []) out[k] = process.env[k] ?? null
      send({ id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } })
      return
    }
    if (name === 'fail_tool') {
      send({
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Something went wrong in fail_tool' }],
        },
      })
      return
    }
    if (name === 'rpc_secret_error') {
      send({
        id,
        error: { code: -32000, message: 'Boom leaked ' + (process.env.MCP_API_TOKEN ?? '') },
      })
      return
    }
    if (name === 'slow_tool') {
      setTimeout(() => {
        send({ id, result: { content: [{ type: 'text', text: 'late' }] } })
      }, Number(args.ms ?? 2000))
      return
    }
    if (name === 'get_pid') {
      send({
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, children: children.map(c => c.pid) }) }],
        },
      })
      return
    }
    send({
      id,
      result: { content: [{ type: 'text', text: 'ok:' + name }] },
    })
    return
  }

  if (id !== undefined) {
    send({ id, error: { code: -32601, message: 'Method not found' } })
  }
})
`

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

async function waitUntilDead(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 30))
  }
  return !isPidAlive(pid)
}

function sseResponse(events, headers = {}) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of events) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', ...headers },
  })
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

let tempDir
let serverPath

before(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'cloud-agent-tools-test-'))
  serverPath = join(tempDir, 'fake-mcp-server.mjs')
  writeFileSync(serverPath, FAKE_MCP_SERVER_SOURCE, 'utf8')
})

after(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
})

describe('helpers', () => {
  it('sanitizes and deterministically hashes long MCP tool names', () => {
    const simple = formatMcpToolName('my-server', 'read.file')
    assert.equal(simple, 'mcp__my-server__read_file')
    assert.match(simple, SAFE_TOOL_NAME)

    const longA = formatMcpToolName('server-alpha', 'a'.repeat(80) + '_1')
    const longB = formatMcpToolName('server-alpha', 'a'.repeat(80) + '_2')
    assert.match(longA, SAFE_TOOL_NAME)
    assert.match(longB, SAFE_TOOL_NAME)
    assert.notEqual(longA, longB)
  })

  it('bounds UTF-8 strings cleanly without splitting multi-byte chars', () => {
    const emoji = '🚀'.repeat(40)
    const bounded = boundJsonResult({ text: emoji }, 90)
    assert.ok(Buffer.byteLength(bounded, 'utf8') <= 90)
    const parsed = JSON.parse(bounded)
    assert.equal(parsed.truncated, true)
    assert.ok(!parsed.preview.includes('\uFFFD'))
  })

  it('redacts explicit secrets and common token patterns', () => {
    const redacted = redactSecrets(
      'err Bearer abcdefghij ghp_1234567890abcdefghijklmnop my_secret_val',
      ['my_secret_val']
    )
    assert.ok(!redacted.includes('abcdefghij'))
    assert.ok(!redacted.includes('ghp_1234567890abcdefghijklmnop'))
    assert.ok(!redacted.includes('my_secret_val'))
    assert.match(redacted, /\[REDACTED\]/)
  })
})

describe('connectMcpServer (stdio)', () => {
  it('completes lifecycle with pagination, filtering, allowlisted env, and error redaction', async () => {
    const leakedHostKey = 'TEST_HOST_UNRELATED_SECRET_XYZ'
    const previous = process.env[leakedHostKey]
    process.env[leakedHostKey] = 'SUPER_SECRET_HOST_ONLY_VALUE'

    const client = await connectMcpServer({
      name: 'local.test',
      transport: 'stdio',
      command: process.execPath,
      args: [serverPath, 'noisy-stderr'],
      env: { MCP_API_TOKEN: 'tok_stdio_secret_987654' },
      denyTools: ['danger.tool'],
    })

    try {
      assert.equal(client.protocolVersion, MCP_PROTOCOL_VERSION)
      const rawNames = client.tools.map((t) => t.rawName)
      assert.ok(rawNames.includes('echo'))
      assert.ok(rawNames.includes('inspect_env'))
      assert.ok(rawNames.includes('fail_tool'))
      assert.ok(!rawNames.includes('danger.tool'))

      for (const tool of client.tools) {
        assert.match(tool.name, SAFE_TOOL_NAME)
        assert.ok(tool.name.startsWith('mcp__local_test__'))
      }

      // Call by prefixed name and by raw name.
      const echoed = await client.callTool('mcp__local_test__echo', { message: 'hello' })
      assert.equal(echoed.isError, false)
      assert.equal(echoed.text, 'hello')
      assert.deepEqual(echoed.structuredContent, { echoed: 'hello' })

      // Verify host secret was NOT leaked into subprocess env, explicit env WAS passed.
      const envRes = await client.callTool('inspect_env', {
        keys: [leakedHostKey, 'MCP_API_TOKEN'],
      })
      const envValues = JSON.parse(envRes.text)
      assert.equal(envValues[leakedHostKey], null)
      assert.equal(envValues.MCP_API_TOKEN, 'tok_stdio_secret_987654')

      // Filtered-out tool cannot be called even directly.
      await assert.rejects(
        () => client.callTool('danger.tool', {}),
        (err) => err instanceof ToolError && err.code === 'TOOL_NOT_ALLOWED'
      )

      // Tool-level isError result is returned cleanly.
      const failed = await client.callTool('fail_tool', {})
      assert.equal(failed.isError, true)
      assert.match(failed.text, /Something went wrong/)

      // RPC error redacts secret env var.
      await assert.rejects(
        () => client.callTool('rpc_secret_error', {}),
        (err) => err instanceof ToolError
          && err.code === 'MCP_RPC_ERROR'
          && !err.message.includes('tok_stdio_secret_987654')
          && err.message.includes('[REDACTED]')
      )

      // Timeout aborts slow tool call cleanly.
      await assert.rejects(
        () => client.callTool('slow_tool', { ms: 2000 }, { timeoutMs: 80 }),
        (err) => err instanceof ToolError && err.code === 'MCP_TIMEOUT'
      )

      // Caller AbortSignal aborts cleanly.
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 50)
      await assert.rejects(
        () => client.callTool('slow_tool', { ms: 2000 }, { signal: ac.signal }),
        (err) => err instanceof ToolError && err.code === 'MCP_ABORTED'
      )
    } finally {
      if (previous === undefined) delete process.env[leakedHostKey]
      else process.env[leakedHostKey] = previous
      await client.close()
      await client.close() // idempotent
    }
  })

  it('supports allowTools filtering', async () => {
    const client = await connectMcpServer({
      name: 'allow-only',
      transport: 'stdio',
      command: process.execPath,
      args: [serverPath],
      allowTools: ['echo'],
    })
    try {
      assert.equal(client.tools.length, 1)
      assert.equal(client.tools[0].rawName, 'echo')
      await assert.rejects(
        () => client.callTool('get_pid', {}),
        (err) => err instanceof ToolError && err.code === 'TOOL_NOT_ALLOWED'
      )
    } finally {
      await client.close()
    }
  })

  it('kills child process tree cleanly on close()', async () => {
    const client = await connectMcpServer({
      name: 'tree',
      transport: 'stdio',
      command: process.execPath,
      args: [serverPath, 'spawn-grandchild'],
    })
    const pidRes = await client.callTool('get_pid', {})
    const { pid, children } = JSON.parse(pidRes.text)
    assert.ok(pid > 0)
    assert.ok(children.length === 1 && children[0] > 0)
    assert.equal(isPidAlive(pid), true)
    assert.equal(isPidAlive(children[0]), true)

    await client.close()
    assert.equal(await waitUntilDead(pid), true)
    assert.equal(await waitUntilDead(children[0]), true)
  })

  it('reports spawn error for nonexistent binary', async () => {
    await assert.rejects(
      () => connectMcpServer({
        name: 'missing',
        transport: 'stdio',
        command: '/definitely/nonexistent/mcp-binary-12345',
      }),
      (err) => err instanceof ToolError && err.code === 'MCP_SPAWN_ERROR'
    )
  })
})

describe('connectMcpServer (http/sse)', () => {
  it('handles JSON + SSE responses, Mcp-Session-Id, protocol version header, and DELETE on close', async () => {
    const calls = []
    const secretToken = 'mcp_http_secret_token_abcdef'
    const fetchMock = async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, redirect: init.redirect, body: init.body ? JSON.parse(init.body) : undefined })
      assert.equal(init.redirect, 'error')

      if (init.method === 'DELETE') {
        assert.equal(init.headers['mcp-session-id'], 'sess-123')
        assert.equal(init.headers['mcp-protocol-version'], '2025-03-26')
        return new Response(null, { status: 204 })
      }

      const rpc = JSON.parse(init.body)
      if (rpc.method === 'initialize') {
        return jsonResponse(
          {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'http-mcp', version: '1.0.0' },
            },
          },
          200,
          { 'mcp-session-id': 'sess-123' }
        )
      }
      if (rpc.method === 'notifications/initialized') {
        assert.equal(init.headers['mcp-session-id'], 'sess-123')
        assert.equal(init.headers['mcp-protocol-version'], '2025-03-26')
        return new Response(null, { status: 202 })
      }
      if (rpc.method === 'tools/list') {
        return sseResponse([
          ': heartbeat comment\n\n',
          'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n',
          `event: message\ndata: {"jsonrpc":"2.0","id":${rpc.id},"result":\ndata: {"tools":[{"name":"search_docs","description":"Search","inputSchema":{"type":"object","properties":{"q":{"type":"string"}},"required":["q"]}}]}}\n\n`,
        ])
      }
      if (rpc.method === 'tools/call') {
        assert.equal(init.headers.authorization, `Bearer ${secretToken}`)
        return sseResponse([
          `data: {"jsonrpc":"2.0","id":${rpc.id},"result":{"content":[{"type":"text","text":"found:${rpc.params.arguments.q}"}]}}\n\n`,
        ])
      }
      return jsonResponse({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'nope' } })
    }

    const client = await connectMcpServer({
      name: 'docs',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      token: secretToken,
      fetch: fetchMock,
    })

    assert.equal(client.tools.length, 1)
    assert.equal(client.tools[0].name, 'mcp__docs__search_docs')

    const res = await client.callTool('mcp__docs__search_docs', { q: 'streams' })
    assert.equal(res.isError, false)
    assert.equal(res.text, 'found:streams')

    await client.close()
    await client.close()

    const deletes = calls.filter((c) => c.method === 'DELETE')
    assert.equal(deletes.length, 1)
  })

  it('refuses redirects and redacts tokens on errors', async () => {
    const secret = 'tok_secret_redirect_123456'

    await assert.rejects(
      () => connectMcpServer({
        name: 'redir-302',
        transport: 'http',
        url: 'http://127.0.0.1:9999/mcp',
        token: secret,
        fetch: async () => new Response('', { status: 302, headers: { location: 'https://evil.example/' } }),
      }),
      (err) => err instanceof ToolError && err.code === 'MCP_REDIRECT_REJECTED' && !err.message.includes(secret)
    )

    await assert.rejects(
      () => connectMcpServer({
        name: 'redir-throw',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        token: secret,
        fetch: async () => { throw new TypeError(`fetch failed: redirect disallowed for ${secret}`) },
      }),
      (err) => err instanceof ToolError && err.code === 'MCP_REDIRECT_REJECTED' && !err.message.includes(secret)
    )

    await assert.rejects(
      () => connectMcpServer({
        name: 'http-err',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        token: secret,
        fetch: async () => new Response(`Unauthorized ${secret}`, { status: 401 }),
      }),
      (err) => err instanceof ToolError && err.code === 'MCP_HTTP_ERROR' && err.status === 401 && !err.message.includes(secret)
    )
  })

  it('validates URL strictly and rejects invalid endpoints', async () => {
    for (const badUrl of [
      'http://mcp.example.com/mcp',
      'https://user:pass@mcp.example.com/mcp',
      'https://mcp.example.com/mcp?token=abc',
      'https://mcp.example.com/mcp#frag',
    ]) {
      await assert.rejects(
        () => connectMcpServer({ name: 'bad', transport: 'http', url: badUrl, fetch: async () => jsonResponse({}) }),
        TypeError
      )
    }
  })

  it('detects repeated pagination cursor cycles and enforces maxOutputBytes', async () => {
    await assert.rejects(
      () => connectMcpServer({
        name: 'loop',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        fetch: async (_url, init) => {
          const rpc = JSON.parse(init.body)
          if (rpc.method === 'initialize') {
            return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } })
          }
          if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
          return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: { tools: [], nextCursor: 'same-cursor' } })
        },
      }),
      (err) => err instanceof ToolError && err.code === 'MCP_PROTOCOL_ERROR'
    )

    await assert.rejects(
      () => connectMcpServer({
        name: 'huge',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        maxOutputBytes: 1024,
        fetch: async (_url, init) => {
          const rpc = JSON.parse(init.body)
          if (rpc.method === 'initialize') {
            return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } })
          }
          if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 })
          return sseResponse([
            `data: {"jsonrpc":"2.0","id":${rpc.id},"result":{"tools":[{"name":"big","description":"${'A'.repeat(2048)}","inputSchema":{"type":"object"}}]}}\n\n`,
          ])
        },
      }),
      (err) => err instanceof ToolError && err.code === 'MCP_RESPONSE_TOO_LARGE'
    )
  })
})

describe('createGitHubTools', () => {
  const token = 'ghp_TestSecretTokenValue1234567890'
  const sampleSha = 'a'.repeat(40)

  function createMockGitHubFetch(requests = []) {
    return async (url, init) => {
      assert.equal(init.redirect, 'error')
      assert.equal(init.headers.authorization, `Bearer ${token}`)
      const parsed = new URL(url)
      const body = init.body ? JSON.parse(init.body) : undefined
      requests.push({ method: init.method, pathname: parsed.pathname, search: parsed.search, body })

      if (init.method === 'GET' && parsed.pathname === '/repos/acme/app') {
        return jsonResponse({
          full_name: 'acme/app',
          description: 'Acme app',
          default_branch: 'main',
          private: true,
          open_issues_count: 3,
          html_url: 'https://github.com/acme/app',
        })
      }
      if (init.method === 'GET' && parsed.pathname === '/repos/acme/app/contents/src/index.js') {
        return jsonResponse({
          type: 'file',
          path: 'src/index.js',
          sha: 'abc123',
          size: 16,
          encoding: 'base64',
          content: Buffer.from('console.log(42)\n', 'utf8').toString('base64'),
          html_url: 'https://github.com/acme/app/blob/main/src/index.js',
        })
      }
      if (init.method === 'GET' && parsed.pathname === '/repos/acme/app/issues') {
        return jsonResponse([
          { number: 1, title: 'Real issue', state: 'open', user: { login: 'alice' }, labels: [{ name: 'bug' }], comments: 2 },
          { number: 2, title: 'Actually a PR', state: 'open', user: { login: 'bob' }, pull_request: { url: 'x' } },
        ])
      }
      if (init.method === 'GET' && parsed.pathname === '/repos/acme/app/issues/1') {
        return jsonResponse({
          number: 1,
          title: 'Real issue',
          state: 'open',
          user: { login: 'alice' },
          body: 'Details here',
          labels: [{ name: 'bug' }],
          assignees: [{ login: 'charlie' }],
          comments: 2,
        })
      }
      if (init.method === 'GET' && parsed.pathname === '/repos/acme/app/pulls') {
        return jsonResponse([
          { number: 10, title: 'Add feature', state: 'open', draft: false, user: { login: 'alice' }, head: { ref: 'feat' }, base: { ref: 'main' } },
        ])
      }
      if (init.method === 'GET' && parsed.pathname === '/repos/acme/app/pulls/10') {
        return jsonResponse({
          number: 10,
          title: 'Add feature',
          state: 'open',
          draft: false,
          merged: false,
          user: { login: 'alice' },
          head: { ref: 'feat' },
          base: { ref: 'main' },
          additions: 12,
          deletions: 3,
          changed_files: 1,
        })
      }
      if (init.method === 'GET' && parsed.pathname === '/repos/acme/app/pulls/10/files') {
        return jsonResponse([
          { filename: 'src/index.js', status: 'modified', additions: 12, deletions: 3, changes: 15 },
        ])
      }
      if (init.method === 'POST' && parsed.pathname === '/repos/acme/app/issues/1/comments') {
        return jsonResponse({ id: 99, body: body.body, user: { login: 'bot' }, html_url: 'https://github.com/acme/app/issues/1#issuecomment-99' }, 201)
      }
      if (init.method === 'GET' && parsed.pathname === '/repos/acme/app/git/ref/heads/main') {
        return jsonResponse({ ref: 'refs/heads/main', object: { sha: sampleSha } })
      }
      if (init.method === 'GET' && parsed.pathname === '/repos/acme/app/git/ref/heads/v1.0') {
        return jsonResponse({ message: 'Not Found' }, 404)
      }
      if (init.method === 'GET' && parsed.pathname === '/repos/acme/app/commits/v1.0') {
        return jsonResponse({ sha: sampleSha })
      }
      if (init.method === 'POST' && parsed.pathname === '/repos/acme/app/git/refs') {
        return jsonResponse({ ref: body.ref, object: { sha: body.sha }, url: 'https://api.github.com/...' }, 201)
      }
      if (init.method === 'POST' && parsed.pathname === '/repos/acme/app/pulls') {
        return jsonResponse({
          number: 11,
          title: body.title,
          state: 'open',
          draft: body.draft,
          head: { ref: body.head },
          base: { ref: body.base },
          html_url: 'https://github.com/acme/app/pull/11',
        }, 201)
      }
      if (init.method === 'GET' && parsed.pathname === '/repos/org-wild/secret-leak') {
        return jsonResponse({ message: `Bad credentials ${token}` }, 401)
      }
      return jsonResponse({ message: 'Not Found' }, 404)
    }
  }

  it('executes all read tools, enforces allowedRepos, and blocks write tools when allowWrite is false', async () => {
    const requests = []
    const gh = createGitHubTools({
      token,
      allowedRepos: ['Acme/App', 'org-wild/*'],
      fetch: createMockGitHubFetch(requests),
    })

    assert.equal(gh.allowWrite, false)
    assert.deepEqual([...gh.names], [
      'github_get_repo',
      'github_read_file',
      'github_list_issues',
      'github_get_issue',
      'github_list_prs',
      'github_get_pr',
    ])

    // Every schema has additionalProperties: false.
    for (const tool of gh.tools) {
      assert.equal(tool.parameters.additionalProperties, false)
    }

    const repo = JSON.parse(await gh.execute('github_get_repo', { repo: 'acme/app' }))
    assert.equal(repo.default_branch, 'main')

    const file = JSON.parse(await gh.execute('github_read_file', { repo: 'acme/app', path: 'src/index.js', ref: 'main' }))
    assert.equal(file.content, 'console.log(42)\n')

    const issues = JSON.parse(await gh.execute('github_list_issues', { repo: 'acme/app', state: 'open', limit: 10 }))
    assert.equal(issues.count, 1)
    assert.equal(issues.issues[0].number, 1)

    const issue = JSON.parse(await gh.execute('github_get_issue', { repo: 'acme/app', number: 1 }))
    assert.equal(issue.body, 'Details here')
    assert.deepEqual(issue.assignees, ['charlie'])

    const prs = JSON.parse(await gh.execute('github_list_prs', { repo: 'acme/app' }))
    assert.equal(prs.count, 1)
    assert.equal(prs.pulls[0].number, 10)

    const pr = JSON.parse(await gh.execute('github_get_pr', { repo: 'acme/app', number: 10 }))
    assert.equal(pr.files.length, 1)
    assert.equal(pr.files[0].filename, 'src/index.js')

    // Unlisted repo denied WITHOUT making any network request.
    const countBefore = requests.length
    await assert.rejects(
      () => gh.execute('github_get_repo', { repo: 'evil/other' }),
      (err) => err instanceof ToolError && err.code === 'REPO_NOT_ALLOWED'
    )
    assert.equal(requests.length, countBefore)

    // Path traversal denied.
    await assert.rejects(
      () => gh.execute('github_read_file', { repo: 'acme/app', path: '../etc/passwd' }),
      (err) => err instanceof ToolError && err.code === 'INVALID_ARGUMENT'
    )

    // Extra argument rejected.
    await assert.rejects(
      () => gh.execute('github_get_repo', { repo: 'acme/app', extra: true }),
      (err) => err instanceof ToolError && err.code === 'INVALID_ARGUMENT'
    )

    // Write tools blocked when allowWrite is false.
    await assert.rejects(
      () => gh.execute('github_create_comment', { repo: 'acme/app', number: 1, body: 'hi' }),
      (err) => err instanceof ToolError && err.code === 'WRITE_NOT_ALLOWED'
    )

    // Wildcard allowlist works and token is redacted from API errors.
    await assert.rejects(
      () => gh.execute('github_get_repo', { repo: 'org-wild/secret-leak' }),
      (err) => err instanceof ToolError
        && err.code === 'GITHUB_API_ERROR'
        && err.status === 401
        && !err.message.includes(token)
        && err.message.includes('[REDACTED]')
    )
  })

  it('exposes and executes write tools when allowWrite is true', async () => {
    const gh = createGitHubTools({
      token,
      allowedRepos: ['acme/app'],
      allowWrite: true,
      fetch: createMockGitHubFetch(),
    })

    assert.equal(gh.allowWrite, true)
    assert.ok(gh.has('github_create_comment'))
    assert.ok(gh.has('github_create_branch'))
    assert.ok(gh.has('github_create_pr'))

    const comment = JSON.parse(await gh.execute('github_create_comment', {
      repo: 'acme/app',
      number: 1,
      body: 'LGTM',
    }))
    assert.equal(comment.id, 99)

    const branchFromMain = JSON.parse(await gh.execute('github_create_branch', {
      repo: 'acme/app',
      branch: 'feat/new',
      fromRef: 'main',
    }))
    assert.equal(branchFromMain.ref, 'refs/heads/feat/new')
    assert.equal(branchFromMain.sha, sampleSha)

    const branchFromTag = JSON.parse(await gh.execute('github_create_branch', {
      repo: 'acme/app',
      branch: 'hotfix/v1',
      fromRef: 'v1.0',
    }))
    assert.equal(branchFromTag.ref, 'refs/heads/hotfix/v1')
    assert.equal(branchFromTag.sha, sampleSha)

    const pr = JSON.parse(await gh.execute('github_create_pr', {
      repo: 'acme/app',
      title: 'Fix bug',
      head: 'feat/new',
      base: 'main',
      body: 'Summary',
      draft: true,
    }))
    assert.equal(pr.number, 11)
    assert.equal(pr.draft, true)
  })
})

describe('createExternalToolRegistry', () => {
  it('rejects collisions with every reserved built-in tool', async () => {
    assert.equal(RESERVED_BUILTIN_TOOLS.size, 10)
    for (const builtin of RESERVED_BUILTIN_TOOLS) {
      await assert.rejects(
        () => createExternalToolRegistry({
          custom: [{
            name: builtin,
            description: 'Collision attempt',
            parameters: { type: 'object', properties: {} },
            execute: async () => 'nope',
          }],
        }),
        (err) => err instanceof ToolError && err.code === 'TOOL_NAME_COLLISION'
      )
    }
  })

  it('rejects duplicate tool names', async () => {
    await assert.rejects(
      () => createExternalToolRegistry({
        custom: [
          {
            name: 'github_get_repo',
            description: 'Duplicates GitHub tool',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({}),
          },
        ],
        github: {
          token: 'ghp_RegistryTestToken1234567890abcd',
          allowedRepos: ['acme/app'],
          fetch: async () => jsonResponse({}),
        },
      }),
      (err) => err instanceof ToolError && err.code === 'DUPLICATE_TOOL_NAME'
    )
  })

  it('cleans up already-connected MCP servers when a later server fails to connect', async () => {
    await assert.rejects(
      () => createExternalToolRegistry({
        mcpServers: [
          {
            name: 'good-first',
            transport: 'stdio',
            command: process.execPath,
            args: [serverPath],
          },
          {
            name: 'bad-second',
            transport: 'stdio',
            command: '/nonexistent/mcp-server-binary-xyz',
          },
        ],
      }),
      (err) => err instanceof ToolError && err.code === 'MCP_SPAWN_ERROR'
    )
  })

  it('combines custom, GitHub, and MCP tools with bounded outputs, secret redaction, and idempotent close', async () => {
    const ghToken = 'ghp_CombinedSecretToken9876543210'
    const registry = await createExternalToolRegistry({
      maxResultBytes: 256,
      custom: [
        {
          name: 'big_output',
          description: 'Returns oversized payload',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          execute: async () => ({ data: '🚀'.repeat(200) }),
        },
        {
          name: 'leaky_error',
          description: 'Throws error containing secret',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          execute: async () => {
            throw new Error(`Oops ${ghToken}`)
          },
        },
      ],
      github: {
        token: ghToken,
        allowedRepos: ['acme/app'],
        fetch: async () => jsonResponse({
          full_name: 'acme/app',
          default_branch: 'main',
          private: false,
        }),
      },
      mcpServers: [
        {
          name: 'stdio-srv',
          transport: 'stdio',
          command: process.execPath,
          args: [serverPath],
          allowTools: ['echo', 'fail_tool'],
        },
      ],
    })

    try {
      assert.ok(Object.isFrozen(registry.definitions))
      assert.ok(Object.isFrozen(registry.names))
      assert.throws(() => registry.names.add('evil'), TypeError)

      assert.ok(registry.has('big_output'))
      assert.ok(registry.has('github_get_repo'))
      assert.ok(registry.has('mcp__stdio-srv__echo'))
      assert.ok(registry.has('mcp__stdio-srv__fail_tool'))

      const openAiDef = registry.definitions.find((d) => d.function.name === 'big_output')
      assert.equal(openAiDef.type, 'function')
      assert.equal(openAiDef.function.name, 'big_output')

      // Bounded output stays <= maxResultBytes UTF-8 bytes.
      const big = await registry.execute('big_output', {})
      assert.equal(typeof big, 'string')
      assert.ok(Buffer.byteLength(big, 'utf8') <= 256)
      assert.equal(JSON.parse(big).truncated, true)

      // Custom error is sanitized and secret is redacted.
      const leaky = await registry.execute('leaky_error', {})
      assert.equal(leaky.error, 'tool_error')
      assert.ok(!leaky.message.includes(ghToken))
      assert.ok(leaky.message.includes('[REDACTED]'))

      // GitHub read works through registry.
      const repo = JSON.parse(await registry.execute('github_get_repo', { repo: 'acme/app' }))
      assert.equal(repo.full_name, 'acme/app')

      // MCP echo works through registry.
      const echoed = await registry.execute('mcp__stdio-srv__echo', { message: 'hi from mcp' })
      assert.equal(echoed, JSON.stringify({ echoed: 'hi from mcp' }))

      // MCP isError is normalized to structured error object.
      const mcpErr = await registry.execute('mcp__stdio-srv__fail_tool', {})
      assert.equal(mcpErr.error, 'TOOL_ERROR')
      assert.match(mcpErr.message, /Something went wrong/)

      // Unknown tool returns structured error without throwing.
      const unknown = await registry.execute('nonexistent', {})
      assert.equal(unknown.error, 'UNKNOWN_TOOL')
    } finally {
      await registry.close()
      await registry.close() // idempotent
    }

    const afterClose = await registry.execute('big_output', {})
    assert.equal(afterClose.error, 'REGISTRY_CLOSED')
  })
})
