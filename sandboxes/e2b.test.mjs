import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import util from "node:util";
import { createSandboxDriver, isSandboxDriverError } from "./index.mjs";

const E2B_SECRET = "e2b_live_secret_value_abc123XYZ";
const ENVD_SECRET = "envd_tok_secret_987654321";
const TRAFFIC_SECRET = "traffic_tok_secret_555444333";

/**
 * In-memory mock implementing the verified `e2b@2.68.0` Sandbox API surface.
 */
function createMockE2BSdk(hooks = {}) {
  const createdCalls = [];
  const instances = [];

  class MockE2BSandbox {
    static async create(opts) {
      createdCalls.push(opts);
      if (hooks.onCreate) {
        const custom = await hooks.onCreate(opts);
        if (custom !== undefined) return custom;
      }

      /** @type {Map<string, { type: 'file' | 'dir' | 'symlink', content?: string, symlinkTarget?: string }>} */
      const fsMap = new Map([
        ["/", { type: "dir" }],
        ["/tmp", { type: "dir" }],
      ]);
      if (hooks.seedFs) hooks.seedFs(fsMap);

      const commandsRun = [];
      let killCalls = 0;

      function ensureParents(absPath) {
        const parts = absPath.split("/").filter(Boolean);
        let cur = "";
        for (let i = 0; i < parts.length - 1; i += 1) {
          cur += `/${parts[i]}`;
          if (!fsMap.has(cur)) fsMap.set(cur, { type: "dir" });
        }
      }

      const instance = {
        sandboxId: hooks.sandboxId ?? `sbx_e2b_${instances.length + 1}`,
        sandboxDomain: "e2b.app",
        envdAccessToken: ENVD_SECRET,
        trafficAccessToken: TRAFFIC_SECRET,
        ...(hooks.instanceProps ?? {}),
        _fsMap: fsMap,
        _commandsRun: commandsRun,
        get _killCalls() {
          return killCalls;
        },
        files: {
          async makeDir(dirPath, reqOpts) {
            if (hooks.onMakeDir) await hooks.onMakeDir(dirPath, reqOpts, fsMap);
            ensureParents(`${dirPath}/_`);
            fsMap.set(dirPath, { type: "dir" });
            return true;
          },
          async getInfo(targetPath) {
            if (hooks.onGetInfo) {
              const override = await hooks.onGetInfo(targetPath, fsMap);
              if (override !== undefined) return override;
            }
            const entry = fsMap.get(targetPath);
            if (!entry) {
              const err = new Error(`File not found: ${targetPath}`);
              err.name = "FileNotFoundError";
              throw err;
            }
            return {
              name: path.posix.basename(targetPath),
              path: targetPath,
              type: entry.type,
              size: entry.type === "file" ? Buffer.byteLength(entry.content ?? "", "utf8") : 0,
              symlinkTarget: entry.symlinkTarget,
            };
          },
          async writeFiles(entries) {
            if (hooks.onWriteFiles) await hooks.onWriteFiles(entries, fsMap);
            for (const item of entries) {
              ensureParents(item.path);
              fsMap.set(item.path, { type: "file", content: String(item.data) });
            }
            return entries.map((e) => ({ name: path.posix.basename(e.path), path: e.path, type: "file" }));
          },
          async read(targetPath, readOpts) {
            if (hooks.onRead) return hooks.onRead(targetPath, readOpts, fsMap);
            assert.equal(readOpts?.format, "text");
            const entry = fsMap.get(targetPath);
            if (!entry || entry.type !== "file") {
              const err = new Error(`File not found: ${targetPath}`);
              err.name = "FileNotFoundError";
              throw err;
            }
            return entry.content ?? "";
          },
          async remove(targetPath) {
            if (hooks.onRemove) return hooks.onRemove(targetPath, fsMap);
            if (!fsMap.has(targetPath)) {
              const err = new Error(`File not found: ${targetPath}`);
              err.name = "FileNotFoundError";
              throw err;
            }
            fsMap.delete(targetPath);
          },
          async list(dirPath) {
            if (hooks.onListFiles) return hooks.onListFiles(dirPath, fsMap);
            const prefix = dirPath === "/" ? "/" : `${dirPath}/`;
            const entries = [];
            for (const [p, entry] of fsMap.entries()) {
              if (!p.startsWith(prefix)) continue;
              const rest = p.slice(prefix.length);
              if (!rest || rest.includes("/")) continue;
              entries.push({
                name: rest,
                path: p,
                type: entry.type,
                symlinkTarget: entry.symlinkTarget,
              });
            }
            return entries;
          },
        },
        commands: {
          async run(cmdArg, runOpts) {
            commandsRun.push({ cmdArg, runOpts });
            if (hooks.onRun) return hooks.onRun(cmdArg, runOpts, fsMap);
            if (runOpts?.onStdout) runOpts.onStdout(`ok:${cmdArg}\n`);
            return { exitCode: 0, stdout: undefined, stderr: undefined };
          },
        },
        async kill() {
          killCalls += 1;
          if (hooks.onKill) return hooks.onKill(killCalls);
          return true;
        },
      };

      instances.push(instance);
      return instance;
    }
  }

  return { MockE2BSandbox, createdCalls, instances };
}

