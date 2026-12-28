import test from "node:test";
import assert from "node:assert/strict";
import { createSandboxDriver, isSandboxDriverError } from "./index.mjs";

/**
 * In-memory offline mock for the Docker CLI (`execFile`) simulating container lifecycle,
 * workspace filesystem, stat/mkdir/tee/cat/rm/find, and command execution.
 */
function createMockDocker(hooks = {}) {
  const calls = [];
  /** @type {Map<string, { id: string, runId: string, createdAt: string, fs: Map<string, { type: 'file' | 'dir' | 'symlink', content?: string }> }>} */
  const containers = new Map();
  let nextSeq = 1;

  function ensureParents(fsMap, absPath) {
    const parts = absPath.split("/").filter(Boolean);
    let cur = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur += `/${parts[i]}`;
      if (!fsMap.has(cur)) fsMap.set(cur, { type: "dir" });
    }
  }

  async function execFile(bin, args, opts = {}) {
    calls.push({ bin, args: [...args], opts });
    if (hooks.onExec) {
      const override = await hooks.onExec(bin, args, opts, containers);
      if (override !== undefined) return override;
    }

    const sub = args[0];
    if (sub === "run") {
      const id = `cid_${String(nextSeq++).padStart(12, "0")}`;
      let runId = "";
      let createdAt = String(Date.now());
      for (let i = 0; i < args.length - 1; i += 1) {
        if (args[i] === "--label") {
          const val = args[i + 1];
          if (val.startsWith("cloud-agent.runId=")) runId = val.slice("cloud-agent.runId=".length);
          if (val.startsWith("cloud-agent.createdAt=")) createdAt = val.slice("cloud-agent.createdAt=".length);
        }
      }
      const fs = new Map([
        ["/", { type: "dir" }],
        ["/tmp", { type: "dir" }],
      ]);
      if (hooks.seedFs) hooks.seedFs(fs, id);
      containers.set(id, { id, runId, createdAt, fs });
      return { exitCode: 0, stdout: `${id}\n`, stderr: "" };
    }

    if (sub === "rm") {
      const cid = args[args.length - 1];
      if (!containers.has(cid)) {
        return { exitCode: 1, stdout: "", stderr: `Error response from daemon: No such container: ${cid}\n` };
      }
      containers.delete(cid);
      return { exitCode: 0, stdout: `${cid}\n`, stderr: "" };
    }

    if (sub === "ps") {
      const lines = [];
      for (const c of containers.values()) {
        lines.push(`${c.id}\t${c.runId}\t${c.createdAt}\trunning`);
      }
      return { exitCode: 0, stdout: lines.join("\n") + (lines.length ? "\n" : ""), stderr: "" };
    }

    if (sub === "exec") {
      let idx = 1;
      let cwd;
      while (idx < args.length && args[idx].startsWith("-")) {
        if (args[idx] === "-w") {
          cwd = args[idx + 1];
          idx += 2;
        } else {
          idx += 1;
        }
      }
      const cid = args[idx++];
      const container = containers.get(cid);
      if (!container) {
        return { exitCode: 1, stdout: "", stderr: `Error: No such container: ${cid}` };
      }
      const cmd = args[idx];
      const rest = args.slice(idx + 1);

      if (cmd === "stat") {
        const target = rest[rest.length - 1];
        const entry = container.fs.get(target);
        if (!entry) {
          return { exitCode: 1, stdout: "", stderr: `stat: cannot stat '${target}': No such file or directory\n` };
        }
        const kind =
          entry.type === "dir"
            ? "directory"
            : entry.type === "symlink"
              ? "symbolic link"
              : "regular file";
        const size = entry.type === "file" ? Buffer.byteLength(entry.content ?? "", "utf8") : 0;
        return { exitCode: 0, stdout: `${kind}:${size}\n`, stderr: "" };
      }

      if (cmd === "mkdir") {
        const dirs = rest.filter((a) => a !== "-p" && a !== "--");
        for (const d of dirs) {
          ensureParents(container.fs, `${d}/_`);
          container.fs.set(d, { type: "dir" });
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }

      if (cmd === "tee") {
        const target = rest[rest.length - 1];
        ensureParents(container.fs, target);
        container.fs.set(target, { type: "file", content: String(opts.input ?? "") });
        return { exitCode: 0, stdout: "", stderr: "" };
      }

      if (cmd === "cat") {
        const target = rest[rest.length - 1];
        const entry = container.fs.get(target);
        if (!entry || entry.type !== "file") {
          return { exitCode: 1, stdout: "", stderr: `cat: ${target}: No such file or directory\n` };
        }
        return { exitCode: 0, stdout: entry.content ?? "", stderr: "" };
      }

      if (cmd === "rm") {
        const target = rest[rest.length - 1];
        container.fs.delete(target);
        return { exitCode: 0, stdout: "", stderr: "" };
      }

      if (cmd === "find") {
        const root = rest[0];
        const prefix = `${root}/`;
        const matches = [];
        for (const [p, entry] of container.fs.entries()) {
          if (entry.type === "file" && p.startsWith(prefix)) matches.push(p);
        }
        return { exitCode: 0, stdout: matches.join("\0") + (matches.length ? "\0" : ""), stderr: "" };
      }

      if (hooks.onCommand) {
        return hooks.onCommand({ cid, cwd, cmd, args: rest, opts, container });
      }
      return { exitCode: 0, stdout: `ran:${cmd} ${rest.join(" ")}\n`, stderr: "" };
    }

    return { exitCode: 1, stdout: "", stderr: `unsupported docker subcommand: ${sub}` };
  }

  return { execFile, calls, containers };
}

