import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSandboxSession, SandboxSessionError } from "./session.mjs";

function createMockDriver({ id = "boat", streamOutput = false, failCmd = null } = {}) {
  let created = 0;
  let closed = 0;
  const commands = [];
  const vmFilesById = new Map();

  return {
    id,
    get stats() {
      return { created, closed, commands: [...commands], vmFilesById };
    },
    async create({ runId, onAllocated } = {}) {
      created += 1;
      const vmId = `${id}_vm_${created}`;
      onAllocated?.(vmId);
      const files = new Map();
      vmFilesById.set(vmId, files);
      let isClosed = false;

      return {
        id: vmId,
        async writeFiles(map) {
          if (isClosed) throw new Error("VM is closed");
          for (const [k, v] of Object.entries(map)) files.set(k, v);
        },
        async readFile(relPath) {
          if (isClosed) throw new Error("VM is closed");
          if (!files.has(relPath)) throw new Error(`ENOENT: ${relPath}`);
          return files.get(relPath);
        },
        async deleteFile(relPath) {
          if (isClosed) throw new Error("VM is closed");
          files.delete(relPath);
        },
        async listFiles() {
          if (isClosed) throw new Error("VM is closed");
          return [...files.keys()].sort();
        },
        async run({ cmd, args = [], onStdout, onStderr }) {
          if (isClosed) throw new Error("VM is closed");
          commands.push({ vmId, runId, cmd, args: [...args] });
          if (failCmd && cmd === failCmd) {
            const stderr = `failed: ${cmd}\n`;
            if (streamOutput && onStderr) onStderr(stderr);
            return { exitCode: 2, stdout: "", stderr };
          }
          const stdout = `ran:${cmd} ${args.join(" ")}\n`;
          const stderr = cmd === "warn" ? "warning-msg\n" : "";
          if (streamOutput) {
            if (stdout && onStdout) onStdout(stdout);
            if (stderr && onStderr) onStderr(stderr);
          }
          return { exitCode: 0, stdout, stderr };
        },
        async close() {
          if (isClosed) return;
          isClosed = true;
          closed += 1;
        },
      };
    },
  };
}

function scriptedProvider(steps, { id = "openrouter", upstream = "tencent" } = {}) {
  let idx = 0;
  return {
    id,
    upstream,
    async complete(input) {
      const step = steps[idx++];
      if (!step) {
        return {
          model: input.model,
          usage: { inputTokens: 60, outputTokens: 15 },
          fact: { kind: "done", callId: "", name: "", args: "Done." },
        };
      }
      return typeof step === "function" ? step(input) : step;
    },
  };
}

test("setup command runs once after uploading initial files and cleans up VM on setup failure", async () => {
  const driver = createMockDriver();
  const session = await createSandboxSession({
    sandbox: driver,
    files: { "package.json": '{"name":"demo"}\n' },
    setup: "npm ci --prefer-offline",
  });

  try {
    assert.equal(driver.stats.created, 1);
    assert.equal(driver.stats.closed, 0);
    assert.equal(session.id, "boat_vm_1");
    assert.equal(session.provider, "boat");
    assert.equal(driver.stats.commands.length, 1);
    assert.deepEqual(driver.stats.commands[0].cmd, "npm");
    assert.deepEqual(driver.stats.commands[0].args, ["ci", "--prefer-offline"]);
    assert.equal(session.setupResult.exitCode, 0);
    assert.equal(await session.readFile("package.json"), '{"name":"demo"}\n');
  } finally {
    await session.close();
  }
  assert.equal(driver.stats.closed, 1);

  // Failing setup must destroy the newly booted VM and throw SETUP_FAILED.
  const failingDriver = createMockDriver({ failCmd: "npm" });
  await assert.rejects(
    () =>
      createSandboxSession({
        sandbox: failingDriver,
        files: { "a.txt": "hi\n" },
        setup: ["npm", "ci"],
      }),
    (err) => err instanceof SandboxSessionError && err.code === "SETUP_FAILED" && err.exitCode === 2
  );
  assert.equal(failingDriver.stats.created, 1);
  assert.equal(failingDriver.stats.closed, 1, "failed setup must close VM with zero leaks");
});

