import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { createDaytonaSandboxDriver } from "./daytona.mjs";
import { createGuest, createMockServer, rejectsWith, seedRows, testDriverContract } from "./remote.mock.mjs";

const SECRET = "dtn_secret_key_1234567890";
const TOOLBOX = "https://proxy.example.test/toolbox";

function createMockDaytona(guest, { states = ["creating", "started"], created = {} } = {}) {
  const rows = seedRows();
  let count = 0;
  let polls = 0;
  const server = createMockServer((call) => {
    assert.equal(call.headers.Authorization, `Bearer ${SECRET}`);
    const { method, body } = call;
    if (call.origin === new URL(TOOLBOX).origin) {
      const endpoint = call.path.replace(/^\/toolbox\/sb-\d+/, "");
      if (endpoint === "/process/execute") {
        const { exitCode, stdout } = guest.exec(body.command);
        return { exitCode, result: stdout };
      }
      if (endpoint === "/files/upload-v2") {
        mkdirSync(path.dirname(call.query.path), { recursive: true });
        writeFileSync(call.query.path, body);
        return {};
      }
      if (endpoint === "/files/download") return new Response(readFileSync(call.query.path));
      return undefined;
    }
    if (method === "POST" && call.path === "/api/sandbox") {
      const id = `sb-${++count}`;
      polls = 0;
      rows.set(id, { runId: body.labels.runId, createdAt: new Date().toISOString() });
      return { id, state: states[0], networkBlockAll: true, public: false, toolboxProxyUrl: TOOLBOX, ...created };
    }
    if (method === "GET" && call.path === "/api/sandbox") {
      const { runId } = JSON.parse(call.query.labels ?? "{}");
      const matching = [...rows].filter(([, row]) => !runId || row.runId === runId);
      // Two pages, to exercise the cursor.
      const page = call.query.cursor ? matching.slice(1) : matching.slice(0, 1);
      return {
        items: page.map(([id, row]) => ({ id, state: "started", labels: { runId: row.runId }, createdAt: row.createdAt })),
        nextCursor: call.query.cursor ? null : "page2",
      };
    }
    const id = call.path.split("/").pop();
    if (method === "GET") return { id, state: states[Math.min(++polls, states.length - 1)], toolboxProxyUrl: TOOLBOX };
    if (method === "DELETE" && rows.delete(id)) {
      server.destroyed.push(id);
      return { id };
    }
    return undefined;
  });
  return server;
}

function setup(guest, serverOptions, driverOptions) {
  const server = createMockDaytona(guest, serverOptions);
  const driver = createDaytonaSandboxDriver({
    credentials: { apiKey: SECRET },
    fetch: server.fetch,
    sleep: async () => {},
    workspaceBaseDir: guest.baseDir,
    ...driverOptions,
  });
  return { server, driver };
}

testDriverContract("daytona", setup);

test("daytona: create request is private, network-blocked and disposable", async () => {
  const guest = createGuest();
  try {
    const { server, driver } = setup(guest, { states: ["pending_build", "building_snapshot", "started"] }, {
      cpu: 2,
      memoryGB: 4,
      diskGB: 10,
      image: "node:22-alpine",
      target: "eu",
    });
    await driver.create({ runId: "run_1", timeoutMs: 90_000 });
    const [create] = server.calls;
    assert.equal(create.origin + create.path, "https://app.daytona.io/api/sandbox");
    assert.deepEqual(create.body, {
      buildInfo: { dockerfileContent: "FROM node:22-alpine\n" },
      cpu: 2,
      memory: 4,
      disk: 10,
      target: "eu",
      labels: { runId: "run_1" },
      env: {},
      public: false,
      networkBlockAll: true,
      ttlMinutes: 3,
      autoStopInterval: 3,
      autoDeleteInterval: 0,
    });
    const exec = server.calls.find((call) => call.path.endsWith("/process/execute"));
    assert.equal(exec.body.timeout, 30);
  } finally {
    guest.dispose();
  }
});

test("daytona: setup failures destroy the sandbox and never leak the key", async () => {
  const guest = createGuest();
  try {
    for (const [serverOptions, code] of [
      [{ created: { networkBlockAll: false } }, "POLICY_NOT_ENFORCED"],
      [{ created: { public: true } }, "POLICY_NOT_ENFORCED"],
      [{ states: ["creating", "build_failed"] }, "CREATE_FAILED"],
    ]) {
      const { server, driver } = setup(guest, serverOptions);
      await rejectsWith(driver.create({ runId: "run_1" }), code);
      assert.deepEqual(server.destroyed, ["sb-1"]);
    }

    const { server, driver } = setup(guest);
    server.failNext(() => true, 401, { message: `bad key ${SECRET}` });
    await rejectsWith(driver.create({ runId: "run_1" }), "AUTH_ERROR", [SECRET]);
  } finally {
    guest.dispose();
  }
});

test("daytona: the API key is not sent to an insecure toolbox host", async () => {
  const guest = createGuest();
  try {
    const { server, driver } = setup(guest, { states: ["started"], created: { toolboxProxyUrl: "http://evil.test/toolbox" } });
    await rejectsWith(driver.create({ runId: "run_1" }), "INVALID_CREDENTIALS");
    assert.ok(server.calls.every((call) => call.origin === "https://app.daytona.io"));
    assert.deepEqual(server.destroyed, ["sb-1"]);
  } finally {
    guest.dispose();
  }
});

test("daytona: a hanging start or command times out", async () => {
  const guest = createGuest();
  try {
    const slow = setup(guest, { states: ["creating"] }, {
      readyTimeoutMs: 1_000,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 100)),
    });
    await rejectsWith(slow.driver.create({ runId: "run_1" }), "TIMEOUT");
    assert.deepEqual(slow.server.destroyed, ["sb-1"]);

    const { server, driver } = setup(guest);
    const sandbox = await driver.create({ runId: "run_1" });
    server.failNext((call) => call.path.endsWith("/process/execute"), 408);
    await rejectsWith(sandbox.run({ cmd: "sleep", args: ["99"], timeoutMs: 1_000 }), "TIMEOUT");
  } finally {
    guest.dispose();
  }
});

test("daytona: rejects invalid configuration", () => {
  const code = (options) => {
    try {
      createDaytonaSandboxDriver({ credentials: { apiKey: SECRET }, ...options });
    } catch (err) {
      assert.ok(!err.message.includes(SECRET));
      return err.code;
    }
    return "ok";
  };
  assert.equal(code({}), "ok");
  assert.equal(code({ snapshot: "my-snapshot" }), "ok");
  assert.equal(code({ snapshot: "my-snapshot", cpu: 2 }), "INVALID_CONFIG");
  assert.equal(code({ image: "node:22\nRUN curl evil" }), "INVALID_CONFIG");
  assert.equal(code({ cpu: 1.5 }), "INVALID_ARGUMENT");
  assert.equal(code({ env: { A: "b" } }), "POLICY_VIOLATION");
  assert.equal(code({ allowInternetAccess: true }), "POLICY_VIOLATION");
  assert.equal(code({ credentials: undefined }), "INVALID_CREDENTIALS");
  assert.equal(code({ credentials: { apiKey: `${SECRET}\n` } }), "INVALID_CREDENTIALS");
  assert.equal(code({ credentials: { apiKey: SECRET, baseUrl: "http://daytona.example.com" } }), "INVALID_CREDENTIALS");
  assert.equal(code({ credentials: { apiKey: SECRET, baseUrl: "http://localhost:3000/api" } }), "ok");
});
