import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { createSandboxPool, SandboxPoolError } from "./pool.mjs";
import { oneg } from "../oneg.mjs";

function createMockDriver(options = {}) {
  const {
    id = "boat",
    bootDelayMs = 0,
    ignoreSignal = false,
    failCount = 0,
    failAlways = false,
    includeManagement = false,
  } = options;

  let created = 0;
  let closed = 0;
  let attempts = 0;
  const openIds = new Set();
  const events = [];

  const driver = {
    id,
    get stats() {
      return {
        created,
        closed,
        attempts,
        open: openIds.size,
        openIds: [...openIds],
        events: [...events],
      };
    },
    async create({ runId, signal, onAllocated } = {}) {
      attempts += 1;
      events.push(`attempt:${runId}`);

      if (bootDelayMs > 0) {
        if (ignoreSignal) {
          await sleep(bootDelayMs);
        } else {
          await sleep(bootDelayMs, undefined, { signal });
        }
      } else if (!ignoreSignal && signal?.aborted) {
        throw new Error("aborted");
      }

      if (failAlways || attempts <= failCount) {
        events.push(`fail:${runId}`);
        throw new Error(`boot failed on attempt ${attempts}`);
      }

      created += 1;
      const vmId = `${id}_vm_${created}`;
      openIds.add(vmId);
      events.push(`create:${vmId}`);
      onAllocated?.(vmId);

      const files = new Map();
      let vmClosed = false;
      return {
        id: vmId,
        async writeFiles(map) {
          for (const [k, v] of Object.entries(map)) files.set(k, v);
        },
        async readFile(p) {
          if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
          return files.get(p);
        },
        async run({ cmd }) {
          events.push(`run:${vmId}:${cmd}`);
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        },
        async close() {
          if (vmClosed) return;
          vmClosed = true;
          closed += 1;
          openIds.delete(vmId);
          events.push(`close:${vmId}`);
        },
      };
    },
  };

  if (includeManagement) {
    driver.listActive = async (filter) => [{ id: "boat_vm_active", filter }];
    driver.sweepOrphans = async (opts) => ({ deleted: ["boat_vm_orphan"], failed: [], opts });
  }

  return driver;
}

test("createSandboxPool validates driver and options", () => {
  assert.throws(
    () => createSandboxPool(null),
    (err) => err instanceof SandboxPoolError && err.code === "INVALID_DRIVER"
  );
  assert.throws(
    () => createSandboxPool({ id: "boat" }),
    (err) => err instanceof SandboxPoolError && err.code === "INVALID_DRIVER"
  );

  const driver = createMockDriver();
  assert.throws(
    () => createSandboxPool(driver, { minWarm: -1 }),
    (err) => err instanceof SandboxPoolError && err.code === "INVALID_CONFIG"
  );
  assert.throws(
    () => createSandboxPool(driver, { minWarm: 33 }),
    (err) => err instanceof SandboxPoolError && err.code === "INVALID_CONFIG"
  );
  assert.throws(
    () => createSandboxPool(driver, { minWarm: 4, maxWarm: 2 }),
    (err) => err instanceof SandboxPoolError && err.code === "INVALID_CONFIG"
  );
  assert.throws(
    () => createSandboxPool(driver, { idleTtlMs: 500 }),
    (err) => err instanceof SandboxPoolError && err.code === "INVALID_CONFIG"
  );
  assert.throws(
    () => createSandboxPool(driver, { onBootError: "nope" }),
    (err) => err instanceof SandboxPoolError && err.code === "INVALID_CONFIG"
  );
});

