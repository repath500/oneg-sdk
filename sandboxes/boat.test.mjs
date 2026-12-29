import test from "node:test";
import assert from "node:assert/strict";
import { createBoatSandboxDriver } from "./boat.mjs";
import { SandboxDriverError } from "./common.mjs";

const SECRET = "boat_secret_test_token_1234567890";

function createMockBoatFetch({ states = ["creating", "ready"], rejectNetworkPolicy = false, reject = "api_key_action_forbidden", network = [{ mode: "deny", inbound: "boat-only", status: "enforced" }] } = {}) {
  const calls = [];
  const files = new Map();
  let stateIndex = 0;
  let deletedId = null;

  async function mockFetch(url, init = {}) {
    const u = new URL(String(url));
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: u.pathname, search: u.search, headers: init.headers, body });

    assert.equal(init.headers?.Authorization, `Bearer ${SECRET}`);
    assert.equal(init.redirect, "error");

    if (method === "POST" && u.pathname === "/api/v1/sandboxes") {
      if (rejectNetworkPolicy && body?.network) {
        return Response.json({ error: reject }, { status: 403 });
      }
      return Response.json({ ok: true, sandbox: { id: "bx_test_1", state: states[0], labels: body.labels } });
    }
    if (method === "GET" && u.pathname === "/api/v1/sandboxes/bx_test_1/network") {
      return Response.json({ ok: true, network: network.length > 1 ? network.shift() : network[0] });
    }
    if (method === "GET" && u.pathname === "/api/v1/sandboxes/bx_test_1") {
      const next = states[Math.min(++stateIndex, states.length - 1)];
      return Response.json({ ok: true, sandbox: { id: "bx_test_1", state: next } });
    }
    if (method === "GET" && u.pathname === "/api/v1/sandboxes") {
      return Response.json({
        ok: true,
        sandboxes: [
          { id: "bx_old", state: "ready", labels: { runId: "run_old", onegManaged: "true" }, createdAt: new Date(Date.now() - 7_200_000).toISOString() },
          { id: "bx_unrelated", state: "ready", labels: { runId: "run_old" }, createdAt: new Date(Date.now() - 7_200_000).toISOString() },
          { id: "bx_other", state: "ready", labels: {}, createdAt: new Date(Date.now() - 7_200_000).toISOString() },
        ],
      });
    }
    if (method === "PUT" && u.pathname === "/api/v1/sandboxes/bx_test_1/files") {
      files.set(body.path, body.content);
      return Response.json({ ok: true, path: body.path });
    }
    if (method === "GET" && u.pathname === "/api/v1/sandboxes/bx_test_1/files") {
      const p = u.searchParams.get("path");
      if (!files.has(p)) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json({ ok: true, path: p, content: files.get(p) });
    }
    if (method === "POST" && u.pathname === "/api/v1/sandboxes/bx_test_1/commands") {
      if (body.command.startsWith("rm -f -- ")) {
        const target = body.command.slice("rm -f -- '".length, -1);
        files.delete(target);
        return Response.json({ ok: true, exitCode: 0, stdout: "", stderr: "" });
      }
      if (body.command.includes("find . -type f")) {
        const list = [...files.keys()].map((k) => k.replace(/^\/tmp\/cloud-agent-runs\/[^/]+\//, "")).sort().join("\n");
        return Response.json({ ok: true, exitCode: 0, stdout: list, stderr: "" });
      }
      return Response.json({ ok: true, exitCode: 0, stdout: "ran:" + body.command, stderr: "" });
    }
    if (method === "DELETE" && u.pathname.startsWith("/api/v1/sandboxes/")) {
      const id = u.pathname.split("/").pop();
      assert.equal(init.headers?.["X-Ascii-Confirm-Delete"], id);
      deletedId = id;
      return Response.json({ ok: true, deleted: true });
    }
    return Response.json({ error: "unexpected" }, { status: 500 });
  }

  return { mockFetch, calls, files, getDeletedId: () => deletedId };
}

