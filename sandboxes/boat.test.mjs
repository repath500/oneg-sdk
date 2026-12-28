import test from "node:test";
import assert from "node:assert/strict";
import { createBoatSandboxDriver } from "./boat.mjs";
import { SandboxDriverError } from "./common.mjs";

const SECRET = "boat_secret_test_token_1234567890";

function createMockBoatFetch({ states = ["creating", "ready"], rejectNetworkPolicy = false } = {}) {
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
      if (rejectNetworkPolicy && body?.networkPolicy) {
        return Response.json({ error: "api_key_action_forbidden" }, { status: 403 });
      }
      return Response.json({ ok: true, sandbox: { id: "bx_test_1", state: states[0], labels: body.labels } });
    }
    if (method === "GET" && u.pathname === "/api/v1/sandboxes/bx_test_1") {
      const next = states[Math.min(++stateIndex, states.length - 1)];
      return Response.json({ ok: true, sandbox: { id: "bx_test_1", state: next } });
    }
    if (method === "GET" && u.pathname === "/api/v1/sandboxes") {
      return Response.json({
        ok: true,
        sandboxes: [
          { id: "bx_old", state: "ready", labels: { runId: "run_old" }, createdAt: new Date(Date.now() - 7_200_000).toISOString() },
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
    fetch: mockFetch,
    sleep: async () => {},
  });
  assert.equal(driver.id, "boat");

  const allocated = [];
  const sb = await driver.create({ runId: "run_1", timeoutMs: 60_000, onAllocated: (id) => allocated.push(id) });
  assert.deepEqual(allocated, ["bx_test_1"]);
  assert.equal(sb.id, "bx_test_1");

  const createCall = calls.find((c) => c.method === "POST" && c.path === "/api/v1/sandboxes");
  assert.equal(createCall.body.noEnv, true);
  assert.equal(createCall.body.snapshots, false);
  assert.deepEqual(createCall.body.networkPolicy, { mode: "deny", inbound: "boat-only" });
  assert.deepEqual(createCall.body.labels, { runId: "run_1" });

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

  // Orphan sweeper only deletes labeled runId sandboxes past maxAgeMs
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
