import { randomUUID } from "node:crypto";
import { isPlainObject } from "./common.mjs";

const MIN_WARM_CAP = 32;
const MAX_WARM_CAP = 64;
const MIN_IDLE_TTL_MS = 1_000;
const MAX_IDLE_TTL_MS = 3_600_000;
const MIN_BOOT_TIMEOUT_MS = 50;
const MAX_BOOT_TIMEOUT_MS = 3_600_000;
const MIN_SWEEP_INTERVAL_MS = 10;
const MAX_SWEEP_INTERVAL_MS = 3_600_000;
const DEFAULT_VM_LIFETIME_MS = 300_000;
const MAX_VM_LIFETIME_MS = 3_600_000;

/**
 * Structured error thrown by createSandboxPool operations.
 */
export class SandboxPoolError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, provider?: string, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SandboxPoolError";
    this.code =
      typeof options.code === "string" && options.code.length > 0
        ? options.code
        : "SANDBOX_POOL_ERROR";
    this.provider = options.provider;
  }
}

function assertIntegerOption(value, name, min, max, provider) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new SandboxPoolError(`${name} must be a safe integer between ${min} and ${max}`, {
      code: "INVALID_CONFIG",
      provider,
    });
  }
  return value;
}

function createAbortError(provider, reason) {
  return new SandboxPoolError("Sandbox pool create() was aborted", {
    code: "ABORTED",
    provider,
    cause: reason,
  });
}

/**
 * Wraps any SandboxDriver in a warm pool that keeps clean VMs pre-booted in the
 * background for 0 ms cold-start acquisition, automatic replenishment, idle TTL
 * eviction, and orphan-free teardown.
 *
 * Implements the full SandboxDriver interface (`id`, `create`, and delegated
 * `listActive`/`sweepOrphans` when supported by `driver`) so it drops directly
 * into `oneg({ sandbox: pool })` and `launch({ sandbox: pool })`.
 *
 * @param {{
 *   id: string,
 *   create(params: { runId: string, timeoutMs?: number, signal?: AbortSignal, onAllocated?: (id: string) => void }): Promise<any>,
 *   listActive?: Function,
 *   sweepOrphans?: Function
 * }} driver
 * @param {{
 *   minWarm?: number,
 *   maxWarm?: number,
 *   idleTtlMs?: number,
 *   bootTimeoutMs?: number,
 *   sweepIntervalMs?: number,
 *   vmTimeoutMs?: number,
 *   onBootError?: (err: unknown) => void,
 *   now?: () => number
 * }} [options]
 */