test("instant 0 ms pool hits, onAllocated callback, and background replenishment", async () => {
  const driver = createMockDriver({ bootDelayMs: 40 });
  const pool = createSandboxPool(driver, { minWarm: 2, maxWarm: 4 });

  try {
    await pool.warm();
    assert.equal(pool.stats().provider, "boat");
    assert.equal(pool.stats().warm, 2);
    assert.equal(pool.stats().booting, 0);
    assert.equal(driver.stats.created, 2);

    const allocated = [];
    const t0 = performance.now();
    const vm1 = await pool.create({
      runId: "run_1",
      onAllocated: (id) => allocated.push(id),
    });
    const elapsedMs = performance.now() - t0;

    // Popping a pre-warmed VM should be essentially 0 ms (far below the 40 ms boot delay).
    assert.ok(elapsedMs < 20, `expected instant pool hit, took ${elapsedMs.toFixed(2)}ms`);
    assert.deepEqual(allocated, [vm1.id]);
    assert.equal(pool.stats().hits, 1);
    assert.equal(pool.stats().misses, 0);
    assert.equal(pool.stats().warm, 1);
    assert.equal(pool.stats().booting, 1, "should immediately start replenishing back to minWarm");

    // Wait for background replenishment to finish and verify pool is back at minWarm=2.
    await sleep(70);
    assert.equal(pool.stats().warm, 2);
    assert.equal(pool.stats().booting, 0);

    const vm2 = await pool.create({ runId: "run_2" });
    assert.equal(pool.stats().hits, 2);
    await vm1.close();
    await vm2.close();
  } finally {
    await pool.close();
  }

  assert.equal(driver.stats.open, 0);
  assert.equal(driver.stats.created, driver.stats.closed);
});

test("warm(count) eagerly boots up to maxWarm and caps excess count", async () => {
  const driver = createMockDriver({ bootDelayMs: 15 });
  const pool = createSandboxPool(driver, { minWarm: 0, maxWarm: 3 });

  try {
    assert.equal(pool.stats().warm, 0);
    assert.equal(pool.stats().booting, 0);

    await pool.warm(5); // capped at maxWarm = 3
    assert.equal(pool.stats().warm, 3);
    assert.equal(pool.stats().booting, 0);
    assert.equal(driver.stats.created, 3);

    // Calling warm(2) when already at 3 does not boot more VMs.
    await pool.warm(2);
    assert.equal(pool.stats().warm, 3);
    assert.equal(driver.stats.created, 3);
  } finally {
    await pool.close();
  }

  assert.equal(driver.stats.created, 3);
  assert.equal(driver.stats.closed, 3);
});

test("idle TTL eviction closes expired VMs via periodic sweep and on create()", async () => {
  let fakeNow = 10_000;
  const driver = createMockDriver({ bootDelayMs: 5 });
  const pool = createSandboxPool(driver, {
    minWarm: 0,
    maxWarm: 4,
    idleTtlMs: 2_000,
    sweepIntervalMs: 20,
    now: () => fakeNow,
  });

  try {
    await pool.warm(2);
    assert.equal(pool.stats().warm, 2);
    assert.equal(driver.stats.open, 2);

    // Advance clock past idleTtlMs and allow periodic sweep to run.
    fakeNow += 2_500;
    await sleep(50);

    assert.equal(pool.stats().warm, 0);
    assert.equal(pool.stats().expired, 2);
    assert.equal(driver.stats.closed, 2);
    assert.equal(driver.stats.open, 0);

    // Warm 1 VM, then expire it BEFORE the next sweep tick and call create():
    // create() must evict the expired VM and fall back to a fresh VM.
    await pool.warm(1);
    assert.equal(pool.stats().warm, 1);
    const expiredId = driver.stats.openIds[0];

    fakeNow += 2_500;
    const freshVm = await pool.create({ runId: "run_fresh" });
    assert.notEqual(freshVm.id, expiredId);
    assert.equal(pool.stats().expired, 3);
    assert.equal(pool.stats().misses, 1);
    await freshVm.close();
  } finally {
    await pool.close();
  }

  assert.equal(driver.stats.open, 0);
  assert.equal(driver.stats.created, driver.stats.closed);
});

