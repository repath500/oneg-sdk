import assert from "node:assert/strict";
import { test } from "node:test";

import { createFlySandboxDriver } from "./fly.mjs";
import { createGuest, createMockServer, rejectsWith, seedRows, testDriverContract } from "./remote.mock.mjs";

const SECRET = "FlyV1 fm2_secret_token_1234567890";
const APP = "/v1/apps/oneg-test";

function createMockFly(guest, { policies = null, created = {}, state = "started" } = {}) {
  const rows = seedRows();
  let count = 0;
  const server = createMockServer((call) => {
    assert.equal(call.headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(call.origin, "https://api.machines.dev");
    const { method, body } = call;
    const route = `${method} ${call.path.slice(APP.length)}`;
    if (route === "GET /network_policies/") return Response.json(policies);
    if (route === "POST /network_policies") return { id: "pol_1" };
    if (route === "POST /machines") {
      const id = `m${++count}`;
      rows.set(id, { runId: body.config.metadata.oneg_run_id, createdAt: new Date().toISOString() });
      return { id, state: "created", config: body.config, ...created };
    }
    if (route === "GET /machines") {
      const runId = call.query["metadata.oneg_run_id"];
      return [...rows]
        .filter(([, row]) => !runId || row.runId === runId)
        .map(([id, row]) => ({
          id,
          state: "started",
          created_at: row.createdAt,
          config: { metadata: row.runId ? { oneg_run_id: row.runId } : {} },
        }));
    }
    const [, , id, action] = call.path.slice(APP.length).split("/");
    if (action === "wait") return { ok: true };
    if (action === "exec") {
      assert.ok(Array.isArray(body.command));
      const { exitCode, stdout, stderr } = guest.exec(body.command, body.stdin);
      // Zero values left out, as a Go server may do.
      return { ...(exitCode ? { exit_code: exitCode } : {}), ...(stdout ? { stdout } : {}), stderr };
    }
    if (method === "GET") return { id, state };
    if (method === "DELETE") {
      assert.equal(call.query.force, "true");
      if (!rows.delete(id)) return undefined;
      server.destroyed.push(id);
      return { ok: true };
    }
    return undefined;
  });
  return server;
}

function setup(guest, serverOptions, driverOptions) {
  const server = createMockFly(guest, serverOptions);
  const driver = createFlySandboxDriver({
    credentials: { apiToken: SECRET, appName: "oneg-test" },
    fetch: server.fetch,
    sleep: async () => {},
    workspaceBaseDir: guest.baseDir,
    ...driverOptions,
  });
  return { server, driver };
}

testDriverContract("fly", setup);

const isPolicyCall = (call) => call.path.includes("/network_policies");

test("fly: reapplies the app network policy before each private machine", async () => {
  const guest = createGuest();
  try {
    const { server, driver } = setup(guest, { policies: [{ id: "pol_old", name: "oneg-deny-network" }] }, {
      cpuKind: "performance",
      cpus: 2,
      memoryMB: 4096,
      region: "iad",
      image: "registry.fly.io/oneg:latest",
      readyTimeoutMs: 30_000,
    });
    await driver.create({ runId: "run_1", timeoutMs: 60_000 });
    await driver.create({ runId: "run_2" });

    const policyCalls = server.calls.filter(isPolicyCall);
    assert.deepEqual(policyCalls.map((call) => call.method), ["GET", "POST", "GET", "POST"]);
    assert.deepEqual(policyCalls[1].body, policyCalls[3].body);
    const ports = [{ protocol: "tcp", port: 9 }];
    assert.deepEqual(policyCalls[1].body, {
      id: "pol_old",
      name: "oneg-deny-network",
      selector: { metadata: { oneg_managed: "true" } },
      rules: [
        { action: "allow", direction: "egress", ports },
        { action: "allow", direction: "ingress", ports },
      ],
    });
    const create = server.calls.find((call) => call.method === "POST" && call.path === `${APP}/machines`);
    assert.ok(server.calls.indexOf(create) > server.calls.indexOf(policyCalls[1]));
    assert.deepEqual(create.body, {
      region: "iad",
      config: {
        image: "registry.fly.io/oneg:latest",
        guest: { cpu_kind: "performance", cpus: 2, memory_mb: 4096 },
        init: { exec: ["/bin/sleep", "90"] },
        env: {},
        services: [],
        auto_destroy: true,
        restart: { policy: "no" },
        metadata: { oneg_run_id: "run_1", oneg_managed: "true" },
      },
    });
  } finally {
    guest.dispose();
  }
});

test("fly: no machine is created when the network policy cannot be installed", async () => {
  const guest = createGuest();
  try {
    const { server, driver } = setup(guest);
    server.failNext(isPolicyCall, 403);
    await rejectsWith(driver.create({ runId: "run_1" }), "POLICY_NOT_ENFORCED", [SECRET]);
    assert.ok(server.calls.every(isPolicyCall));

    const open = setup(guest, {}, { enforceNetworkPolicy: false });
    await open.driver.create({ runId: "run_1" });
    assert.ok(!open.server.calls.some(isPolicyCall));
  } finally {
    guest.dispose();
  }
});

test("fly: a wait timeout falls back to the machine state", async () => {
  const guest = createGuest();
  const isWait = (call) => call.path.endsWith("/wait");
  try {
    const slow = setup(guest);
    slow.server.failNext(isWait, 408);
    await slow.driver.create({ runId: "run_1" });

    const failed = setup(guest, { state: "failed" });
    failed.server.failNext(isWait, 408);
    await rejectsWith(failed.driver.create({ runId: "run_1" }), "CREATE_FAILED");
    assert.deepEqual(failed.server.destroyed, ["m1"]);

    const exposed = setup(guest, { created: { config: { services: [{ internal_port: 80 }] } } });
    await rejectsWith(exposed.driver.create({ runId: "run_1" }), "POLICY_NOT_ENFORCED");
    assert.deepEqual(exposed.server.destroyed, ["m1"]);
  } finally {
    guest.dispose();
  }
});

test("fly: exec errors are mapped and redacted, and commands are not retried", async () => {
  const guest = createGuest();
  const isExec = (call) => call.path.endsWith("/exec");
  try {
    const { server, driver } = setup(guest);
    const sandbox = await driver.create({ runId: "run_1" });
    const before = server.calls.length;
    server.failNext(isExec, 500, { error: `boom ${SECRET} fm2_secret_token_1234567890` });
    await rejectsWith(sandbox.run({ cmd: "true" }), "RUN_FAILED", ["fm2_secret_token_1234567890"]);
    assert.equal(server.calls.length, before + 1);

    server.failNext(isExec, 413, { error: "too big", status: "exec_output_too_large" });
    await rejectsWith(sandbox.run({ cmd: "true" }), "RESPONSE_TOO_LARGE");
  } finally {
    guest.dispose();
  }
});

test("fly: rejects invalid configuration", () => {
  const credentials = { apiToken: SECRET, appName: "oneg-test" };
  const code = (options) => {
    try {
      createFlySandboxDriver({ credentials, ...options });
    } catch (err) {
      assert.ok(!err.message.includes("fm2_secret"));
      return err.code;
    }
    return "ok";
  };
  assert.equal(code({}), "ok");
  assert.equal(code({ cpus: 3 }), "INVALID_CONFIG");
  assert.equal(code({ cpus: 1, memoryMB: 4096 }), "INVALID_CONFIG");
  assert.equal(code({ cpus: 1, memoryMB: 300 }), "INVALID_CONFIG");
  assert.equal(code({ cpuKind: "performance", cpus: 1, memoryMB: 512 }), "INVALID_CONFIG");
  assert.equal(code({ cpuKind: "turbo" }), "INVALID_CONFIG");
  assert.equal(code({ region: "iad; rm" }), "INVALID_CONFIG");
  assert.equal(code({ limits: { maxCommandTimeoutMs: 900_000 } }), "INVALID_CONFIG");
  assert.equal(code({ services: [{ internal_port: 80 }] }), "POLICY_VIOLATION");
  assert.equal(code({ ports: [80] }), "POLICY_VIOLATION");
  assert.equal(code({ credentials: { apiToken: SECRET } }), "INVALID_CREDENTIALS");
  assert.equal(code({ credentials: { ...credentials, appName: "../other" } }), "INVALID_CREDENTIALS");
  assert.equal(code({ credentials: { ...credentials, baseUrl: "http://fly.example.com" } }), "INVALID_CREDENTIALS");
});