test("Docker driver spawns isolated container with strict flags, writes/reads/deletes/lists files, and closes cleanly", async () => {
  const { execFile, calls, containers } = createMockDocker();
  const driver = createSandboxDriver({
    id: "docker",
    image: "node:22-alpine",
    memory: "256m",
    cpus: 1.5,
    pidsLimit: 64,
    execFile,
    limits: { closeRetryDelayMs: 0 },
  });

  assert.equal(driver.id, "docker");

  let allocatedId = null;
  const sbx = await driver.create({
    runId: "run_docker_01",
    timeoutMs: 90_000,
    onAllocated: (id) => {
      allocatedId = id;
    },
  });
  assert.equal(sbx.id, allocatedId);
  assert.equal(containers.size, 1);

  const runCall = calls[0];
  assert.equal(runCall.bin, "docker");
  assert.deepEqual(runCall.args.slice(0, 8), [
    "run",
    "-d",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=256m",
    "--cpus=1.5",
    "--pids-limit=64",
  ]);
  assert.ok(runCall.args.includes("cloud-agent.managed=true"));
  assert.ok(runCall.args.includes("cloud-agent.runId=run_docker_01"));
  assert.equal(runCall.args[runCall.args.length - 3], "node:22-alpine");
  assert.equal(runCall.args[runCall.args.length - 2], "sleep");
  assert.equal(runCall.args[runCall.args.length - 1], "90");

  await sbx.writeFiles({
    "src/app.mjs": "export const v = 'ok';\n",
    "README.md": "hello 🐳\n",
  });
  assert.equal(await sbx.readFile("src/app.mjs"), "export const v = 'ok';\n");
  assert.equal(await sbx.readFile("README.md"), "hello 🐳\n");

  // Symlink is skipped by listFiles and refused by read/write/delete
  const container = containers.get(sbx.id);
  container.fs.set("/tmp/cloud-agent-runs/run_docker_01/escape", { type: "symlink" });
  assert.deepEqual(await sbx.listFiles(), ["README.md", "src/app.mjs"]);

  await assert.rejects(
    () => sbx.readFile("escape"),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );
  await assert.rejects(
    () => sbx.deleteFile("escape"),
    (err) => isSandboxDriverError(err) && err.code === "SYMLINK_ESCAPE"
  );
  await assert.rejects(
    () => sbx.writeFiles({ "../outside.txt": "bad" }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_PATH"
  );

  await sbx.deleteFile("README.md");
  await sbx.deleteFile("README.md"); // idempotent
  assert.deepEqual(await sbx.listFiles(), ["src/app.mjs"]);

  await sbx.close();
  assert.equal(containers.size, 0);
  await sbx.close(); // idempotent

  await assert.rejects(
    () => sbx.readFile("src/app.mjs"),
    (err) => isSandboxDriverError(err) && err.code === "SANDBOX_CLOSED"
  );
});

test("Docker driver runs shell-free commands, streams callbacks, bounds output, handles timeouts/non-zero exits, and sweeps orphans", async () => {
  const { execFile, calls, containers } = createMockDocker({
    async onCommand({ cmd, args }) {
      if (cmd === "fail") {
        const err = new Error("exit 3");
        err.code = 3;
        err.stdout = "out-before-fail";
        err.stderr = "E".repeat(200);
        throw err;
      }
      if (cmd === "hang") {
        const err = new Error("killed");
        err.killed = true;
        throw err;
      }
      return { exitCode: 0, stdout: `${cmd}:${args.join("|")}`, stderr: "warn" };
    },
  });

  const driver = createSandboxDriver({
    id: "docker",
    execFile,
    limits: { maxOutputBytes: 48, closeRetryDelayMs: 0 },
  });

  const sbx1 = await driver.create({ runId: "run_d_cmd_1" });
  const sbx2 = await driver.create({ runId: "run_d_cmd_2" });
  containers.get(sbx1.id).createdAt = String(Date.now() - 120_000);
  containers.get(sbx2.id).createdAt = String(Date.now() - 1_000);

  const stdoutChunks = [];
  const stderrChunks = [];
  const ok = await sbx1.run({
    cmd: "node",
    args: ["-e", "console.log('a; rm -rf /')"],
    timeoutMs: 5000,
    onStdout: (c) => stdoutChunks.push(c),
    onStderr: (c) => stderrChunks.push(c),
  });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout, "node:-e|console.log('a; rm -rf /')");
  assert.deepEqual(stdoutChunks, ["node:-e|console.log('a; rm -rf /')"]);
  assert.deepEqual(stderrChunks, ["warn"]);

  const execCall = calls.at(-1);
  assert.deepEqual(execCall.args, [
    "exec",
    "-w",
    "/tmp/cloud-agent-runs/run_d_cmd_1",
    sbx1.id,
    "node",
    "-e",
    "console.log('a; rm -rf /')",
  ]);

  // Non-zero exit normalized with bounded stderr
  const failed = await sbx1.run({ cmd: "fail" });
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.stdout, "out-before-fail");
  assert.ok(Buffer.byteLength(failed.stderr, "utf8") <= 48);
  assert.match(failed.stderr, /\[output truncated\]$/);

  // Timeout error normalized
  await assert.rejects(
    () => sbx1.run({ cmd: "hang", timeoutMs: 200 }),
    (err) => isSandboxDriverError(err) && err.code === "TIMEOUT" && err.retryable === true
  );

  // Pre-aborted signal rejected
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => sbx1.run({ cmd: "node", signal: ac.signal }),
    (err) => isSandboxDriverError(err) && err.code === "ABORTED"
  );

  // listActive + sweepOrphans
  const active = await driver.listActive();
  assert.equal(active.length, 2);
  const swept = await driver.sweepOrphans({ maxAgeMs: 60_000 });
  assert.deepEqual(swept.swept, [sbx1.id]);
  assert.deepEqual(swept.failed, []);
  assert.equal(containers.has(sbx1.id), false);
  assert.equal(containers.has(sbx2.id), true);

  await sbx2.close();
});