test("abort signal handling prevents leaks when pre-aborted or aborted mid-wait", async () => {
  const driver = createMockDriver({ bootDelayMs: 60 });
  const pool = createSandboxPool(driver, { minWarm: 1, maxWarm: 4 });

  try {
    // Wait for initial warm VM
    await pool.warm(1);

    // 1. Pre-aborted signal must reject immediately without popping the warm VM.
    const preAborted = new AbortController();
    preAborted.abort(new Error("already cancelled"));
    await assert.rejects(
      () => pool.create({ runId: "run_pre_abort", signal: preAborted.signal }),
      (err) => err instanceof SandboxPoolError && err.code === "ABORTED"
    );
    assert.equal(pool.stats().warm, 1, "warm VM must remain untouched on pre-aborted create");

    // Consume the warm VM so replenishment starts an in-flight 60ms boot.
    const vm1 = await pool.create({ runId: "run_consume" });
    assert.equal(pool.stats().warm, 0);
    assert.equal(pool.stats().booting, 1);

    // 2. Abort while waiting on the in-flight boot.
    const midAbort = new AbortController();
    setTimeout(() => midAbort.abort(new Error("cancelled mid-wait")), 15);
    await assert.rejects(
      () => pool.create({ runId: "run_mid_abort", signal: midAbort.signal }),
      (err) => err instanceof SandboxPoolError && err.code === "ABORTED"
    );

    // Wait for the in-flight boot to finish; it should safely return to the idle pool.
    await sleep(90);
    assert.ok(pool.stats().warm >= 1, "unclaimed boot should return cleanly to idle pool");
    await vm1.close();
  } finally {
    await pool.close();
  }

  assert.equal(driver.stats.open, 0);
  assert.equal(driver.stats.created, driver.stats.closed);
});

test("close() cleans up every idle and in-flight booting VM (zero orphans even if driver ignores signal)", async () => {
  // Driver ignores AbortSignal and resolves 50ms later, simulating a cloud API
  // whose create call already succeeded on the server right as close() ran.
  const driver = createMockDriver({ bootDelayMs: 50, ignoreSignal: true });
  const pool = createSandboxPool(driver, { minWarm: 3, maxWarm: 4 });

  // Close immediately while all 3 background boots are still in flight.
  await sleep(10);
  assert.equal(pool.stats().booting, 3);

  await pool.close();
  // Calling close() again must be idempotent.
  await pool.close();

  assert.equal(pool.stats().closed, true);
  assert.equal(pool.stats().warm, 0);
  assert.equal(pool.stats().booting, 0);
  assert.equal(driver.stats.created, 3);
  assert.equal(driver.stats.closed, 3, "every in-flight VM must be closed with zero orphans");
  assert.equal(driver.stats.open, 0);

  // Calling create() or warm() after close() must throw POOL_CLOSED.
  await assert.rejects(
    () => pool.create({ runId: "after_close" }),
    (err) => err instanceof SandboxPoolError && err.code === "POOL_CLOSED"
  );
  await assert.rejects(
    () => pool.warm(1),
    (err) => err instanceof SandboxPoolError && err.code === "POOL_CLOSED"
  );
});

