import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LIMITS,
  SDK_VERSIONS,
  SUPPORTED_SANDBOX_DRIVERS,
  SandboxDriverError,
  createSandboxDriver,
  isSandboxDriverError,
  parseSandboxShorthand,
} from "./index.mjs";
import { MAX_WORKSPACE_FILES } from "../host/workspace.mjs";
import { createBoundedCollector, truncateUtf8, truncateUtf8Tail } from "./common.mjs";

test("createSandboxDriver validates driver id, options, and rejects insecure overrides", () => {
  assert.deepEqual(SUPPORTED_SANDBOX_DRIVERS, ["e2b", "vercel", "docker", "boat", "daytona", "fly", "modal"]);
  assert.equal(SDK_VERSIONS.e2b.package, "e2b");
  assert.equal(SDK_VERSIONS.e2b.version, "2.68.0");
  assert.equal(SDK_VERSIONS.vercel.package, "@vercel/sandbox");
  assert.equal(SDK_VERSIONS.vercel.version, "5.4.1");
  assert.ok(DEFAULT_LIMITS.maxWriteFiles >= MAX_WORKSPACE_FILES, "a full workspace must fit in one sync");
  assert.ok(DEFAULT_LIMITS.defaultTimeoutMs > 0 && DEFAULT_LIMITS.defaultTimeoutMs <= DEFAULT_LIMITS.maxTimeoutMs);

  assert.throws(
    () => createSandboxDriver(null),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_CONFIG"
  );
  assert.throws(
    () => createSandboxDriver({ id: "podman", credentials: {} }),
    (err) => isSandboxDriverError(err) && err.code === "UNSUPPORTED_DRIVER"
  );

  // Reject missing credentials (no silent fallback to ambient environment variables)
  assert.throws(
    () => createSandboxDriver({ id: "e2b" }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_CREDENTIALS"
  );
  assert.throws(
    () => createSandboxDriver({ id: "vercel", credentials: { token: "tok" } }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_CREDENTIALS"
  );

  // Reject control characters in credentials without echoing secret in error message
  const badSecret = "e2b_super_secret\nleaked";
  assert.throws(
    () => createSandboxDriver({ id: "e2b", credentials: { apiKey: badSecret } }),
    (err) => {
      assert.ok(isSandboxDriverError(err));
      assert.equal(err.code, "INVALID_CREDENTIALS");
      assert.equal(err.message.includes("super_secret"), false);
      return true;
    }
  );

  // Reject insecure overrides eagerly
  for (const override of [
    { allowInternetAccess: true },
    { allowPublicTraffic: true },
    { persistent: true },
    { networkPolicy: "allow-all" },
    { ports: [3000] },
    { env: { FOO: "bar" } },
    { envs: { FOO: "bar" } },
  ]) {
    assert.throws(
      () =>
        createSandboxDriver({
          id: "e2b",
          credentials: { apiKey: "e2b_test_key_12345678" },
          ...override,
        }),
      (err) => isSandboxDriverError(err) && err.code === "POLICY_VIOLATION"
    );
  }
});

test("createSandboxDriver wires tiers, specs and overrides into daytona, fly and modal", async () => {
  const cases = {
    daytona: {
      credentials: { apiKey: "dtn_test_key_12345678" },
      pick: ({ cpu, memory }) => [cpu, memory],
      medium: [2, 4],
      custom: [4, 6],
      override: [{ cpu: 1 }, [1, 4]],
    },
    fly: {
      credentials: { apiToken: "fly_test_token_12345678", appName: "oneg-test" },
      enforceNetworkPolicy: false,
      pick: ({ config }) => [config.guest.cpus, config.guest.memory_mb],
      medium: [2, 4096],
      custom: [4, 6144],
      override: [{ cpus: 4 }, [4, 4096]],
    },
    modal: {
      credentials: { tokenId: "id_12345678", tokenSecret: "secret_12345678", baseUrl: "https://gateway.test" },
      pick: ({ cpu, memory }) => [cpu, memory],
      medium: [2, 4096],
      custom: [4, 6144],
      override: [{ cpu: 1 }, [1, 4096]],
    },
  };
  for (const [id, { pick, medium, custom, override, ...base }] of Object.entries(cases)) {
    const sizes = async (options) => {
      let body;
      const driver = createSandboxDriver({
        ...base,
        ...options,
        // Stop at the create request: its body is all this test needs.
        fetch: async (_url, init) => {
          body = JSON.parse(init.body);
          return Response.json({ error: "stop" }, { status: 400 });
        },
      });
      assert.equal(driver.id, id);
      await assert.rejects(() => driver.create({ runId: "run_1" }), { code: "CREATE_FAILED" });
      return pick(body);
    };
    assert.deepEqual(await sizes(parseSandboxShorthand(`${id}:medium`)), medium);
    assert.deepEqual(await sizes({ id, tier: "medium", spec: { vcpus: 4, memoryMB: 6144 } }), custom);
    assert.deepEqual(await sizes({ id, tier: "medium", ...override[0] }), override[1]);
    assert.throws(() => createSandboxDriver({ ...base, id, spec: { gpu: true } }), { code: "UNSUPPORTED_TIER_SPEC" });
    assert.throws(() => createSandboxDriver({ id }), { code: "INVALID_CREDENTIALS" });
  }
});

test("lazy SDK import defers loading until create() and maps missing/invalid SDK to SDK_UNAVAILABLE", async () => {
  let e2bLoadCalls = 0;
  const e2bDriver = createSandboxDriver({
    id: "e2b",
    credentials: { apiKey: "e2b_secret_key_999999" },
    loadSdk: async () => {
      e2bLoadCalls += 1;
      const err = new Error("Cannot find package 'e2b'");
      err.code = "ERR_MODULE_NOT_FOUND";
      throw err;
    },
  });
  assert.equal(e2bDriver.id, "e2b");
  assert.equal(e2bLoadCalls, 0);

  // Pre-aborted signal fails before even attempting to lazy-import SDK
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => e2bDriver.create({ runId: "run_aborted", signal: preAborted.signal }),
    (err) => isSandboxDriverError(err) && err.code === "ABORTED"
  );
  assert.equal(e2bLoadCalls, 0);

  await assert.rejects(
    () => e2bDriver.create({ runId: "run_lazy_1" }),
    (err) => {
      assert.ok(err instanceof SandboxDriverError);
      assert.equal(err.code, "SDK_UNAVAILABLE");
      assert.match(err.message, /e2b@2\.68\.0/);
      assert.equal(err.message.includes("e2b_secret_key_999999"), false);
      return true;
    }
  );
  assert.equal(e2bLoadCalls, 1);

  let vercelLoadCalls = 0;
  const vercelDriver = createSandboxDriver({
    id: "vercel",
    credentials: {
      token: "vcp_secret_token_999999",
      teamId: "team_1",
      projectId: "prj_1",
    },
    loadSdk: async () => {
      vercelLoadCalls += 1;
      return {}; // malformed export without Sandbox.create
    },
  });
  assert.equal(vercelDriver.id, "vercel");
  assert.equal(vercelLoadCalls, 0);

  await assert.rejects(
    () => vercelDriver.create({ runId: "run_lazy_2" }),
    (err) => {
      assert.ok(err instanceof SandboxDriverError);
      assert.equal(err.code, "SDK_UNAVAILABLE");
      assert.match(err.message, /@vercel\/sandbox/);
      assert.equal(err.message.includes("vcp_secret_token_999999"), false);
      return true;
    }
  );
  assert.equal(vercelLoadCalls, 1);
});

test("truncateUtf8 and createBoundedCollector enforce strict byte ceilings without splitting UTF-8 codepoints", () => {
  const emojiStream = "a😀😀😀😀😀😀😀";
  for (const limit of [1, 2, 3, 4, 10, 20, 24, 25, 26, 27]) {
    const truncated = truncateUtf8(emojiStream, limit);
    assert.ok(Buffer.byteLength(truncated, "utf8") <= limit, `exceeded ${limit} bytes`);
    assert.equal(truncated.includes("\uFFFD"), false, `split codepoint at limit ${limit}`);
  }

  const collector = createBoundedCollector(32);
  collector.push("hello ");
  collector.push("😀😀😀");
  collector.push("x".repeat(500));
  const output = collector.toString();
  assert.ok(Buffer.byteLength(output, "utf8") <= 32);
  assert.equal(output.includes("\uFFFD"), false);
  assert.match(output, /\[output truncated\]$/);
});

test("truncateUtf8Tail preserves trailing error output with exact byte header without splitting UTF-8 codepoints", () => {
  assert.equal(truncateUtf8Tail("short", 100), "short");
  assert.equal(truncateUtf8Tail("short", 5), "short");
  assert.equal(truncateUtf8Tail("short", 0), "");

  const log = "PASS test 1\n".repeat(50) + "FAIL: AssertionError at line 42\n";
  const tail = truncateUtf8Tail(log, 80);
  assert.ok(Buffer.byteLength(tail, "utf8") <= 80);
  assert.ok(tail.endsWith("FAIL: AssertionError at line 42\n"));
  const headerMatch = /^\[\.\.\.truncated (\d+) bytes\]\n([\s\S]*)$/.exec(tail);
  assert.ok(headerMatch, `expected truncation header, got: ${tail}`);
  const dropped = Number(headerMatch[1]);
  const kept = headerMatch[2];
  assert.equal(dropped + Buffer.byteLength(kept, "utf8"), Buffer.byteLength(log, "utf8"));

  // Multi-byte UTF-8 boundary sweep (emojis + CJK)
  const unicode = "prefix-你好世界-😀😀😀😀😀-END-🔥";
  const totalBytes = Buffer.byteLength(unicode, "utf8");
  for (let limit = 1; limit <= totalBytes + 2; limit += 1) {
    const out = truncateUtf8Tail(unicode, limit);
    assert.ok(Buffer.byteLength(out, "utf8") <= limit, `exceeded ${limit} bytes: ${out}`);
    assert.equal(out.includes("\uFFFD"), false, `split codepoint at limit ${limit}`);
    if (limit >= totalBytes) {
      assert.equal(out, unicode);
    } else if (limit >= 30) {
      const m = /^\[\.\.\.truncated (\d+) bytes\]\n([\s\S]*)$/.exec(out);
      assert.ok(m, `missing header at limit ${limit}`);
      assert.equal(Number(m[1]) + Buffer.byteLength(m[2], "utf8"), totalBytes);
      assert.ok(unicode.endsWith(m[2]));
    }
  }
});