test("exec() parses string/array/object commands and invokes stdout/stderr callbacks", async () => {
  for (const streamOutput of [false, true]) {
    const driver = createMockDriver({ streamOutput });
    const session = await createSandboxSession({
      sandbox: driver,
      files: { "index.js": "console.log(1)\n" },
    });

    try {
      const stdoutChunks = [];
      const stderrChunks = [];

      const r1 = await session.exec(`node -e "console.log('hello world')"`, {
        onStdout: (c) => stdoutChunks.push(c),
        onStderr: (c) => stderrChunks.push(c),
      });
      assert.equal(r1.exitCode, 0);
      assert.equal(typeof r1.durationMs, "number");
      assert.deepEqual(driver.stats.commands[0].cmd, "node");
      assert.deepEqual(driver.stats.commands[0].args, ["-e", "console.log('hello world')"]);
      assert.equal(stdoutChunks.join(""), r1.stdout);
      assert.equal(stderrChunks.length, 0);

      const r2 = await session.exec(["warn", "--strict"], {
        onStderr: (c) => stderrChunks.push(c),
      });
      assert.equal(r2.exitCode, 0);
      assert.equal(stderrChunks.join(""), "warning-msg\n");

      const r3 = await session.exec({ cmd: "npm", args: ["test"] });
      assert.equal(r3.exitCode, 0);
      assert.deepEqual(driver.stats.commands[2].cmd, "npm");
      assert.deepEqual(driver.stats.commands[2].args, ["test"]);
    } finally {
      await session.close();
    }
  }
});

test("writeFiles, readFile, deleteFile, listFiles, files copy, and diff()", async () => {
  const driver = createMockDriver();
  const session = await createSandboxSession({
    sandbox: driver,
    files: {
      "a.mjs": "export const a = 1\n",
      "remove.txt": "bye\n",
    },
  });

  try {
    // Shallow copy check: mutating session.files does not affect internal state.
    const snap = session.files;
    snap["a.mjs"] = "mutated";
    assert.equal(session.files["a.mjs"], "export const a = 1\n");

    await session.writeFiles({
      "a.mjs": "export const a = 2\n",
      "src/new.mjs": "export const b = 3\n",
    });
    assert.equal(await session.readFile("a.mjs"), "export const a = 2\n");
    assert.equal(await session.readFile("src/new.mjs"), "export const b = 3\n");

    await session.deleteFile("remove.txt");
    assert.deepEqual(await session.listFiles(), ["a.mjs", "src/new.mjs"]);
    assert.equal(Object.hasOwn(session.files, "remove.txt"), false);

    const patch = session.diff();
    assert.match(patch, /diff --git a\/a\.mjs b\/a\.mjs/);
    assert.match(patch, /-export const a = 1/);
    assert.match(patch, /\+export const a = 2/);
    assert.match(patch, /diff --git a\/remove\.txt b\/remove\.txt[\s\S]*deleted file mode 100644/);
    assert.match(patch, /diff --git a\/src\/new\.mjs b\/src\/new\.mjs[\s\S]*new file mode 100644/);
  } finally {
    await session.close();
  }
});