test("Boat driver enforces isolation defaults, polls until ready, manages files/commands, and confirms delete", async () => {
  const { mockFetch, calls, getDeletedId } = createMockBoatFetch();
  const driver = createBoatSandboxDriver({
    credentials: { apiKey: SECRET },
    size: "small",
    from: "cli-image",
    fetch: mockFetch,
    sleep: async () => {},
  });
  assert.equal(driver.id, "boat");

  const allocated = [];
  const sb = await driver.create({ runId: "run_1", timeoutMs: 60_000, onAllocated: (id) => allocated.push(id) });
  assert.deepEqual(allocated, ["bx_test_1"]);
  assert.equal(sb.id, "bx_test_1");

  const createCall = calls.find((c) => c.method === "POST" && c.path === "/api/v1/sandboxes");
  assert.equal(createCall.body.type, "small");
  assert.equal(createCall.body.noEnv, true);
  assert.equal(createCall.body.from, "cli-image");
  assert.equal(createCall.body.monitoring, false);
  assert.equal(createCall.body.snapshots, false);
  assert.deepEqual(createCall.body.network, { mode: "deny", inbound: "boat-only" });
  assert.deepEqual(createCall.body.labels, { runId: "run_1", onegManaged: "true" });

  await sb.writeFiles({ "a.mjs": "export const x = 1\n", "sub/b.txt": "hi" });
  assert.equal(await sb.readFile("a.mjs"), "export const x = 1\n");
  assert.deepEqual(await sb.listFiles(), ["a.mjs", "sub/b.txt"]);
  await sb.deleteFile("sub/b.txt");
  assert.deepEqual(await sb.listFiles(), ["a.mjs"]);

  const outChunks = [];
  const res = await sb.run({ cmd: "node", args: ["-e", "console.log('ok')"], onStdout: (c) => outChunks.push(c) });
  assert.equal(res.exitCode, 0);
  assert.match(res.stdout, /exec 'node' '-e' 'console\.log/);
  assert.equal(outChunks.length, 1);

  await sb.close();
  await sb.close(); // idempotent
  assert.equal(getDeletedId(), "bx_test_1");

  // A runId alone does not establish ownership on a shared Boat account.
  assert.deepEqual(await driver.listActive({ runId: "not_found" }), []);
  const swept = await driver.sweepOrphans({ maxAgeMs: 3_600_000 });
  assert.deepEqual(swept, { deleted: ["bx_old"], failed: [] });
});

test("Boat driver surfaces POLICY_NOT_ENFORCED cleanly and never leaks API key", async () => {
  const { mockFetch } = createMockBoatFetch({ rejectNetworkPolicy: true });
  const driver = createBoatSandboxDriver({ credentials: { apiKey: SECRET }, fetch: mockFetch });
  await assert.rejects(
    () => driver.create({ runId: "run_2" }),
    (err) => {
      assert.ok(err instanceof SandboxDriverError);
      assert.equal(err.code, "POLICY_NOT_ENFORCED");
      assert.ok(!err.message.includes(SECRET));
      return true;
    }
  );
});

test("Boat driver waits for the network policy and deletes a sandbox that does not enforce it", async () => {
  const deny = { mode: "deny", inbound: "boat-only" };
  const make = (mock) => createBoatSandboxDriver({ credentials: { apiKey: SECRET }, fetch: mock.mockFetch, sleep: async () => {} });

  const slow = createMockBoatFetch({ network: [{ ...deny, status: "pending" }, { ...deny, status: "enforced" }] });
  await (await make(slow).create({ runId: "run_slow" })).close();

  // What Boat answers when it ignored the policy, and partial policies.
  for (const network of [
    { mode: "open", inbound: "open", status: "none" }, { ...deny, status: "none" }, { ...deny, inbound: "open", status: "enforced" }, undefined
  ]) {
    const mock = createMockBoatFetch({ network: [network] });
    await assert.rejects(() => make(mock).create({ runId: "run_open" }), { code: "POLICY_NOT_ENFORCED" });
    assert.equal(mock.getDeletedId(), "bx_test_1");
    assert.equal(mock.calls.some((c) => c.path.endsWith("/commands")), false);
  }
  const plan = createMockBoatFetch({ rejectNetworkPolicy: true, reject: "plan_required" });
  await assert.rejects(() => make(plan).create({ runId: "run_plan" }), { code: "POLICY_NOT_ENFORCED", message: /plan/ });
});

test("Boat driver waits for a start limit that clears soon, and reports one that does not", async () => {
  const run = async (retryAfterSeconds) => {
    const mock = createMockBoatFetch();
    const slept = [];
    let refused = 0;
    const driver = createBoatSandboxDriver({
      credentials: { apiKey: SECRET }, sleep: async (ms) => { slept.push(ms); },
      fetch: async (url, init) => init.method === "POST" && String(url).endsWith("/sandboxes") && refused++ < 1
        ? Response.json({ code: "rate_limited", retryAfterSeconds }, { status: 429 })
        : mock.mockFetch(url, init),
    });
    await (await driver.create({ runId: "run_limit" })).close();
    return slept[0];
  };
  assert.equal(await run(20), 20_000);
  await assert.rejects(() => run(1800), { code: "RATE_LIMITED" });
});

test("Boat driver rejects non-loopback http baseUrl and allows https and loopback http", () => {
  assert.throws(
    () => createBoatSandboxDriver({ credentials: { apiKey: SECRET, baseUrl: "http://boat.example.com/api/v1" } }),
    (err) => err instanceof SandboxDriverError && err.code === "INVALID_CREDENTIALS"
  );
  for (const baseUrl of [
    "https://boat.example.com/api/v1",
    "http://127.0.0.1:8080/api/v1",
    "http://localhost:8080/api/v1",
    "http://[::1]:8080/api/v1",
  ]) {
    assert.equal(createBoatSandboxDriver({ credentials: { apiKey: SECRET, baseUrl } }).id, "boat");
  }
});

test("Boat driver refuses ci: true unless enforceNetworkPolicy: false is explicitly set", async () => {
  const { mockFetch, calls } = createMockBoatFetch();
  const guarded = createBoatSandboxDriver({
    credentials: { apiKey: SECRET },
    ci: true,
    fetch: mockFetch,
    sleep: async () => {},
  });
  await assert.rejects(
    () => guarded.create({ runId: "run_ci_refused" }),
    (err) => {
      assert.ok(err instanceof SandboxDriverError);
      assert.equal(err.code, "POLICY_NOT_ENFORCED");
      assert.match(err.message, /enforceNetworkPolicy:\s*false/);
      return true;
    }
  );
  assert.equal(calls.length, 0);

  const optedOut = createBoatSandboxDriver({
    credentials: { apiKey: SECRET },
    ci: true,
    enforceNetworkPolicy: false,
    fetch: mockFetch,
    sleep: async () => {},
  });
  const sb = await optedOut.create({ runId: "run_ci_ok" });
  const createCall = calls.find((c) => c.method === "POST" && c.path === "/api/v1/sandboxes");
  assert.equal(createCall.body.ci, true);
  assert.equal("network" in createCall.body, false);
  await sb.close();
});

test("Boat driver retries run() only on HTTP 429 and bounds API response size", async () => {
  let commandCalls = 0;
  let mode = "500";
  const { mockFetch } = createMockBoatFetch();
  const wrappedFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (init.method === "POST" && u.pathname === "/api/v1/sandboxes/bx_test_1/commands") {
      const body = JSON.parse(init.body);
      if (body.command.includes("exec 'echo'")) {
        commandCalls += 1;
        if (mode === "500") {
          return Response.json({ error: "transient_error", retryable: true }, { status: 500 });
        }
        if (mode === "429" && commandCalls === 1) {
          return Response.json({ error: "rate_limited" }, { status: 429 });
        }
        if (mode === "oversized") {
          return Response.json({ ok: true, exitCode: 0, stdout: "x".repeat(2_000_000), stderr: "" });
        }
      }
    }
    return mockFetch(url, init);
  };

  const driver = createBoatSandboxDriver({
    credentials: { apiKey: SECRET },
    fetch: wrappedFetch,
    sleep: async () => {},
  });
  const sb = await driver.create({ runId: "run_retry" });

  // 500 with retryable: true must NOT retry (command may have executed).
  await assert.rejects(
    () => sb.run({ cmd: "echo", args: ["hi"] }),
    (err) => err instanceof SandboxDriverError && err.statusCode === 500
  );
  assert.equal(commandCalls, 1);

  // HTTP 429 proves rejection before execution, so run() retries and succeeds.
  mode = "429";
  commandCalls = 0;
  const ok = await sb.run({ cmd: "echo", args: ["hi"] });
  assert.equal(ok.exitCode, 0);
  assert.equal(commandCalls, 2);

  // Oversized response body is rejected with RESPONSE_TOO_LARGE.
  mode = "oversized";
  await assert.rejects(
    () => sb.run({ cmd: "echo", args: ["big"] }),
    (err) => err instanceof SandboxDriverError && err.code === "RESPONSE_TOO_LARGE"
  );

  await sb.close();
});