test("background boot errors and boot timeouts report via onBootError without unhandled rejections", async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);

  try {
    // Case 1: driver fails first 2 boots (initial minWarm=2), succeeds on 3rd (direct fallback).
    const errors = [];
    const flakyDriver = createMockDriver({ bootDelayMs: 10, failCount: 2 });
    const pool1 = createSandboxPool(flakyDriver, {
      minWarm: 2,
      onBootError: (err) => errors.push(err),
    });

    await sleep(40);
    assert.equal(errors.length, 2);
    assert.equal(pool1.stats().bootErrors, 2);
    assert.equal(pool1.stats().warm, 0);
    assert.equal(flakyDriver.stats.attempts, 2, "must not tight-loop on failed background boots");

    // Direct create() falls back to driver.create() and succeeds.
    const vm = await pool1.create({ runId: "run_fallback" });
    assert.equal(pool1.stats().misses, 1);
    await vm.close();
    await pool1.close();
    assert.equal(flakyDriver.stats.open, 0);

    // Case 2: bootTimeoutMs fires for a hanging driver and closes late-resolving VM.
    const timeoutErrors = [];
    const slowDriver = createMockDriver({ bootDelayMs: 120, ignoreSignal: true });
    const pool2 = createSandboxPool(slowDriver, {
      minWarm: 1,
      bootTimeoutMs: 50,
      onBootError: (err) => timeoutErrors.push(err),
    });

    await sleep(80);
    assert.equal(timeoutErrors.length, 1);
    assert.equal(timeoutErrors[0].code, "BOOT_TIMEOUT");
    assert.equal(pool2.stats().bootErrors, 1);
    assert.equal(pool2.stats().warm, 0);

    // Wait for late-resolving create() to finish and verify pool closed the late VM automatically.
    await sleep(80);
    await pool2.close();
    assert.equal(slowDriver.stats.created, 1);
    assert.equal(slowDriver.stats.closed, 1, "late-resolving VM after boot timeout must be closed");
    assert.equal(slowDriver.stats.open, 0);

    assert.equal(unhandled.length, 0, "must never produce unhandled rejections");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("delegates listActive and sweepOrphans when supported and supports Symbol.asyncDispose", async () => {
  const managedDriver = createMockDriver({ bootDelayMs: 5, includeManagement: true });
  const pool = createSandboxPool(managedDriver, { minWarm: 2 });
  assert.equal(typeof pool[Symbol.asyncDispose], "function");
  assert.equal(pool[Symbol.asyncDispose], pool.close);

  try {
    await pool.warm(2);
    assert.equal(pool.stats().warm, 2);

    const active = await pool.listActive({ runId: "r1" });
    assert.deepEqual(active, [{ id: "boat_vm_active", filter: { runId: "r1" } }]);

    const swept = await pool.sweepOrphans({ maxAgeMs: 1000 });
    assert.deepEqual(swept.deleted, ["boat_vm_orphan"]);
  } finally {
    await pool[Symbol.asyncDispose]();
  }

  assert.equal(pool.stats().closed, true);
  assert.equal(managedDriver.stats.created, 2);
  assert.equal(managedDriver.stats.closed, 2);

  // Driver without listActive/sweepOrphans omits them on the pool.
  const plainDriver = createMockDriver({ includeManagement: false });
  const plainPool = createSandboxPool(plainDriver, { minWarm: 0 });
  try {
    assert.equal("listActive" in plainPool, false);
    assert.equal("sweepOrphans" in plainPool, false);
  } finally {
    await plainPool[Symbol.asyncDispose]();
  }
});

test("drops directly into oneg({ sandbox: pool }) with warm hits and zero leaked VMs", async () => {
  const driver = createMockDriver({ bootDelayMs: 25 });
  const pool = createSandboxPool(driver, { minWarm: 2, maxWarm: 4 });
  try {
    await pool.warm(2);

    let step = 0;
    const provider = {
      id: "openrouter",
      upstream: "tencent",
      async complete(input) {
        step += 1;
        if (step === 1) {
          return {
            model: input.model,
            usage: { inputTokens: 40, outputTokens: 20 },
            fact: {
              kind: "call",
              callId: "c1",
              name: "apply_patch",
              args: JSON.stringify({
                path: "app.mjs",
                before: "export const n = 1\n",
                after: "export const n = 2\n",
              }),
            },
          };
        }
        return {
          model: input.model,
          usage: { inputTokens: 40, outputTokens: 10 },
          fact: { kind: "done", callId: "", name: "", args: "Done." },
        };
      },
    };

    const res = await oneg("Update n to 2", {
      files: { "app.mjs": "export const n = 1\n" },
      model: "openrouter/tencent/hy4.1-flash",
      provider,
      sandbox: pool,
      test: "node --version",
      prewarm: false,
    });

    assert.equal(res.ok, true);
    assert.equal(res.verified, true);
    assert.match(res.patch, /\+export const n = 2/);
    assert.ok(pool.stats().hits >= 1, "oneg() should acquire from warm pool");
    assert.equal(pool.stats().misses, 0);
  } finally {
    await pool.close();
  }

  assert.equal(driver.stats.open, 0);
  assert.equal(driver.stats.created, driver.stats.closed);
});

test("claims an in-flight background boot when idle pool is empty (avoids duplicate cold boot)", async () => {
  const driver = createMockDriver({ bootDelayMs: 40 });
  const pool = createSandboxPool(driver, { minWarm: 1, maxWarm: 4 });

  try {
    // Pool just kicked off boot #1 in the background (not ready yet).
    assert.equal(pool.stats().warm, 0);
    assert.equal(pool.stats().booting, 1);

    const allocated = [];
    const vm = await pool.create({
      runId: "run_claim_inflight",
      onAllocated: (id) => allocated.push(id),
    });

    assert.equal(vm.id, "boat_vm_1");
    assert.deepEqual(allocated, ["boat_vm_1"]);
    assert.equal(pool.stats().hits, 1);
    assert.equal(pool.stats().misses, 0);
    await vm.close();
  } finally {
    await pool.close();
  }

  assert.equal(driver.stats.open, 0);
  assert.equal(driver.stats.created, driver.stats.closed);
});
