import { createMockVercelSdk } from "./vercel.mock.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import util from "node:util";
import { createSandboxDriver, isSandboxDriverError } from "./index.mjs";

const VERCEL_TOKEN = "vcp_live_secret_token_987654321XYZ";
const VERCEL_CREDS = {
  token: VERCEL_TOKEN,
  teamId: "team_test_123",
  projectId: "prj_test_456",
  baseUrl: "https://api.vercel.com",
};

test("Vercel driver enforces deny-all networking, private access, non-persistent TTL, empty guest env, and isolated workspace", async () => {
  const { MockVercelSandbox, createdCalls, instances } = createMockVercelSdk();
  const driver = createSandboxDriver({
    id: "vercel",
    credentials: VERCEL_CREDS,
    Sandbox: MockVercelSandbox,
    image: "vercel/sandbox/node:22",
    region: "iad1",
    resources: { vcpus: 2 },
    limits: { closeRetryDelayMs: 0 },
  });

  assert.equal(driver.id, "vercel");
  assert.equal(util.inspect(driver).includes(VERCEL_TOKEN), false);

  const sbx = await driver.create({ runId: "run_vercel_01", timeoutMs: 90_000 });
  assert.equal(sbx.id, "sbx-vercel-1");
  assert.equal(createdCalls.length, 1);

  const params = createdCalls[0];
  assert.equal(params.token, VERCEL_TOKEN);
  assert.equal(params.teamId, "team_test_123");
  assert.equal(params.projectId, "prj_test_456");
  assert.equal(params.baseUrl, "https://api.vercel.com");
  assert.equal(params.timeout, 90_000);
  assert.equal(params.persistent, false);
  assert.equal(params.networkPolicy, "deny-all");
  assert.deepEqual(params.ports, []);
  assert.deepEqual(params.env, {});
  assert.deepEqual(params.resources, { vcpus: 2 });
  assert.deepEqual(params.tags, { runId: "run_vercel_01" });
  assert.equal(params.image, "vercel/sandbox/node:22");
  assert.equal(params.region, "iad1");
  assert.equal("credentials" in params, false);

  const root = "/tmp/cloud-agent-runs/run_vercel_01";
  assert.equal(instances[0]._fsMap.get(root)?.type, "dir");

  await sbx.writeFiles({
    "app/main.mjs": "export const x = 42;\n",
    "notes.txt": "unicode ✅",
  });
  assert.equal(await sbx.readFile("app/main.mjs"), "export const x = 42;\n");
  assert.equal(await sbx.readFile("notes.txt"), "unicode ✅");

  await sbx.close();
  assert.equal(instances[0]._deleteCalls, 1);
  assert.equal(instances[0]._stopCalls, 0);

  // Idempotent close & post-close rejection
  await sbx.close();
  assert.equal(instances[0]._deleteCalls, 1);
  await assert.rejects(
    () => sbx.readFile("notes.txt"),
    (err) => isSandboxDriverError(err) && err.code === "SANDBOX_CLOSED"
  );
});