export function createSandboxPool(driver, options = {}) {
  if (!driver || typeof driver !== "object" || typeof driver.id !== "string" || !driver.id.trim() || typeof driver.create !== "function") {
    throw new SandboxPoolError("createSandboxPool(driver, options) requires a valid SandboxDriver with { id, create }", {
      code: "INVALID_DRIVER",
    });
  }
  if (options !== undefined && !isPlainObject(options)) {
    throw new SandboxPoolError("createSandboxPool options must be a plain object", {
      code: "INVALID_CONFIG",
      provider: driver.id,
    });
  }

  const provider = driver.id;
  const minWarm =
    options.minWarm !== undefined
      ? assertIntegerOption(options.minWarm, "minWarm", 0, MIN_WARM_CAP, provider)
      : 1;
  const maxWarm =
    options.maxWarm !== undefined
      ? assertIntegerOption(options.maxWarm, "maxWarm", minWarm, MAX_WARM_CAP, provider)
      : Math.max(minWarm, 4);
  const idleTtlMs =
    options.idleTtlMs !== undefined
      ? assertIntegerOption(options.idleTtlMs, "idleTtlMs", MIN_IDLE_TTL_MS, MAX_IDLE_TTL_MS, provider)
      : 60_000;
  const bootTimeoutMs =
    options.bootTimeoutMs !== undefined
      ? assertIntegerOption(options.bootTimeoutMs, "bootTimeoutMs", MIN_BOOT_TIMEOUT_MS, MAX_BOOT_TIMEOUT_MS, provider)
      : 60_000;
  const defaultSweepIntervalMs = Math.min(15_000, Math.max(1_000, Math.floor(idleTtlMs / 2)));
  const sweepIntervalMs =
    options.sweepIntervalMs !== undefined
      ? assertIntegerOption(options.sweepIntervalMs, "sweepIntervalMs", MIN_SWEEP_INTERVAL_MS, MAX_SWEEP_INTERVAL_MS, provider)
      : defaultSweepIntervalMs;
  const vmTimeoutMs =
    options.vmTimeoutMs !== undefined
      ? assertIntegerOption(options.vmTimeoutMs, "vmTimeoutMs", 1_000, MAX_VM_LIFETIME_MS, provider)
      : Math.min(MAX_VM_LIFETIME_MS, Math.max(DEFAULT_VM_LIFETIME_MS, idleTtlMs + 300_000));

  const onBootError = options.onBootError;
  if (onBootError !== undefined && typeof onBootError !== "function") {
    throw new SandboxPoolError("onBootError must be a function", {
      code: "INVALID_CONFIG",
      provider,
    });
  }
  const now = options.now ?? Date.now;
  if (typeof now !== "function") {
    throw new SandboxPoolError("now must be a function", {
      code: "INVALID_CONFIG",
      provider,
    });
  }

  const poolTag = randomUUID().slice(0, 8);
  let bootSeq = 0;
  let closed = false;
  let closePromise = null;
  let hits = 0;
  let misses = 0;
  let expired = 0;
  let bootErrors = 0;

  /** @type {Array<{ vm: any, createdAt: number }>} */
  const idle = [];
  /** @type {Set<any>} */
  const booting = new Set();
  /** @type {Set<Promise<void>>} */
  const closingVms = new Set();
  /** @type {Set<() => void>} */
  const closeWaiters = new Set();
  /** @type {Set<() => any>} */
  const pendingClaimHandoffs = new Set();

  function reportBootError(err) {
    bootErrors += 1;
    if (onBootError) {
      try {
        onBootError(err);
      } catch {}
    }
  }

  function trackClose(vm) {
    if (!vm || typeof vm.close !== "function") return Promise.resolve();
    const p = Promise.resolve()
      .then(() => vm.close())
      .catch(() => {})
      .finally(() => {
        closingVms.delete(p);
      });
    closingVms.add(p);
    return p;
  }

  function isEntryExpired(entry, currentTime = now()) {
    return currentTime - entry.createdAt >= idleTtlMs;
  }

  function sweepExpired() {
    if (idle.length === 0) return 0;
    const currentTime = now();
    let evicted = 0;
    let writeIdx = 0;
    for (let i = 0; i < idle.length; i++) {
      const entry = idle[i];
      if (isEntryExpired(entry, currentTime)) {
        evicted += 1;
        expired += 1;
        void trackClose(entry.vm);
      } else {
        idle[writeIdx++] = entry;
      }
    }
    idle.length = writeIdx;
    return evicted;
  }

  function popFreshIdle() {
    const currentTime = now();
    while (idle.length > 0) {
      const entry = idle.shift();
      if (isEntryExpired(entry, currentTime)) {
        expired += 1;
        void trackClose(entry.vm);
        continue;
      }
      return entry;
    }
    return null;
  }

  function unclaimedBootingCount() {
    let count = 0;
    for (const job of booting) {
      if (!job.claimed) count += 1;
    }
    return count;
  }

  function findOldestUnclaimedBoot() {
    for (const job of booting) {
      if (!job.claimed) return job;
    }
    return null;
  }

  function returnVmToPoolOrClose(vm, createdAt) {
    if (!vm) return;
    if (closed) {
      void trackClose(vm);
      return;
    }
    if (now() - createdAt >= idleTtlMs) {
      expired += 1;
      void trackClose(vm);
      return;
    }
    if (idle.length >= maxWarm) {
      void trackClose(vm);
      return;
    }
    idle.push({ vm, createdAt });
  }

  function startBoot() {
    if (closed) return null;
    const seq = ++bootSeq;
    const runId = `pool-${poolTag}-${seq}`;
    const controller = new AbortController();

    let vmSlot = null;
    let settledAt = 0;
    let timedOut = false;
    let abortedByClose = false;

    let resolveClaim;
    const claimPromise = new Promise((resolve) => {
      resolveClaim = resolve;
    });

    const job = {
      id: seq,
      controller,
      claimed: false,
      claimPromise,
      takeVm() {
        const vm = vmSlot;
        vmSlot = null;
        pendingClaimHandoffs.delete(job.takeVm);
        return vm;
      },
      markAbortedByClose() {
        abortedByClose = true;
        if (!controller.signal.aborted) {
          controller.abort(
            new SandboxPoolError("Sandbox pool is closed", {
              code: "POOL_CLOSED",
              provider,
            })
          );
        }
      },
      donePromise: null,
    };

    booting.add(job);

    let timeoutTimer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new SandboxPoolError(
          `Warm sandbox boot timed out after ${bootTimeoutMs}ms`,
          { code: "BOOT_TIMEOUT", provider }
        );
        if (!controller.signal.aborted) {
          controller.abort(timeoutErr);
        }
        reject(timeoutErr);
      }, bootTimeoutMs);
      timeoutTimer.unref?.();
    });

    const rawCreatePromise = Promise.resolve().then(() =>
      driver.create({
        runId,
        timeoutMs: vmTimeoutMs,
        signal: controller.signal,
      })
    );

    // Ensure late-resolving driver.create() after a timeout never leaks a VM or rejects unhandled.
    rawCreatePromise.then(
      (vm) => {
        if (timedOut && vm) {
          void trackClose(vm);
        }
      },
      () => {}
    );

    job.donePromise = Promise.race([rawCreatePromise, timeoutPromise])
      .then(async (vm) => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (!vm || typeof vm !== "object") {
          const err = new SandboxPoolError("Sandbox driver create() returned an invalid VM", {
            code: "INVALID_VM",
            provider,
          });
          if (!closed && !abortedByClose) reportBootError(err);
          resolveClaim(null);
          return;
        }
        if (closed || abortedByClose || timedOut) {
          await trackClose(vm);
          resolveClaim(null);
          return;
        }
        const createdAt = now();
        if (job.claimed) {
          vmSlot = vm;
          settledAt = createdAt;
          pendingClaimHandoffs.add(job.takeVm);
          resolveClaim({ takeVm: job.takeVm, createdAt: settledAt });
        } else {
          returnVmToPoolOrClose(vm, createdAt);
          resolveClaim(null);
        }
      })
      .catch((err) => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (!closed && !abortedByClose) {
          reportBootError(err);
        }
        resolveClaim(null);
      })
      .finally(() => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        booting.delete(job);
      });

    return job;
  }

  function replenish(target = minWarm) {
    if (closed) return [];
    const cap = Math.min(target, maxWarm);
    const current = idle.length + unclaimedBootingCount();
    const needed = cap - current;
    if (needed <= 0) return [];
    const started = [];
    for (let i = 0; i < needed; i++) {
      const job = startBoot();
      if (job) started.push(job);
    }
    return started;
  }

  function waitForBootJob(job, signal) {
    if (closed) {
      return Promise.reject(
        new SandboxPoolError("Sandbox pool is closed", {
          code: "POOL_CLOSED",
          provider,
        })
      );
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError(provider, signal.reason));
    }

    return new Promise((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        closeWaiters.delete(onClose);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError(provider, signal.reason));
      };

      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new SandboxPoolError("Sandbox pool is closed", {
            code: "POOL_CLOSED",
            provider,
          })
        );
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      closeWaiters.add(onClose);

      job.claimPromise.then(
        (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  // Periodic idle TTL sweep timer; MUST be .unref()'d so it never hangs Node exit.
  const sweepTimer = setInterval(() => {
    if (closed) return;
    const evicted = sweepExpired();
    if (evicted > 0 && minWarm > 0) {
      replenish(minWarm);
    }
  }, sweepIntervalMs);
  sweepTimer.unref?.();

  // Eagerly kick off background pre-boots up to minWarm.
  if (minWarm > 0) {
    replenish(minWarm);
  }

  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    clearInterval(sweepTimer);

    // Wake any callers currently waiting on an in-flight boot.
    for (const notify of [...closeWaiters]) {
      try {
        notify();
      } catch {}
    }
    closeWaiters.clear();

    closePromise = (async () => {
      // Drain and close all idle VMs immediately.
      const idleToClose = idle.splice(0, idle.length);
      for (const entry of idleToClose) {
        void trackClose(entry.vm);
      }

      // Signal all in-flight boots to abort and wait for every one to settle
      // (closing any VM that finished booting concurrently).
      const activeJobs = [...booting];
      for (const job of activeJobs) {
        job.markAbortedByClose();
      }
      await Promise.allSettled(activeJobs.map((job) => job.donePromise));

      // Defensive sweep for any VM left in a claimed slot or idle list.
      for (const take of [...pendingClaimHandoffs]) {
        const leftover = take();
        if (leftover) void trackClose(leftover);
      }
      for (const job of activeJobs) {
        const leftover = job.takeVm();
        if (leftover) void trackClose(leftover);
      }
      const remainingIdle = idle.splice(0, idle.length);
      for (const entry of remainingIdle) {
        void trackClose(entry.vm);
      }

      // Wait until every close() call on every VM has finished.
      while (closingVms.size > 0) {
        await Promise.allSettled([...closingVms]);
      }
    })();

    return closePromise;
  }

  const pool = {
    get id() {
      return provider;
    },

    async create(params = {}) {
      if (closed) {
        throw new SandboxPoolError("Sandbox pool is closed", {
          code: "POOL_CLOSED",
          provider,
        });
      }
      const { signal, onAllocated } = params ?? {};
      if (signal?.aborted) {
        throw createAbortError(provider, signal.reason);
      }

      // 1. Instant 0 ms hit from fresh idle pool.
      const fresh = popFreshIdle();
      if (fresh) {
        hits += 1;
        try {
          onAllocated?.(fresh.vm.id);
        } catch (err) {
          await trackClose(fresh.vm);
          throw err;
        }
        replenish(minWarm);
        return fresh.vm;
      }

      // 2. Claim the oldest unclaimed in-flight pre-boot if one is already running.
      const job = findOldestUnclaimedBoot();
      if (job) {
        job.claimed = true;
        replenish(minWarm);

        let result;
        try {
          result = await waitForBootJob(job, signal);
        } catch (err) {
          job.claimed = false;
          const leftover = job.takeVm();
          if (leftover) {
            returnVmToPoolOrClose(leftover, now());
          }
          throw err;
        }

        const vm = result?.takeVm?.() ?? null;
        if (closed) {
          if (vm) await trackClose(vm);
          throw new SandboxPoolError("Sandbox pool is closed", {
            code: "POOL_CLOSED",
            provider,
          });
        }
        if (signal?.aborted) {
          if (vm) returnVmToPoolOrClose(vm, result.createdAt);
          throw createAbortError(provider, signal.reason);
        }
        if (vm) {
          if (now() - result.createdAt >= idleTtlMs) {
            expired += 1;
            void trackClose(vm);
          } else {
            hits += 1;
            try {
              onAllocated?.(vm.id);
            } catch (err) {
              await trackClose(vm);
              throw err;
            }
            return vm;
          }
        }
        // In-flight boot failed (or expired); fall through to direct driver.create().
      }

      // 3. Direct fallback to underlying driver.
      if (closed) {
        throw new SandboxPoolError("Sandbox pool is closed", {
          code: "POOL_CLOSED",
          provider,
        });
      }
      if (signal?.aborted) {
        throw createAbortError(provider, signal.reason);
      }
      misses += 1;

      let allocatedNotified = false;
      const notifyAllocated = (vmId) => {
        if (allocatedNotified) return;
        allocatedNotified = true;
        onAllocated?.(vmId);
      };

      const directParams =
        typeof onAllocated === "function"
          ? { ...params, onAllocated: notifyAllocated }
          : params;
      const vm = await driver.create(directParams);
      if (closed) {
        await trackClose(vm);
        throw new SandboxPoolError("Sandbox pool is closed", {
          code: "POOL_CLOSED",
          provider,
        });
      }
      try {
        notifyAllocated(vm.id);
      } catch (err) {
        await trackClose(vm);
        throw err;
      }
      replenish(minWarm);
      return vm;
    },

    async warm(count = minWarm) {
      if (closed) {
        throw new SandboxPoolError("Sandbox pool is closed", {
          code: "POOL_CLOSED",
          provider,
        });
      }
      const requested = assertIntegerOption(count, "count", 0, MAX_WARM_CAP, provider);
      const target = Math.min(requested, maxWarm);
      sweepExpired();
      if (target === 0) return pool.stats();

      const existingUnclaimed = [...booting].filter((j) => !j.claimed);
      const started = replenish(target);
      const toAwait = [...existingUnclaimed, ...started];
      if (toAwait.length > 0) {
        await Promise.allSettled(toAwait.map((j) => j.donePromise));
      }
      return pool.stats();
    },

    stats() {
      return {
        provider,
        warm: idle.length,
        booting: booting.size,
        hits,
        misses,
        expired,
        bootErrors,
        closed,
      };
    },

    close,
    [Symbol.asyncDispose]: close,
  };

  if (typeof driver.listActive === "function") {
    pool.listActive = (...args) => driver.listActive(...args);
  }
  if (typeof driver.sweepOrphans === "function") {
    pool.sweepOrphans = (...args) => driver.sweepOrphans(...args);
  }

  return Object.freeze(pool);
}