test("E2B driver enforces private no-egress creation, finite TTL, empty guest envs, and isolated workspace", async () => {
  const { MockE2BSandbox, createdCalls, instances } = createMockE2BSdk();
  const driver = createSandboxDriver({
    id: "e2b",
    credentials: { apiKey: E2B_SECRET, domain: "e2b.dev" },
    Sandbox: MockE2BSandbox,
    template: "node-22-offline",
    cpuCount: 2,
    memoryMB: 1024,
    limits: { closeRetryDelayMs: 0 },
  });

  assert.equal(driver.id, "e2b");
  assert.equal(util.inspect(driver).includes(E2B_SECRET), false);

  const sbx = await driver.create({ runId: "run_e2b_01", timeoutMs: 120_000 });
  assert.equal(sbx.id, "sbx_e2b_1");
  assert.equal(createdCalls.length, 1);

  const createOpts = createdCalls[0];
  assert.equal(createOpts.apiKey, E2B_SECRET);
  assert.equal(createOpts.domain, "e2b.dev");
  assert.equal(createOpts.template, "node-22-offline");
  assert.equal(createOpts.timeoutMs, 120_000);
  assert.equal(createOpts.allowInternetAccess, false);
  assert.deepEqual(createOpts.network, {
    denyOut: ["0.0.0.0/0"],
    allowPublicTraffic: false,
  });
  assert.deepEqual(createOpts.lifecycle, {
    onTimeout: "kill",
    autoResume: false,
  });
  assert.deepEqual(createOpts.envs, {});
  assert.deepEqual(createOpts.metadata, { runId: "run_e2b_01" });

  // Isolated per-run workspace root created
  assert.equal(instances[0]._fsMap.get("/tmp/cloud-agent-runs/run_e2b_01")?.type, "dir");

  // Write and read relative POSIX files inside isolated workspace root
  await sbx.writeFiles({
    "src/units.json": '{\n  "hour": 3600\n}\n',
    "README.txt": "hello utf8 😀",
  });
  assert.equal(
    instances[0]._fsMap.get("/tmp/cloud-agent-runs/run_e2b_01/src/units.json")?.content,
    '{\n  "hour": 3600\n}\n'
  );
  assert.equal(await sbx.readFile("src/units.json"), '{\n  "hour": 3600\n}\n');
  assert.equal(await sbx.readFile("README.txt"), "hello utf8 😀");

  // Empty writeFiles batch is safe and verified
  await sbx.writeFiles({});

  await sbx.close();
  assert.equal(instances[0]._killCalls, 1);

  // Idempotent close after already closed
  await sbx.close();
  assert.equal(instances[0]._killCalls, 1);

  // Post-close operations fail closed
  await assert.rejects(
    () => sbx.readFile("README.txt"),
    (err) => isSandboxDriverError(err) && err.code === "SANDBOX_CLOSED"
  );
  await assert.rejects(
    () => sbx.writeFiles({ "a.txt": "x" }),
    (err) => isSandboxDriverError(err) && err.code === "SANDBOX_CLOSED"
  );
  await assert.rejects(
    () => sbx.run({ cmd: "node", args: ["-v"] }),
    (err) => isSandboxDriverError(err) && err.code === "SANDBOX_CLOSED"
  );
});