test("Vercel driver executes commands directly in workspace root without shell and bounds output", async () => {
  const { MockVercelSandbox, instances } = createMockVercelSdk({
    async onRunCommand(runParams) {
      if (runParams.cmd === "pytest") {
        return {
          exitCode: 1,
          stdout: async () => "A".repeat(300),
          stderr: async () => "B".repeat(300),
        };
      }
      return {
        exitCode: 0,
        stdout: async () => "v22.0.0\n",
        stderr: async () => "",
      };
    },
  });

  const driver = createSandboxDriver({
    id: "vercel",
    credentials: VERCEL_CREDS,
    Sandbox: MockVercelSandbox,
    limits: { maxOutputBytes: 48, closeRetryDelayMs: 0 },
  });
  const sbx = await driver.create({ runId: "run_vcmd_1" });

  const r1 = await sbx.run({ cmd: "node", args: ["--version"], timeoutMs: 4000 });
  assert.deepEqual(r1, { exitCode: 0, stdout: "v22.0.0\n", stderr: "" });
  assert.deepEqual(instances[0]._commandsRun[0], {
    cmd: "node",
    args: ["--version"],
    cwd: "/tmp/cloud-agent-runs/run_vcmd_1",
    env: {},
    sudo: false,
    detached: false,
    timeoutMs: 4000,
  });

  const r2 = await sbx.run({ cmd: "pytest", args: ["-q", "tests/a;b"] });
  assert.equal(r2.exitCode, 1);
  assert.ok(Buffer.byteLength(r2.stdout, "utf8") <= 48);
  assert.ok(Buffer.byteLength(r2.stderr, "utf8") <= 48);
  assert.match(r2.stdout, /\[output truncated\]$/);
  assert.match(r2.stderr, /\[output truncated\]$/);

  await assert.rejects(
    () => sbx.run({ cmd: "bash -c echo" }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_COMMAND"
  );

  await sbx.close();
});

test("Vercel driver blocks traversal, symlink escape, and missing/oversized files", async () => {
  const { MockVercelSandbox, instances } = createMockVercelSdk();
  const driver = createSandboxDriver({
    id: "vercel",
    credentials: VERCEL_CREDS,
    Sandbox: MockVercelSandbox,
    limits: { maxFileBytes: 24, closeRetryDelayMs: 0 },
  });
  const sbx = await driver.create({ runId: "run_vsec_1" });
  const root = "/tmp/cloud-agent-runs/run_vsec_1";
  const fsMap = instances[0]._fsMap;

  await assert.rejects(
    () => sbx.writeFiles({ "../escape.txt": "bad" }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_PATH"
  );
  await assert.rejects(
    () => sbx.readFile("/etc/passwd"),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_PATH"
  );
  await assert.rejects(
    () => sbx.readFile("missing.txt"),
    (err) => isSandboxDriverError(err) && err.code === "FILE_NOT_FOUND"
  );

  // Untrusted symlinks placed inside workspace
  fsMap.set(`${root}/sym.txt`, { type: "symlink" });
  fsMap.set(`${root}/symdir`, { type: "symlink" });
  fsMap.set(`${root}/symdir/secret.txt`, { type: "file", content: Buffer.from("secret") });

  await assert.rejects(
    () => sbx.readFile("sym.txt"),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );
  await assert.rejects(
    () => sbx.readFile("symdir/secret.txt"),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );
  await assert.rejects(
    () => sbx.writeFiles({ "sym.txt": "x" }),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );
  await assert.rejects(
    () => sbx.writeFiles({ "symdir/new.txt": "x" }),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );

  // Oversized file blocked
  fsMap.set(`${root}/big.txt`, { type: "file", content: Buffer.from("x".repeat(40)) });
  await assert.rejects(
    () => sbx.readFile("big.txt"),
    (err) => isSandboxDriverError(err) && err.code === "FILE_TOO_LARGE"
  );

  await sbx.close();
});

test("Vercel driver rejects unverified policies, cleans up setup failures, retries close, and redacts secrets", async () => {
  // 1. Policy not enforced -> cleanup & throw (no silent insecure fallback)
  for (const instanceProps of [
    { networkPolicy: "allow-all" },
    { persistent: true },
    { routes: [{ port: 3000, subdomain: "pub" }] },
  ]) {
    const sdk = createMockVercelSdk({ instanceProps });
    const driver = createSandboxDriver({
      id: "vercel",
      credentials: VERCEL_CREDS,
      Sandbox: sdk.MockVercelSandbox,
      limits: { closeRetryDelayMs: 0 },
    });
    await assert.rejects(
      () => driver.create({ runId: "run_policy_fail" }),
      (err) => isSandboxDriverError(err) && err.code === "POLICY_NOT_ENFORCED"
    );
    assert.equal(sdk.instances[0]._deleteCalls, 1);
  }

  // 2. Missing fs.lstat capability fails closed and cleans up
  const noFs = createMockVercelSdk({ omitFs: true });
  const dNoFs = createSandboxDriver({
    id: "vercel",
    credentials: VERCEL_CREDS,
    Sandbox: noFs.MockVercelSandbox,
    limits: { closeRetryDelayMs: 0 },
  });
  await assert.rejects(
    () => dNoFs.create({ runId: "run_no_fs" }),
    (err) => isSandboxDriverError(err) && err.code === "CAPABILITY_UNSUPPORTED"
  );
  assert.equal(noFs.instances[0]._deleteCalls, 1);

  // 3. Setup failure cleans up and redacts secrets
  const setupErrSdk = createMockVercelSdk({
    async onMkDir() {
      throw new Error(`mkDir failed Authorization: Bearer ${VERCEL_TOKEN}`);
    },
  });
  const dSetupErr = createSandboxDriver({
    id: "vercel",
    credentials: VERCEL_CREDS,
    Sandbox: setupErrSdk.MockVercelSandbox,
    limits: { closeRetryDelayMs: 0 },
  });
  await assert.rejects(
    () => dSetupErr.create({ runId: "run_mkdir_fail" }),
    (err) => {
      assert.ok(isSandboxDriverError(err));
      const dumped = `${err.message}\n${err.stack}\n${util.inspect(err)}`;
      assert.equal(dumped.includes(VERCEL_TOKEN), false);
      assert.equal(err.cause, undefined);
      return true;
    }
  );
  assert.equal(setupErrSdk.instances[0]._deleteCalls, 1);

  // 4. Close retries with transient failures + fallback to stop() when delete() is absent + 410 already stopped
  let attempts = 0;
  const retrySdk = createMockVercelSdk({
    omitDelete: true,
    async onStop(n) {
      attempts = n;
      if (n < 3) throw new Error(`502 stop failed with token ${VERCEL_TOKEN}`);
      const gone = new Error("Already stopped");
      gone.status = 410;
      throw gone;
    },
  });
  const dRetry = createSandboxDriver({
    id: "vercel",
    credentials: VERCEL_CREDS,
    Sandbox: retrySdk.MockVercelSandbox,
    limits: { closeRetries: 1, closeRetryDelayMs: 0 },
  });
  const sbxRetry = await dRetry.create({ runId: "run_vclose_retry" });

  await assert.rejects(
    () => sbxRetry.close(),
    (err) => {
      assert.ok(isSandboxDriverError(err));
      assert.equal(err.code, "CLOSE_FAILED");
      assert.equal(err.message.includes(VERCEL_TOKEN), false);
      return true;
    }
  );
  assert.equal(attempts, 2);

  // Retry succeeds on 410 (already stopped) and marks closed
  await sbxRetry.close();
  assert.equal(attempts, 3);
  await sbxRetry.close();
  assert.equal(attempts, 3);

  // 5. Invalid vcpus validation
  assert.throws(
    () =>
      createSandboxDriver({
        id: "vercel",
        credentials: VERCEL_CREDS,
        resources: { vcpus: 3 },
      }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_CONFIG"
  );
});

test("Vercel driver supports deleteFile, listFiles, onStdout/onStderr callbacks, listActive, and sweepOrphans", async () => {
  const { MockVercelSandbox, instances } = createMockVercelSdk({
    async onRunCommand() {
      return {
        exitCode: 0,
        stdout: async () => "hello vercel\n",
        stderr: async () => "minor warn\n",
      };
    },
  });

  const driver = createSandboxDriver({
    id: "vercel",
    credentials: VERCEL_CREDS,
    Sandbox: MockVercelSandbox,
    limits: { closeRetryDelayMs: 0 },
  });

  const sbx1 = await driver.create({ runId: "run_v_ext_1" });
  const sbx2 = await driver.create({ runId: "run_v_ext_2" });
  // Age sbx1 so maxAgeMs sweep targets only sbx1
  instances[0]._createdAt = Date.now() - 120_000;
  instances[1]._createdAt = Date.now() - 1_000;

  const root = "/tmp/cloud-agent-runs/run_v_ext_1";
  await sbx1.writeFiles({
    "lib/a.js": "export const a = 1;\n",
    "lib/b.js": "export const b = 2;\n",
    "README.md": "hi\n",
  });
  instances[0]._fsMap.set(`${root}/sym_skip`, { type: "symlink" });

  assert.deepEqual(await sbx1.listFiles(), ["README.md", "lib/a.js", "lib/b.js"]);

  await sbx1.deleteFile("lib/a.js");
  await sbx1.deleteFile("lib/a.js"); // idempotent
  assert.deepEqual(await sbx1.listFiles(), ["README.md", "lib/b.js"]);

  await assert.rejects(
    () => sbx1.deleteFile("sym_skip"),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );
  await assert.rejects(
    () => sbx1.deleteFile("lib"),
    (err) => isSandboxDriverError(err) && err.code === "NOT_A_FILE"
  );

  // Streaming callbacks
  const stdoutChunks = [];
  const stderrChunks = [];
  const runOut = await sbx1.run({
    cmd: "node",
    args: ["-v"],
    onStdout: (chunk) => stdoutChunks.push(chunk),
    onStderr: (chunk) => stderrChunks.push(chunk),
  });
  assert.equal(runOut.exitCode, 0);
  assert.deepEqual(stdoutChunks, ["hello vercel\n"]);
  assert.deepEqual(stderrChunks, ["minor warn\n"]);

  // listActive and sweepOrphans
  const activeAll = await driver.listActive();
  assert.deepEqual(activeAll.map((x) => x.runId), ["run_v_ext_1", "run_v_ext_2"]);
  const activeOne = await driver.listActive({ runId: "run_v_ext_2" });
  assert.deepEqual(activeOne.map((x) => x.id), [sbx2.id]);

  const swept = await driver.sweepOrphans({ maxAgeMs: 60_000 });
  assert.deepEqual(swept.swept, [sbx1.id]);
  assert.deepEqual(swept.failed, []);
  assert.equal(instances[0]._deleteCalls, 1);
  assert.equal(instances[1]._deleteCalls, 0);

  await sbx2.close();
});

test("Vercel driver rejects non-loopback http baseUrl and allows https and loopback http", () => {
  assert.throws(
    () =>
      createSandboxDriver({
        id: "vercel",
        credentials: { ...VERCEL_CREDS, baseUrl: "http://api.vercel.example" },
      }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_CREDENTIALS"
  );
  for (const baseUrl of [
    "https://api.vercel.com",
    "http://127.0.0.1:8080",
    "http://localhost:8080",
    "http://[::1]:8080",
  ]) {
    const d = createSandboxDriver({ id: "vercel", credentials: { ...VERCEL_CREDS, baseUrl } });
    assert.equal(d.id, "vercel");
  }
});
