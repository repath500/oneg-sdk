import assert from "node:assert/strict";
import { test } from "node:test";

import { createModalSandboxDriver } from "./modal.mjs";
import { createGuest, createMockServer, rejectsWith, seedRows, testDriverContract } from "./remote.mock.mjs";

const TOKEN_ID = "wk-token-id-1234567890";
const TOKEN_SECRET = "ws-token-secret-1234567890";
const SECRETS = [TOKEN_ID, TOKEN_SECRET];

function createMockGateway(guest, { created = {}, checkAuth = true } = {}) {
  const rows = seedRows();
  let count = 0;
  const server = createMockServer((call) => {
    if (checkAuth) {
      assert.equal(call.headers["Modal-Key"], TOKEN_ID);
      assert.equal(call.headers["Modal-Secret"], TOKEN_SECRET);
    }
    const { method, body } = call;
    const [id, action] = call.path.split("/v1/sandboxes")[1].split("/").slice(1);
    if (!id && method === "POST") {
      const sandboxId = `sb-${++count}`;
      rows.set(sandboxId, { runId: body.tags.oneg_run_id, createdAt: new Date().toISOString() });
      return { sandbox_id: sandboxId, block_network: true, ...created };
    }
    if (!id) {
      const runId = call.query.oneg_run_id;
      return {
        sandboxes: [...rows]
          .filter(([, row]) => !runId || row.runId === runId)
          .map(([sandboxId, row]) => ({
            sandbox_id: sandboxId,
            state: "running",
            created_at: row.createdAt,
            tags: row.runId ? { oneg_run_id: row.runId } : {},
          })),
      };
    }
    if (action === "exec") {
      const { exitCode, stdout, stderr } = guest.exec(body.command, body.stdin);
      return { returncode: exitCode, stdout, stderr };
    }
    if (method === "DELETE" && rows.delete(id)) {
      server.destroyed.push(id);
      return {};
    }
    return undefined;
  });
  return server;
}

const credentials = { tokenId: TOKEN_ID, tokenSecret: TOKEN_SECRET, baseUrl: "https://oneg--gateway.modal.run/api/" };

function setup(guest, serverOptions, driverOptions) {
  const server = createMockGateway(guest, serverOptions);
  const driver = createModalSandboxDriver({
    credentials,
    fetch: server.fetch,
    sleep: async () => {},
    workspaceBaseDir: guest.baseDir,
    ...driverOptions,
  });
  return { server, driver };
}

testDriverContract("modal gateway", setup);

/** Feeds transport requests to the same mock, minus the credentials a transport never sees. */
testDriverContract("modal transport", (guest) => {
  const server = createMockGateway(guest, { checkAuth: false });
  const transport = async (request) => {
    assert.deepEqual(Object.keys(request).sort(), ["body", "method", "path", "query", "signal"]);
    const query = new URLSearchParams(request.query);
    const response = await server.fetch(`https://mock.test${request.path}?${query}`, {
      method: request.method,
      headers: request.body ? { "Content-Type": "application/json" } : {},
      body: request.body && JSON.stringify(request.body),
      redirect: "error",
      signal: request.signal,
    });
    return { status: response.status, body: await response.json() };
  };
  const driver = createModalSandboxDriver({
    credentials: { tokenId: TOKEN_ID, tokenSecret: TOKEN_SECRET },
    transport,
    sleep: async () => {},
    workspaceBaseDir: guest.baseDir,
  });
  return { server, driver };
});

test("modal: create request blocks the network and sets resources", async () => {
  const guest = createGuest();
  try {
    const { server, driver } = setup(guest, {}, { cpu: 0.5, memoryMB: 1024, image: "node:22-slim" });
    await driver.create({ runId: "run_1", timeoutMs: 90_500 });
    const [create] = server.calls;
    assert.equal(create.origin + create.path, "https://oneg--gateway.modal.run/api/v1/sandboxes");
    assert.deepEqual(create.body, {
      image: "node:22-slim",
      cpu: 0.5,
      memory: 1024,
      timeout: 91,
      block_network: true,
      tags: { oneg_run_id: "run_1" },
    });
  } finally {
    guest.dispose();
  }
});

test("modal: an unconfirmed network block fails closed", async () => {
  const guest = createGuest();
  try {
    for (const block_network of [false, undefined]) {
      const { server, driver } = setup(guest, { created: { block_network } });
      await rejectsWith(driver.create({ runId: "run_1" }), "POLICY_NOT_ENFORCED");
      assert.deepEqual(server.destroyed, ["sb-1"]);
    }
    const { server, driver } = setup(guest);
    server.failNext(() => true, 403, { error: `denied ${TOKEN_ID}:${TOKEN_SECRET}` });
    await rejectsWith(driver.create({ runId: "run_1" }), "AUTH_ERROR", SECRETS);
  } finally {
    guest.dispose();
  }
});

test("modal: a transport that ignores the abort signal cannot hang the driver", async () => {
  const controller = new AbortController();
  const driver = createModalSandboxDriver({
    credentials: { tokenId: TOKEN_ID, tokenSecret: TOKEN_SECRET },
    transport: () => new Promise(() => {}),
  });
  const pending = driver.create({ runId: "run_1", signal: controller.signal });
  controller.abort();
  await rejectsWith(pending, "ABORTED");
});

test("modal: rejects invalid configuration", () => {
  const code = (options) => {
    try {
      createModalSandboxDriver({ credentials, ...options });
    } catch (err) {
      for (const secret of SECRETS) assert.ok(!err.message.includes(secret));
      return err.code;
    }
    return "ok";
  };
  const withUrl = (baseUrl) => code({ credentials: { ...credentials, baseUrl } });
  assert.equal(code({}), "ok");
  assert.equal(withUrl("http://127.0.0.1:8080"), "ok");
  assert.equal(withUrl("http://[::1]:8080"), "ok");
  assert.equal(withUrl("http://gateway.example.com"), "INVALID_CREDENTIALS");
  assert.equal(withUrl("http://localhost.evil.com"), "INVALID_CREDENTIALS");
  assert.equal(withUrl("ftp://gateway.example.com"), "INVALID_CREDENTIALS");
  assert.equal(withUrl("https://user:pw@gateway.example.com"), "INVALID_CREDENTIALS");
  assert.equal(withUrl(undefined), "INVALID_CREDENTIALS");
  assert.equal(code({ credentials: { tokenId: TOKEN_ID } }), "INVALID_CREDENTIALS");
  assert.equal(code({ block_network: false }), "POLICY_VIOLATION");
  assert.equal(code({ networkPolicy: "allow-all" }), "POLICY_VIOLATION");
  assert.equal(code({ cpu: 0 }), "INVALID_CONFIG");
  assert.equal(code({ memoryMB: 64 }), "INVALID_ARGUMENT");
  assert.equal(code({ transport: "nope" }), "INVALID_CONFIG");
});