test("E2B driver runs direct argv without shell interpolation, handles non-zero exit, and bounds output", async () => {
  const { MockE2BSandbox, instances } = createMockE2BSdk({
    async onRun(cmdArg, runOpts) {
      if (runOpts.shell[0] === "node" && cmdArg === "fail") {
        runOpts.onStdout("partial stdout");
        runOpts.onStderr("x".repeat(200));
        const exitErr = new Error("exit status 2");
        exitErr.name = "CommandExitError";
        exitErr.exitCode = 2;
        exitErr.stdout = undefined;
        exitErr.stderr = undefined;
        throw exitErr;
      }
      if (runOpts.shell[0] === "/usr/bin/env") {
        runOpts.onStdout("pwd-output\n");
        return { exitCode: 0, stdout: undefined, stderr: undefined };
      }
      // Large streamed output exceeding maxOutputBytes
      for (let i = 0; i < 20; i += 1) {
        runOpts.onStdout("0123456789".repeat(10));
      }
      return { exitCode: 0, stdout: undefined, stderr: undefined };
    },
  });

  const driver = createSandboxDriver({
    id: "e2b",
    credentials: { apiKey: E2B_SECRET },
    Sandbox: MockE2BSandbox,
    limits: { maxOutputBytes: 64, closeRetryDelayMs: 0 },
  });
  const sbx = await driver.create({ runId: "run_cmd_1" });

  // 1. Multi-arg direct execution: shell = [cmd, ...args[:-1]], cmdArg = args[-1]
  const r1 = await sbx.run({
    cmd: "node",
    args: ["-e", "console.log('a; rm -rf /')"],
    timeoutMs: 5000,
  });
  assert.equal(r1.exitCode, 0);
  assert.ok(Buffer.byteLength(r1.stdout, "utf8") <= 64);
  assert.match(r1.stdout, /\[output truncated\]$/);

  const call1 = instances[0]._commandsRun[0];
  assert.deepEqual(call1.runOpts.shell, ["node", "-e"]);
  assert.equal(call1.cmdArg, "console.log('a; rm -rf /')");
  assert.equal(call1.runOpts.cwd, "/tmp/cloud-agent-runs/run_cmd_1");
  assert.deepEqual(call1.runOpts.envs, {});
  assert.equal(call1.runOpts.retainOutput, false);
  assert.equal(call1.runOpts.timeoutMs, 5000);

  // 2. Zero-arg direct execution via /usr/bin/env -- <cmd> (no shell!)
  const r2 = await sbx.run({ cmd: "pwd" });
  assert.deepEqual(r2, { exitCode: 0, stdout: "pwd-output\n", stderr: "" });
  const call2 = instances[0]._commandsRun[1];
  assert.deepEqual(call2.runOpts.shell, ["/usr/bin/env", "--"]);
  assert.equal(call2.cmdArg, "pwd");

  // 3. Non-zero CommandExitError normalized to { exitCode, stdout, stderr } with bounded stderr
  const r3 = await sbx.run({ cmd: "node", args: ["fail"] });
  assert.equal(r3.exitCode, 2);
  assert.equal(r3.stdout, "partial stdout");
  assert.ok(Buffer.byteLength(r3.stderr, "utf8") <= 64);
  assert.match(r3.stderr, /\[output truncated\]$/);

  // 4. Reject shell command strings / unsafe cmd tokens and NUL bytes in args
  for (const badCmd of ["node -v", "sh -c id", "-i", "FOO=bar", "../evil", "cmd\nid", ""]) {
    await assert.rejects(
      () => sbx.run({ cmd: badCmd }),
      (err) => isSandboxDriverError(err) && err.code === "INVALID_COMMAND"
    );
  }
  await assert.rejects(
    () => sbx.run({ cmd: "node", args: ["bad\0arg"] }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_ARGUMENT"
  );

  await sbx.close();
});

test("E2B driver blocks path traversal, untrusted symlink escape, and oversized files", async () => {
  const { MockE2BSandbox, instances } = createMockE2BSdk();
  const driver = createSandboxDriver({
    id: "e2b",
    credentials: { apiKey: E2B_SECRET },
    Sandbox: MockE2BSandbox,
    limits: { maxFileBytes: 32, maxWriteTotalBytes: 48, closeRetryDelayMs: 0 },
  });
  const sbx = await driver.create({ runId: "run_paths_1" });
  const root = "/tmp/cloud-agent-runs/run_paths_1";
  const fsMap = instances[0]._fsMap;

  // Path traversal and malformed paths rejected atomically before any RPC
  for (const badPath of [
    "../secret.txt",
    "a/../../etc/passwd",
    "/etc/passwd",
    "~/secret",
    "C:foo.txt",
    "a\\b.txt",
    "a//b.txt",
    "./a.txt",
    "dir/",
    "bad\0name",
  ]) {
    await assert.rejects(
      () => sbx.writeFiles({ "good.txt": "ok", [badPath]: "bad" }),
      (err) => isSandboxDriverError(err) && err.code === "INVALID_PATH"
    );
    await assert.rejects(
      () => sbx.readFile(badPath),
      (err) => isSandboxDriverError(err) && err.code === "INVALID_PATH"
    );
  }
  assert.equal(fsMap.has(`${root}/good.txt`), false);

  // Conflicting file & directory path in same batch
  await assert.rejects(
    () => sbx.writeFiles({ a: "file", "a/b.txt": "nested" }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_PATH"
  );

  // File size and batch limits
  await assert.rejects(
    () => sbx.writeFiles({ "big.txt": "x".repeat(33) }),
    (err) => isSandboxDriverError(err) && err.code === "FILE_TOO_LARGE"
  );
  await assert.rejects(
    () => sbx.writeFiles({ "a.txt": "x".repeat(30), "b.txt": "y".repeat(30) }),
    (err) => isSandboxDriverError(err) && err.code === "LIMIT_EXCEEDED"
  );

  // Simulate untrusted guest creating symlinks escaping to /etc
  fsMap.set(`${root}/link.txt`, { type: "symlink", symlinkTarget: "/etc/passwd" });
  fsMap.set(`${root}/escape_dir`, { type: "symlink", symlinkTarget: "/etc" });
  fsMap.set(`${root}/escape_dir/passwd`, { type: "file", content: "root:x:0:0" });

  await assert.rejects(
    () => sbx.readFile("link.txt"),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );
  await assert.rejects(
    () => sbx.readFile("escape_dir/passwd"),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );
  await assert.rejects(
    () => sbx.writeFiles({ "link.txt": "overwrite" }),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );
  await assert.rejects(
    () => sbx.writeFiles({ "escape_dir/cron": "evil" }),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );

  // Oversized file detected before reading
  fsMap.set(`${root}/huge.txt`, { type: "file", content: "z".repeat(64) });
  await assert.rejects(
    () => sbx.readFile("huge.txt"),
    (err) => isSandboxDriverError(err) && err.code === "FILE_TOO_LARGE"
  );

  await sbx.close();
});

test("E2B driver cleans up on setup failure, enforces no silent insecure fallback, retries close safely, and redacts secrets", async () => {
  // 1. Setup failure triggers immediate kill cleanup
  const setupFail = createMockE2BSdk({
    async onMakeDir() {
      throw new Error(`disk full with Authorization: Bearer ${E2B_SECRET} and ${ENVD_SECRET}`);
    },
  });
  const d1 = createSandboxDriver({
    id: "e2b",
    credentials: { apiKey: E2B_SECRET },
    Sandbox: setupFail.MockE2BSandbox,
    limits: { closeRetryDelayMs: 0 },
  });
  await assert.rejects(
    () => d1.create({ runId: "run_setup_fail" }),
    (err) => {
      assert.ok(isSandboxDriverError(err));
      const serialized = `${err.message}\n${err.stack}\n${util.inspect(err)}`;
      assert.equal(serialized.includes(E2B_SECRET), false);
      assert.equal(serialized.includes(ENVD_SECRET), false);
      assert.equal(err.cause, undefined);
      return true;
    }
  );
  assert.equal(setupFail.instances[0]._killCalls, 1);

  // 2. Policy violation on returned instance triggers cleanup (no silent insecure fallback)
  const insecurePolicy = createMockE2BSdk({
    instanceProps: { allowInternetAccess: true },
  });
  const d2 = createSandboxDriver({
    id: "e2b",
    credentials: { apiKey: E2B_SECRET },
    Sandbox: insecurePolicy.MockE2BSandbox,
    limits: { closeRetryDelayMs: 0 },
  });
  await assert.rejects(
    () => d2.create({ runId: "run_bad_policy" }),
    (err) => isSandboxDriverError(err) && err.code === "POLICY_NOT_ENFORCED"
  );
  assert.equal(insecurePolicy.instances[0]._killCalls, 1);

  // 3. Safe close retries: fails twice, then succeeds on 3rd attempt; concurrent close coalesces
  let killCount = 0;
  const retryClose = createMockE2BSdk({
    async onKill(n) {
      killCount = n;
      if (n <= 2) throw new Error(`transient 503 for ${E2B_SECRET} / ${TRAFFIC_SECRET}`);
      return true;
    },
  });
  const d3 = createSandboxDriver({
    id: "e2b",
    credentials: { apiKey: E2B_SECRET },
    Sandbox: retryClose.MockE2BSandbox,
    limits: { closeRetries: 1, closeRetryDelayMs: 0 },
  });
  const sbx3 = await d3.create({ runId: "run_retry_close" });

  // First close exhausts 1+1=2 attempts and rejects with redacted error
  await assert.rejects(
    () => Promise.all([sbx3.close(), sbx3.close()]),
    (err) => {
      assert.ok(isSandboxDriverError(err));
      assert.equal(err.code, "CLOSE_FAILED");
      assert.equal(err.retryable, true);
      assert.equal(err.message.includes(E2B_SECRET), false);
      assert.equal(err.message.includes(TRAFFIC_SECRET), false);
      return true;
    }
  );
  assert.equal(killCount, 2);

  // Operations are blocked once close was requested even if close failed
  await assert.rejects(
    () => sbx3.run({ cmd: "pwd" }),
    (err) => isSandboxDriverError(err) && err.code === "SANDBOX_CLOSED"
  );

  // Retrying close succeeds on attempt 3 and becomes idempotent
  await sbx3.close();
  assert.equal(killCount, 3);
  await sbx3.close();
  assert.equal(killCount, 3);

  // 4. Already-deleted 404 on kill is treated as cleanly closed
  const alreadyGone = createMockE2BSdk({
    async onKill() {
      const err = new Error("Sandbox not found");
      err.statusCode = 404;
      throw err;
    },
  });
  const d4 = createSandboxDriver({
    id: "e2b",
    credentials: { apiKey: E2B_SECRET },
    Sandbox: alreadyGone.MockE2BSandbox,
    limits: { closeRetryDelayMs: 0 },
  });
  const sbx4 = await d4.create({ runId: "run_404_close" });
  await sbx4.close();
  assert.equal(alreadyGone.instances[0]._killCalls, 1);

  // 5. Create error redacts both verbatim and URL-encoded secret
  const encodedSecret = encodeURIComponent("e2b_tok/with+chars=secret");
  const createFail = createMockE2BSdk({
    async onCreate() {
      throw new Error(`401 failed with x-api-key: e2b_tok/with+chars=secret & k=${encodedSecret}`);
    },
  });
  const d5 = createSandboxDriver({
    id: "e2b",
    credentials: { apiKey: "e2b_tok/with+chars=secret" },
    Sandbox: createFail.MockE2BSandbox,
  });
  await assert.rejects(
    () => d5.create({ runId: "run_secret_err" }),
    (err) => {
      assert.ok(isSandboxDriverError(err));
      assert.equal(err.message.includes("e2b_tok/with+chars=secret"), false);
      assert.equal(err.message.includes(encodedSecret), false);
      assert.equal(err.cause, undefined);
      return true;
    }
  );
});

test("E2B driver memoizes parallel writeFiles checks, supports deleteFile/listFiles/streaming callbacks, and sweeps orphans", async () => {
  const getInfoCounts = new Map();
  const killedIds = [];
  const activeRecords = [
    {
      sandboxId: "sbx_old_1",
      metadata: { runId: "run_orphan_a" },
      startedAt: new Date(Date.now() - 120_000),
      state: "running",
    },
    {
      sandboxId: "sbx_fresh_2",
      metadata: { runId: "run_orphan_b" },
      startedAt: new Date(Date.now() - 1_000),
      state: "running",
    },
    {
      sandboxId: "sbx_unmanaged_3",
      metadata: {},
      startedAt: new Date(Date.now() - 300_000),
      state: "running",
    },
  ];

  const { MockE2BSandbox, instances } = createMockE2BSdk({
    async onGetInfo(targetPath) {
      getInfoCounts.set(targetPath, (getInfoCounts.get(targetPath) ?? 0) + 1);
      return undefined;
    },
    async onRun(cmdArg, runOpts) {
      runOpts.onStdout("chunk-1 ");
      runOpts.onStdout("chunk-2");
      runOpts.onStderr("warn-1");
      return { exitCode: 0, stdout: undefined, stderr: undefined };
    },
  });

  MockE2BSandbox.list = () => {
    let served = false;
    return {
      get hasNext() {
        return !served;
      },
      async nextItems() {
        served = true;
        return activeRecords;
      },
    };
  };
  MockE2BSandbox.kill = async (sandboxId) => {
    if (sandboxId === "sbx_fail") {
      throw new Error(`boom with ${E2B_SECRET}`);
    }
    killedIds.push(sandboxId);
    return true;
  };

  const driver = createSandboxDriver({
    id: "e2b",
    credentials: { apiKey: E2B_SECRET },
    Sandbox: MockE2BSandbox,
    limits: { closeRetryDelayMs: 0 },
  });
  const sbx = await driver.create({ runId: "run_e2b_ext" });
  const root = "/tmp/cloud-agent-runs/run_e2b_ext";

  getInfoCounts.clear();
  await sbx.writeFiles({
    "src/a.mjs": "export const a = 1;\n",
    "src/b.mjs": "export const b = 2;\n",
    "src/sub/c.mjs": "export const c = 3;\n",
  });
  // Parallel memoization checks workspaceRoot and src only once each.
  assert.equal(getInfoCounts.get(root), 1);
  assert.equal(getInfoCounts.get(`${root}/src`), 1);

  // Add a symlink that listFiles must skip and deleteFile must refuse.
  instances[0]._fsMap.set(`${root}/evil_link`, { type: "symlink", symlinkTarget: "/etc/passwd" });
  assert.deepEqual(await sbx.listFiles(), ["src/a.mjs", "src/b.mjs", "src/sub/c.mjs"]);

  await sbx.deleteFile("src/b.mjs");
  await sbx.deleteFile("src/b.mjs"); // idempotent
  assert.deepEqual(await sbx.listFiles(), ["src/a.mjs", "src/sub/c.mjs"]);

  await assert.rejects(
    () => sbx.deleteFile("evil_link"),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );
  await assert.rejects(
    () => sbx.deleteFile("src"),
    (err) => isSandboxDriverError(err) && err.code === "NOT_A_FILE"
  );

  // Streaming callbacks onStdout / onStderr
  const outChunks = [];
  const errChunks = [];
  const runRes = await sbx.run({
    cmd: "node",
    args: ["-v"],
    onStdout: (c) => outChunks.push(c),
    onStderr: (c) => errChunks.push(c),
  });
  assert.equal(runRes.exitCode, 0);
  assert.deepEqual(outChunks, ["chunk-1 ", "chunk-2"]);
  assert.deepEqual(errChunks, ["warn-1"]);

  // Throwing callback does not fail run()
  const safeRes = await sbx.run({
    cmd: "node",
    args: ["-v"],
    onStdout: () => {
      throw new Error("viewer crash");
    },
  });
  assert.equal(safeRes.exitCode, 0);

  // listActive and sweepOrphans
  const allActive = await driver.listActive();
  assert.equal(allActive.length, 3);
  const filtered = await driver.listActive({ runId: "run_orphan_a" });
  assert.deepEqual(filtered.map((x) => x.id), ["sbx_old_1"]);

  const sweptOld = await driver.sweepOrphans({ maxAgeMs: 60_000 });
  assert.deepEqual(sweptOld.swept, ["sbx_old_1"]);
  assert.deepEqual(sweptOld.failed, []);
  assert.deepEqual(killedIds, ["sbx_old_1"]);

  // Sanitized error reporting in sweepOrphans when kill fails
  activeRecords.push({
    sandboxId: "sbx_fail",
    metadata: { runId: "run_fail" },
    startedAt: new Date(Date.now() - 200_000),
    state: "running",
  });
  const sweptFail = await driver.sweepOrphans({ runId: "run_fail" });
  assert.deepEqual(sweptFail.swept, []);
  assert.equal(sweptFail.failed.length, 1);
  assert.equal(sweptFail.failed[0].id, "sbx_fail");
  assert.equal(sweptFail.failed[0].message.includes(E2B_SECRET), false);

  await sbx.close();
});