test("Docker driver cleans up container on setup failure and rejects invalid/insecure config", async () => {
  assert.throws(
    () => createSandboxDriver({ id: "docker", allowInternetAccess: true }),
    (err) => isSandboxDriverError(err) && err.code === "POLICY_VIOLATION"
  );
  assert.throws(
    () => createSandboxDriver({ id: "docker", memory: "unlimited" }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_CONFIG"
  );
  assert.throws(
    () => createSandboxDriver({ id: "docker", image: "--privileged" }),
    (err) => isSandboxDriverError(err) && err.code === "INVALID_CONFIG"
  );

  const { execFile, containers } = createMockDocker({
    async onExec(_bin, args) {
      if (args[0] === "exec" && args.includes("mkdir")) {
        return { exitCode: 1, stdout: "", stderr: "permission denied" };
      }
      return undefined;
    },
  });
  const driver = createSandboxDriver({
    id: "docker",
    execFile,
    limits: { closeRetryDelayMs: 0 },
  });
  await assert.rejects(
    () => driver.create({ runId: "run_fail_setup" }),
    (err) => isSandboxDriverError(err) && err.code === "SETUP_FAILED" && err.details?.cleanupFailed === false
  );
  // Container was force-removed on setup failure
  assert.equal(containers.size, 0);
});