test("Boat driver repeats dropped requests that are safe to repeat, and never repeats run()", async () => {
  const { mockFetch } = createMockBoatFetch();
  const seen = [];
  const drop = new Set();
  const fetch = async (url, init = {}) => {
    const key = `${init.method} ${new URL(url).pathname.split("/").pop()}`;
    seen.push(key);
    if (drop.delete(key)) {
      return Response.json({ error: { code: "sandbox_direct_failed" } }, { status: 409 });
    }
    return mockFetch(url, init);
  };
  const driver = createBoatSandboxDriver({ credentials: { apiKey: SECRET }, fetch, sleep: async () => {} });
  const sandbox = await driver.create({ runId: "run-drop" });
  const sent = async (key, act) => {
    seen.length = 0;
    drop.add(key);
    await act();
    return seen.filter((entry) => entry === key).length;
  };

  assert.equal(await sent("PUT files", () => sandbox.writeFiles({ "a.txt": "a" })), 2);
  assert.equal(await sent("POST commands", () => sandbox.listFiles()), 2);
  assert.equal(await sent("POST commands", () => assert.rejects(sandbox.run({ cmd: "true", args: [] }))), 1);
  await sandbox.close();
});

test("Boat rejects sibling workspace prefixes and unsafe orphan sweep parameters", async () => {
  for (const workspaceBaseDir of ["/tmp-other", "/home/user2/runs"]) {
    assert.throws(() => createBoatSandboxDriver({ credentials: { apiKey: SECRET }, workspaceBaseDir }), { code: "INVALID_CONFIG" });
  }
  const { calls, mockFetch } = createMockBoatFetch();
  const driver = createBoatSandboxDriver({ credentials: { apiKey: SECRET }, fetch: mockFetch });
  for (const filter of [{ maxAgeMs: -1 }, { maxAgeMs: NaN }, { runId: "" }]) {
    await assert.rejects(driver.sweepOrphans(filter), SandboxDriverError);
  }
  assert.equal(calls.length, 0);
});

test("Boat keeps orphans with missing or invalid timestamps unless age filtering is explicitly disabled", async () => {
  const driver = createBoatSandboxDriver({ credentials: { apiKey: SECRET }, fetch: async (_, init) => {
    assert.equal(init.method, "GET");
    return Response.json({ sandboxes: [undefined, "bad"].map((createdAt, i) => ({ id: "s" + i, labels: { runId: "run", onegManaged: "true" }, createdAt })) });
  } });
  assert.deepEqual(await driver.sweepOrphans(), { deleted: [], failed: [] });
});