test("dir loading skips ignored directories, binaries, and symlinks; apply() writes safely and blocks escapes", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "oneg-session-dir-"));
  const outsideDir = mkdtempSync(path.join(tmpdir(), "oneg-session-out-"));

  try {
    mkdirSync(path.join(workDir, ".git"), { recursive: true });
    mkdirSync(path.join(workDir, "node_modules/pkg"), { recursive: true });
    mkdirSync(path.join(workDir, "dist"), { recursive: true });
    mkdirSync(path.join(workDir, "src"), { recursive: true });

    writeFileSync(path.join(workDir, "keep.txt"), "keep\n");
    writeFileSync(path.join(workDir, "src/app.mjs"), "export const v = 1\n");
    writeFileSync(path.join(workDir, "old.txt"), "to-be-deleted\n");
    writeFileSync(path.join(workDir, ".git/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(workDir, "node_modules/pkg/index.js"), "module.exports = 1\n");
    writeFileSync(path.join(workDir, "dist/bundle.js"), "compiled\n");
    writeFileSync(path.join(workDir, "binary.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(path.join(outsideDir, "secret.txt"), "do-not-touch\n");
    symlinkSync(path.join(outsideDir, "secret.txt"), path.join(workDir, "link.txt"));

    const driver = createMockDriver();
    const session = await createSandboxSession({
      sandbox: driver,
      dir: workDir,
    });

    try {
      assert.deepEqual(Object.keys(session.files).sort(), ["keep.txt", "old.txt", "src/app.mjs"]);

      await session.writeFiles({
        "src/app.mjs": "export const v = 2\n",
        "src/added.mjs": "export const added = true\n",
      });
      await session.deleteFile("old.txt");

      const applied = await session.apply();
      assert.deepEqual(applied.written, ["src/added.mjs", "src/app.mjs"]);
      assert.deepEqual(applied.deleted, ["old.txt"]);
      assert.equal(readFileSync(path.join(workDir, "src/app.mjs"), "utf8"), "export const v = 2\n");
      assert.equal(readFileSync(path.join(workDir, "src/added.mjs"), "utf8"), "export const added = true\n");
      assert.equal(existsSync(path.join(workDir, "old.txt")), false);
      assert.equal(readFileSync(path.join(workDir, "keep.txt"), "utf8"), "keep\n");

      // Path traversal rejected on writeFiles.
      await assert.rejects(
        () => session.writeFiles({ "../escape.txt": "evil" }),
        (err) => err instanceof SandboxSessionError && err.code === "INVALID_PATH"
      );

      // Symlink escape on apply() is blocked for both symlinked files and symlinked directories.
      const symlinkTargetDir = mkdtempSync(path.join(tmpdir(), "oneg-session-sym-"));
      try {
        symlinkSync(outsideDir, path.join(symlinkTargetDir, "sub"));
        await session.writeFiles({ "sub/pwn.txt": "nope" });

        await assert.rejects(
          () => session.apply(symlinkTargetDir),
          (err) => err instanceof SandboxSessionError && err.code === "SYMLINK_ESCAPE"
        );
        assert.equal(existsSync(path.join(outsideDir, "pwn.txt")), false);
      } finally {
        rmSync(symlinkTargetDir, { recursive: true, force: true });
      }
    } finally {
      await session.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("multiple session.run() tasks share ONE warm VM (created === 1, closed === 0 until session.close())", async () => {
  const driver = createMockDriver();
  const session = await createSandboxSession({
    sandbox: driver,
    files: {
      "math.mjs": "export const add = (a, b) => a - b\n",
    },
    setup: "npm ci",
  });

  try {
    assert.equal(driver.stats.created, 1);
    assert.equal(driver.stats.closed, 0);

    // Task 1: Fix add() in math.mjs and run an exec check + test verification.
    const res1 = await session.run("Fix add() in math.mjs", {
      model: "openrouter/tencent/hy4.1-flash",
      provider: scriptedProvider([
        {
          model: "tencent/hy4.1-flash",
          usage: { inputTokens: 80, outputTokens: 25 },
          fact: {
            kind: "call",
            callId: "c1",
            name: "apply_patch",
            args: JSON.stringify({
              path: "math.mjs",
              before: "export const add = (a, b) => a - b\n",
              after: "export const add = (a, b) => a + b\n",
            }),
          },
        },
        {
          model: "tencent/hy4.1-flash",
          usage: { inputTokens: 90, outputTokens: 15 },
          fact: {
            kind: "call",
            callId: "c2",
            name: "exec",
            args: JSON.stringify({ cmd: "node", args: ["--version"] }),
          },
        },
        {
          model: "tencent/hy4.1-flash",
          usage: { inputTokens: 95, outputTokens: 10 },
          fact: { kind: "done", callId: "", name: "", args: "Fixed add()." },
        },
      ]),
      test: "node --version",
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.verified, true);
    assert.equal(driver.stats.created, 1, "Task 1 must reuse the existing session VM");
    assert.equal(driver.stats.closed, 0, "Task 1 must NEVER close the session VM");
    assert.equal(session.files["math.mjs"], "export const add = (a, b) => a + b\n");
    assert.equal(await session.readFile("math.mjs"), "export const add = (a, b) => a + b\n");

    // Task 2: Runs against the updated math.mjs from Task 1 AND creates a new file on the SAME VM.
    const res2 = await session.run("Add mul() and create helper.mjs", {
      model: "openrouter/tencent/hy4.1-flash",
      provider: scriptedProvider([
        {
          model: "tencent/hy4.1-flash",
          usage: { inputTokens: 80, outputTokens: 25 },
          fact: {
            kind: "call",
            callId: "c3",
            name: "apply_patch",
            args: JSON.stringify({
              path: "math.mjs",
              before: "export const add = (a, b) => a + b\n",
              after: "export const add = (a, b) => a + b\nexport const mul = (a, b) => a * b\n",
            }),
          },
        },
        {
          model: "tencent/hy4.1-flash",
          usage: { inputTokens: 85, outputTokens: 20 },
          fact: {
            kind: "call",
            callId: "c4",
            name: "write_file",
            args: JSON.stringify({
              path: "helper.mjs",
              text: "export const id = x => x\n",
            }),
          },
        },
        {
          model: "tencent/hy4.1-flash",
          usage: { inputTokens: 90, outputTokens: 10 },
          fact: { kind: "done", callId: "", name: "", args: "Added mul() and helper.mjs." },
        },
      ]),
      test: "node --version",
    });

    assert.equal(res2.ok, true);
    assert.equal(res2.verified, true);
    assert.equal(driver.stats.created, 1, "Task 2 must STILL reuse the exact same VM");
    assert.equal(driver.stats.closed, 0, "Task 2 must STILL never close the VM");
    assert.equal(
      session.files["math.mjs"],
      "export const add = (a, b) => a + b\nexport const mul = (a, b) => a * b\n"
    );
    assert.equal(session.files["helper.mjs"], "export const id = x => x\n");
    assert.equal(await session.readFile("helper.mjs"), "export const id = x => x\n");

    const fullDiff = session.diff();
    assert.match(fullDiff, /-export const add = \(a, b\) => a - b/);
    assert.match(fullDiff, /\+export const add = \(a, b\) => a \+ b/);
    assert.match(fullDiff, /\+export const mul = \(a, b\) => a \* b/);
    assert.match(fullDiff, /new file mode 100644[\s\S]*\+export const id = x => x/);
  } finally {
    await session.close();
  }

  assert.equal(driver.stats.created, 1);
  assert.equal(driver.stats.closed, 1, "VM is closed exactly once when session.close() runs");
});

test("session.run() passes verifyMode defaults, syncs deletions, and works with injected runAgentFn", async () => {
  const driver = createMockDriver();
  const seenCalls = [];

  const session = await createSandboxSession({
    sandbox: driver,
    files: {
      "keep.txt": "v1\n",
      "drop.txt": "remove me\n",
    },
    runAgentFn: async (task, opts) => {
      seenCalls.push({ task, verifyMode: opts.verifyMode, sandboxId: opts.sandbox.id, files: opts.files });
      // Simulate borrowing VM and closing the borrowed handle (must be a no-op).
      const borrowed = await opts.sandbox.create({ runId: "fake_run" });
      await borrowed.close();
      return {
        ok: true,
        patch: [
          "diff --git a/drop.txt b/drop.txt",
          "deleted file mode 100644",
          "--- a/drop.txt",
          "+++ /dev/null",
          "@@ -1,1 +0,0 @@",
          "-remove me",
          "diff --git a/keep.txt b/keep.txt",
          "--- a/keep.txt",
          "+++ b/keep.txt",
          "@@ -1,1 +1,1 @@",
          "-v1",
          "+v2",
          "",
        ].join("\n"),
      };
    },
  });

  try {
    await session.run("Clean up files");
    assert.equal(seenCalls[0].verifyMode, "none");
    assert.equal(driver.stats.created, 1);
    assert.equal(driver.stats.closed, 0);
    assert.deepEqual(await session.listFiles(), ["keep.txt"]);
    assert.equal(await session.readFile("keep.txt"), "v2\n");

    await session.run("Run with test", { test: "npm test" });
    assert.equal(seenCalls[1].verifyMode, "reuse");
    assert.equal(driver.stats.created, 1);
    assert.equal(driver.stats.closed, 0);
  } finally {
    await session.close();
  }
  assert.equal(driver.stats.closed, 1);
});

test("resolves sandbox shorthand via custom resolveSandbox and cleans up via Symbol.asyncDispose", async () => {
  const driver = createMockDriver({ id: "boat" });
  const resolvedArgs = [];
  const session = await createSandboxSession({
    sandbox: "boat:small",
    env: { BOAT_API_KEY: "test_key" },
    resolveSandbox: (input, ctx) => {
      resolvedArgs.push({ input, ctx });
      return driver;
    },
    files: { "a.txt": "hello" },
  });

  assert.equal(typeof session[Symbol.asyncDispose], "function");
  assert.equal(session[Symbol.asyncDispose], session.close);
  assert.equal(resolvedArgs[0].input, "boat:small");
  assert.equal(resolvedArgs[0].ctx.env.BOAT_API_KEY, "test_key");
  assert.equal(driver.stats.created, 1);
  assert.equal(driver.stats.closed, 0);

  await session[Symbol.asyncDispose]();
  assert.equal(driver.stats.closed, 1);
  // Idempotent close.
  await session.close();
  assert.equal(driver.stats.closed, 1);

  // Operations on live VM after close reject with SESSION_CLOSED, while diff() still works.
  await assert.rejects(
    () => session.exec("echo hi"),
    (err) => err instanceof SandboxSessionError && err.code === "SESSION_CLOSED"
  );
  await assert.rejects(
    () => session.run("do something"),
    (err) => err instanceof SandboxSessionError && err.code === "SESSION_CLOSED"
  );
  assert.equal(session.diff(), "");
});

test("session.run() losslessly applies patches with missing trailing newlines and empty files", async () => {
  const driver = createMockDriver();
  const session = await createSandboxSession({
    sandbox: driver,
    files: {
      "noeol.txt": "line1\nline2",
      "empty_del.txt": "",
    },
    runAgentFn: async () => ({
      ok: true,
      patch: [
        "diff --git a/empty_add.txt b/empty_add.txt",
        "new file mode 100644",
        "diff --git a/empty_del.txt b/empty_del.txt",
        "deleted file mode 100644",
        "diff --git a/noeol.txt b/noeol.txt",
        "--- a/noeol.txt",
        "+++ b/noeol.txt",
        "@@ -1,2 +1,2 @@",
        " line1",
        "-line2",
        "\\ No newline at end of file",
        "+line2_updated",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    }),
  });

  try {
    await session.run("Update files with edge-case line endings");
    assert.equal(session.files["noeol.txt"], "line1\nline2_updated");
    assert.equal(session.files["empty_add.txt"], "");
    assert.equal(Object.hasOwn(session.files, "empty_del.txt"), false);
    assert.equal(await session.readFile("noeol.txt"), "line1\nline2_updated");
    assert.equal(await session.readFile("empty_add.txt"), "");
  } finally {
    await session.close();
  }
  assert.equal(driver.stats.closed, 1);
});
