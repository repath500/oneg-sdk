/**
 * Test support for the REST drivers: a guest that runs the drivers' real shell
 * commands in a local temp directory, and the contract every driver must meet.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SandboxDriverError } from "./common.mjs";

export function createGuest() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "oneg-guest-")));
  return {
    dir,
    baseDir: path.join(dir, "runs"),
    /** Runs an argv array directly, or a string through a shell as Daytona does. */
    exec(command, stdin = "") {
      const [file, ...args] = Array.isArray(command) ? command : ["/bin/sh", "-c", command];
      const res = spawnSync(file, args, { input: stdin, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
    },
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export async function rejectsWith(promise, code, secrets = []) {
  let caught;
  await assert.rejects(promise, (err) => {
    caught = err;
    return true;
  });
  assert.ok(caught instanceof SandboxDriverError, String(caught?.stack ?? caught));
  assert.equal(caught.code, code, caught.message);
  for (const secret of secrets) {
    assert.ok(!`${caught.message}${JSON.stringify(caught.details ?? {})}`.includes(secret), "leaked a secret");
  }
  return caught;
}

/**
 * @param {string} name
 * @param {(guest: ReturnType<typeof createGuest>) => {
 *   driver: any,
 *   server: { calls: any[], destroyed: string[], failNext?: (match: (call: any) => boolean, status: number, body?: unknown) => void }
 * }} setup
 */
export function testDriverContract(name, setup) {
  const contract = (title, fn) =>
    test(`${name}: ${title}`, async () => {
      const guest = createGuest();
      try {
        await fn({ guest, ...setup(guest) });
      } finally {
        guest.dispose();
      }
    });

  contract("writes, reads, lists and deletes files", async ({ guest, driver }) => {
    const sandbox = await driver.create({ runId: "run_files" });
    const big = "0123456789abcdé\n".repeat(20_000);
    const files = {
      "a.mjs": "export const x = 1\n",
      "sub/dir/it's $(b) `c`.txt": "q'uo\"te $HOME\n\n",
      "empty.txt": "",
      "ünï/日本.txt": "😀",
      "big.txt": big,
    };
    await sandbox.writeFiles(files);
    for (const [file, content] of Object.entries(files)) assert.equal(await sandbox.readFile(file), content, file);
    assert.deepEqual(await sandbox.listFiles(), Object.keys(files).sort());

    await sandbox.writeFiles({ "big.txt": "small now" });
    assert.equal(await sandbox.readFile("big.txt"), "small now");
    assert.equal(readFileSync(path.join(guest.baseDir, "run_files/a.mjs"), "utf8"), files["a.mjs"]);

    await sandbox.deleteFile("a.mjs");
    await sandbox.deleteFile("a.mjs");
    await rejectsWith(sandbox.readFile("a.mjs"), "FILE_NOT_FOUND");
    await rejectsWith(sandbox.readFile("sub"), "NOT_A_FILE");
    await rejectsWith(sandbox.readFile("../x"), "INVALID_PATH");
    await rejectsWith(sandbox.writeFiles({ "/etc/x": "" }), "INVALID_PATH");
    writeFileSync(path.join(guest.baseDir, "run_files/huge.bin"), Buffer.alloc(1024 * 1024 + 1));
    await rejectsWith(sandbox.readFile("huge.bin"), "FILE_TOO_LARGE");
  });

  contract("writes a full 500-file workspace", async ({ driver }) => {
    const sandbox = await driver.create({ runId: "run_many" });
    const files = Object.fromEntries(
      Array.from({ length: 500 }, (_, i) => [`${"long-directory-name/".repeat(8)}file-${i}.txt`, `content ${i}`])
    );
    await sandbox.writeFiles(files);
    assert.equal((await sandbox.listFiles()).length, 500);
  });

  contract("refuses to follow symlinks", async ({ guest, driver }) => {
    const sandbox = await driver.create({ runId: "run_links" });
    const outside = path.join(guest.dir, "outside.txt");
    writeFileSync(outside, "host");
    symlinkSync(outside, path.join(guest.baseDir, "run_links/leaf"));
    symlinkSync(guest.dir, path.join(guest.baseDir, "run_links/dir"));
    for (const file of ["leaf", "dir/outside.txt"]) {
      await rejectsWith(sandbox.readFile(file), "SYMLINK_ESCAPE");
      await rejectsWith(sandbox.writeFiles({ [file]: "pwned" }), "SYMLINK_ESCAPE");
      await rejectsWith(sandbox.deleteFile(file), "SYMLINK_ESCAPE");
    }
    assert.equal(readFileSync(outside, "utf8"), "host");
  });

  contract("runs argv without shell interpolation", async ({ guest, driver }) => {
    const sandbox = await driver.create({ runId: "run_exec" });
    const args = ["$(touch pwned)", "it's", "a b", "`id`", "; echo no", "*", "", "line\nbreak"];
    const chunks = [];
    const res = await sandbox.run({
      cmd: process.execPath,
      args: ["-e", "console.log(JSON.stringify([process.cwd(), ...process.argv.slice(1)]))", ...args],
      onStdout: (chunk) => chunks.push(chunk),
    });
    const workspace = path.join(guest.baseDir, "run_exec");
    assert.deepEqual(JSON.parse(res.stdout), [workspace, ...args]);
    assert.equal(res.exitCode, 0);
    assert.deepEqual(chunks, [res.stdout]);
    assert.ok(!existsSync(path.join(workspace, "pwned")));

    const failing = await sandbox.run({ cmd: "sh", args: ["-c", "echo out; echo err >&2; exit 7"] });
    assert.deepEqual(failing, { exitCode: 7, stdout: "out\n", stderr: "err\n" });
    assert.equal((await sandbox.run({ cmd: "no-such-command" })).exitCode, 127);
    // A shell builtin is not an executable, so its arguments never get evaluated.
    assert.notEqual((await sandbox.run({ cmd: "eval", args: ["touch pwned"] })).exitCode, 0);
    assert.ok(!existsSync(path.join(workspace, "pwned")));
    await rejectsWith(sandbox.run({ cmd: "echo hi" }), "INVALID_COMMAND");
  });

  contract("keeps the tail of oversized output", async ({ driver }) => {
    const sandbox = await driver.create({ runId: "run_output" });
    const source = "process.stdout.write('é'.repeat(300000) + 'THE END'); process.stderr.write('x'.repeat(10))";
    const { stdout, stderr } = await sandbox.run({ cmd: process.execPath, args: ["-e", source] });
    const [, dropped, tail] = /^\[\.\.\.truncated (\d+) bytes\]\n([^]*)$/.exec(stdout);
    assert.ok(Buffer.byteLength(stdout) <= 256 * 1024);
    assert.ok(tail.endsWith("éTHE END") && !tail.includes("\uFFFD"));
    assert.equal(Number(dropped) + Buffer.byteLength(tail), 600_007);
    assert.equal(stderr, "x".repeat(10));
  });

  contract("honours abort signals", async ({ driver, server }) => {
    const aborted = AbortSignal.abort();
    await rejectsWith(driver.create({ runId: "run_abort", signal: aborted }), "ABORTED");
    assert.equal(server.calls.length, 0);

    const controller = new AbortController();
    await rejectsWith(
      driver.create({ runId: "run_abort", signal: controller.signal, onAllocated: () => controller.abort() }),
      "ABORTED"
    );
    assert.equal(server.destroyed.length, 1, "a half-created sandbox must be destroyed");

    const sandbox = await driver.create({ runId: "run_abort" });
    await rejectsWith(sandbox.run({ cmd: "true", signal: aborted }), "ABORTED");
  });

  contract("close is idempotent, retries, and blocks later use", async ({ driver, server }) => {
    const allocated = [];
    const sandbox = await driver.create({ runId: "run_close", onAllocated: (id) => allocated.push(id) });
    assert.deepEqual(allocated, [sandbox.id]);
    server.failNext((call) => call.method === "DELETE", 503);
    await Promise.all([sandbox.close(), sandbox.close()]);
    await sandbox.close();
    assert.deepEqual(server.destroyed, [sandbox.id]);
    await rejectsWith(sandbox.readFile("a"), "SANDBOX_CLOSED");

    const gone = await driver.create({ runId: "run_gone" });
    server.failNext((call) => call.method === "DELETE", 404);
    await gone.close();
  });

  contract("lists and sweeps only aged sandboxes with a run ID", async ({ driver, server }) => {
    const ids = (rows) => rows.map((row) => row.id).sort();
    // Every mock seeds: old (run_old, 2h), fresh (run_fresh, now), foreign (no run ID, 2h), undated (run_undated).
    assert.deepEqual(ids(await driver.listActive()), ["foreign", "fresh", "old", "undated"]);
    assert.deepEqual(ids(await driver.listActive({ runId: "run_old" })), ["old"]);
    await rejectsWith(driver.listActive({ runId: "a b" }), "INVALID_ARGUMENT");

    assert.deepEqual(await driver.sweepOrphans(), { deleted: ["old"], failed: [] });
    server.failNext((call) => call.method === "DELETE", 500);
    const rest = await driver.sweepOrphans({ maxAgeMs: 0 });
    assert.deepEqual([rest.deleted.length, rest.failed.length], [1, 1]);
    assert.ok(!server.destroyed.includes("foreign"));
  });
}

/** Rows every mock provider seeds for the list/sweep contract test. */
export function seedRows() {
  const old = new Date(Date.now() - 7_200_000).toISOString();
  return new Map([
    ["old", { runId: "run_old", createdAt: old }],
    ["fresh", { runId: "run_fresh", createdAt: new Date().toISOString() }],
    ["foreign", { runId: undefined, createdAt: old }],
    ["undated", { runId: "run_undated", createdAt: undefined }],
  ]);
}

/**
 * Fetch mock: records calls, injects failures, delegates to `route`.
 * `route(call)` returns a JSON-able value, a Response, or undefined for 404.
 */
export function createMockServer(route) {
  const calls = [];
  const destroyed = [];
  const failures = [];
  return {
    calls,
    destroyed,
    failNext: (match, status, body = { error: "injected" }) => failures.push({ match, status, body }),
    async fetch(url, init) {
      const { origin, pathname, searchParams } = new URL(url);
      const isJson = init.headers["Content-Type"] === "application/json";
      const call = {
        method: init.method,
        origin,
        path: pathname,
        query: Object.fromEntries(searchParams),
        headers: init.headers,
        body: isJson ? JSON.parse(init.body) : init.body,
      };
      assert.equal(init.redirect, "error");
      init.signal.throwIfAborted();
      calls.push(call);
      const index = failures.findIndex(({ match }) => match(call));
      if (index >= 0) {
        const [{ status, body }] = failures.splice(index, 1);
        return Response.json(body, { status });
      }
      const result = await route(call);
      if (result instanceof Response) return result;
      return result === undefined ? Response.json({ error: "not found" }, { status: 404 }) : Response.json(result);
    },
  };
}
