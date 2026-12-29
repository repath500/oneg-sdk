import test from "node:test";
import assert from "node:assert/strict";
import { createProviderRouter } from "./router.mjs";
import { ProviderError } from "./transport.mjs";

function makeCompletion(text, model = "test-model") {
  return {
    fact: { kind: "done", callId: "", name: "", args: text },
    model,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  };
}

function makeMockProvider(id, handler, extra = {}) {
  const calls = [];
  const provider = Object.freeze({
    id,
    ...extra,
    async complete(input) {
      calls.push(input);
      return handler(input, calls.length);
    },
  });
  return { provider, calls };
}

test("exposes primary provider id/upstream and validates configuration", () => {
  const p1 = makeMockProvider("openrouter", async () => makeCompletion("ok"), { upstream: "tencent" });
  const p2 = makeMockProvider("groq", async () => makeCompletion("ok"));

  const router = createProviderRouter({ routes: [p1.provider, p2.provider] });
  assert.equal(router.id, "openrouter");
  assert.equal(router.upstream, "tencent");

  const routerNoUpstream = createProviderRouter({ routes: [p2.provider] });
  assert.equal(routerNoUpstream.id, "groq");
  assert.equal("upstream" in routerNoUpstream, false);

  assert.throws(() => createProviderRouter(null), TypeError);
  assert.throws(() => createProviderRouter({ routes: [] }), TypeError);
  assert.throws(() => createProviderRouter({ routes: [p1.provider], strategy: "random" }), TypeError);
  assert.throws(() => createProviderRouter({ routes: [p1.provider], failureThreshold: 0 }), RangeError);
  assert.throws(() => createProviderRouter({ routes: [p1.provider], cooldownMs: 50 }), RangeError);
  assert.throws(() => createProviderRouter({ routes: [{ provider: p1.provider, costPerMillion: -1 }] }), TypeError);
  assert.throws(() => createProviderRouter({ routes: [{ provider: p1.provider, weight: 0 }] }), TypeError);
  assert.throws(() => createProviderRouter({ routes: [p1.provider], retryStatuses: [999] }), TypeError);
  assert.throws(() => createProviderRouter({ routes: [p1.provider], retryCodes: [""] }), TypeError);
  assert.throws(() => createProviderRouter({ routes: [p1.provider], now: "not-a-fn" }), TypeError);
  assert.throws(() => createProviderRouter({ routes: [p1.provider], onFailover: 123 }), TypeError);
});

test("ordered failover on HTTP 429 and 503 with per-route model override and onFailover callback", async () => {
  const events = [];
  const p1 = makeMockProvider("openrouter", async () => {
    throw new ProviderError("Rate limited", { code: "RATE_LIMITED", status: 429, provider: "openrouter" });
  }, { upstream: "tencent" });
  const p2 = makeMockProvider("together", async () => {
    throw new ProviderError("Service unavailable", { code: "UPSTREAM_ERROR", status: 503, provider: "together" });
  });
  const p3 = makeMockProvider("groq", async (input) => makeCompletion(`from:${input.model}`, input.model));

  const router = createProviderRouter({
    routes: [
      { provider: p1.provider, model: "tencent/hy4.1-flash" },
      { provider: p2.provider, model: "meta-llama/Llama-3.3-70B-Instruct-Turbo" },
      { provider: p3.provider, model: "llama-3.3-70b-versatile", label: "groq-fast" },
    ],
    onFailover(info) {
      events.push(info);
      if (info.attempt === 1) {
        // User callback throwing must never abort failover.
        throw new Error("callback boom");
      }
    },
  });

  const result = await router.complete({ model: "default-model", task: "hi", facts: [] });
  assert.equal(result.fact.args, "from:llama-3.3-70b-versatile");
  assert.equal(p1.calls.length, 1);
  assert.equal(p1.calls[0].model, "tencent/hy4.1-flash");
  assert.equal(p2.calls.length, 1);
  assert.equal(p2.calls[0].model, "meta-llama/Llama-3.3-70B-Instruct-Turbo");
  assert.equal(p3.calls.length, 1);
  assert.equal(p3.calls[0].model, "llama-3.3-70b-versatile");

  assert.equal(events.length, 2);
  assert.equal(events[0].from, "openrouter/tencent/hy4.1-flash");
  assert.equal(events[0].to, "together/meta-llama/Llama-3.3-70B-Instruct-Turbo");
  assert.equal(events[0].attempt, 1);
  assert.equal(events[0].error.status, 429);

  assert.equal(events[1].from, "together/meta-llama/Llama-3.3-70B-Instruct-Turbo");
  assert.equal(events[1].to, "groq-fast");
  assert.equal(events[1].attempt, 2);
  assert.equal(events[1].error.status, 503);

  const snapshot = router.stats();
  assert.equal(snapshot.totalCalls, 1);
  assert.equal(snapshot.totalFailovers, 2);
  assert.equal(snapshot.routes[0].failures, 1);
  assert.equal(snapshot.routes[1].failures, 1);
  assert.equal(snapshot.routes[2].successes, 1);
});

test("constructs routes from createProvider() config objects and fails over end-to-end", async () => {
  let primarySeenBody;
  let fallbackSeenBody;

  const router = createProviderRouter({
    routes: [
      {
        provider: {
          id: "openrouter",
          apiKey: "or-test-key",
          upstream: "tencent",
          fetch: async (_url, init) => {
            primarySeenBody = JSON.parse(init.body);
            return new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
          },
        },
        model: "tencent/hy4.1-flash",
      },
      {
        provider: {
          id: "groq",
          apiKey: "groq-test-key",
          fetch: async (_url, init) => {
            fallbackSeenBody = JSON.parse(init.body);
            return Response.json({
              model: "llama-3.3-70b-versatile",
              choices: [{ finish_reason: "stop", message: { role: "assistant", content: "recovered" } }],
              usage: { prompt_tokens: 4, completion_tokens: 2 },
            });
          },
        },
        model: "llama-3.3-70b-versatile",
      },
    ],
  });

  assert.equal(router.id, "openrouter");
  assert.equal(router.upstream, "tencent");

  const res = await router.complete({ model: "ignored", task: "ping", facts: [] });
  assert.equal(res.fact.args, "recovered");
  assert.equal(primarySeenBody.model, "tencent/hy4.1-flash");
  assert.equal(fallbackSeenBody.model, "llama-3.3-70b-versatile");
});

test("does NOT fail over on non-retryable 400, 401, 403, or 422 errors (even with HTTP_ERROR code)", async () => {
  for (const [status, code] of [
    [400, "HTTP_ERROR"],
    [401, "AUTH_ERROR"],
    [403, "AUTH_ERROR"],
    [422, "HTTP_ERROR"],
  ]) {
    const p1 = makeMockProvider("openai-direct", async () => {
      throw new ProviderError(`Status ${status}`, { code, status, provider: "openai-direct" });
    });
    const p2 = makeMockProvider("groq", async () => makeCompletion("fallback"));

    const router = createProviderRouter({
      routes: [p1.provider, p2.provider],
      failureThreshold: 1,
    });

    await assert.rejects(
      () => router.complete({ model: "gpt-4o", task: "hi", facts: [] }),
      (err) => err instanceof ProviderError && err.status === status
    );

    assert.equal(p1.calls.length, 1);
    assert.equal(p2.calls.length, 0);
    // Non-retryable client/auth errors must NOT trip the circuit breaker.
    assert.equal(router.stats().routes[0].circuit, "closed");
    assert.equal(router.stats().routes[0].consecutiveFailures, 0);
    assert.equal(router.stats().totalFailovers, 0);
  }
});

test("does NOT fail over when AbortSignal is already aborted or aborts mid-flight", async () => {
  // Case 1: Pre-aborted signal
  const p1 = makeMockProvider("openai-direct", async () => makeCompletion("ok"));
  const p2 = makeMockProvider("groq", async () => makeCompletion("fallback"));
  const router1 = createProviderRouter({ routes: [p1.provider, p2.provider] });

  const preAborted = new AbortController();
  preAborted.abort();

  await assert.rejects(
    () => router1.complete({ model: "m", task: "hi", facts: [], signal: preAborted.signal }),
    (err) => err instanceof ProviderError && err.code === "ABORTED"
  );
  assert.equal(p1.calls.length, 0);
  assert.equal(p2.calls.length, 0);

  // Case 2: Aborted mid-flight
  const midController = new AbortController();
  const p3 = makeMockProvider("openai-direct", async () => {
    midController.abort();
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    throw err;
  });
  const p4 = makeMockProvider("groq", async () => makeCompletion("fallback"));
  const router2 = createProviderRouter({ routes: [p3.provider, p4.provider], failureThreshold: 1 });

  await assert.rejects(
    () => router2.complete({ model: "m", task: "hi", facts: [], signal: midController.signal }),
    (err) => err.name === "AbortError"
  );
  assert.equal(p3.calls.length, 1);
  assert.equal(p4.calls.length, 0);
  assert.equal(router2.stats().routes[0].circuit, "closed");
});

test("does NOT fail over after partial onDelta stream output, but DOES fail over if zero deltas were emitted", async () => {
  // Partial stream failure: must NOT fail over
  const streamed = [];
  const p1 = makeMockProvider("openai-direct", async (input) => {
    input.onDelta?.("Hello ");
    throw new ProviderError("Connection dropped mid-stream", {
      code: "NETWORK_ERROR",
      provider: "openai-direct",
    });
  });
  const p2 = makeMockProvider("groq", async (input) => {
    input.onDelta?.("Fallback text");
    return makeCompletion("Fallback text");
  });

  const router = createProviderRouter({ routes: [p1.provider, p2.provider] });
  await assert.rejects(
    () =>
      router.complete({
        model: "m",
        task: "hi",
        facts: [],
        stream: true,
        onDelta: (chunk) => streamed.push(chunk),
      }),
    (err) => err instanceof ProviderError && err.code === "NETWORK_ERROR"
  );
  assert.deepEqual(streamed, ["Hello "]);
  assert.equal(p1.calls.length, 1);
  assert.equal(p2.calls.length, 0);

  // Zero-delta stream failure: safe to fail over!
  const streamed2 = [];
  const p3 = makeMockProvider("openai-direct", async () => {
    throw new ProviderError("Timeout before first token", {
      code: "TIMEOUT",
      provider: "openai-direct",
    });
  });
  const p4 = makeMockProvider("groq", async (input) => {
    input.onDelta?.("Clean ");
    input.onDelta?.("stream");
    return makeCompletion("Clean stream");
  });

  const router2 = createProviderRouter({ routes: [p3.provider, p4.provider] });
  const res = await router2.complete({
    model: "m",
    task: "hi",
    facts: [],
    stream: true,
    onDelta: (chunk) => streamed2.push(chunk),
  });
  assert.equal(res.fact.args, "Clean stream");
  assert.deepEqual(streamed2, ["Clean ", "stream"]);
  assert.equal(p3.calls.length, 1);
  assert.equal(p4.calls.length, 1);
});

test("circuit breaker trips after failureThreshold, skips during cooldownMs, and recovers after cooldownMs", async () => {
  let clock = 1_000;
  let primaryShouldFail = true;

  const p1 = makeMockProvider("openrouter", async () => {
    if (primaryShouldFail) {
      throw new ProviderError("503 down", { code: "UPSTREAM_ERROR", status: 503, provider: "openrouter" });
    }
    return makeCompletion("primary-recovered");
  });
  const p2 = makeMockProvider("groq", async () => makeCompletion("backup"));

  const router = createProviderRouter({
    routes: [p1.provider, p2.provider],
    failureThreshold: 2,
    cooldownMs: 30_000,
    now: () => clock,
  });

  // Failure 1 -> still closed, fails over to backup
  assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "backup");
  assert.equal(router.stats().routes[0].circuit, "closed");
  assert.equal(router.stats().routes[0].consecutiveFailures, 1);

  // Failure 2 at t=2000 -> trips circuit to open until 32_000
  clock = 2_000;
  assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "backup");
  let snap = router.stats();
  assert.equal(snap.routes[0].circuit, "open");
  assert.equal(snap.routes[0].openUntil, 32_000);
  assert.equal(p1.calls.length, 2);

  // During cooldown (t=15_000) -> primary is skipped entirely!
  clock = 15_000;
  assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "backup");
  assert.equal(p1.calls.length, 2);
  assert.equal(p2.calls.length, 3);

  // At t=32_000 -> half-open; if still failing, re-opens immediately for another 30_000ms
  clock = 32_000;
  assert.equal(router.stats().routes[0].circuit, "half-open");
  assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "backup");
  assert.equal(p1.calls.length, 3);
  assert.equal(router.stats().routes[0].circuit, "open");
  assert.equal(router.stats().routes[0].openUntil, 62_000);

  // At t=62_000 -> half-open again; primary succeeds -> circuit closes!
  clock = 62_000;
  primaryShouldFail = false;
  assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "primary-recovered");
  snap = router.stats();
  assert.equal(snap.routes[0].circuit, "closed");
  assert.equal(snap.routes[0].openUntil, null);
  assert.equal(snap.routes[0].consecutiveFailures, 0);
  assert.equal(p1.calls.length, 4);
});

test("when all circuit breakers are open, tries the route closest to recovery", async () => {
  let clock = 1_000;
  let r0Fail = true;
  let r1Fail = true;

  const p0 = makeMockProvider("p0", async () => {
    if (r0Fail) throw new ProviderError("down-0", { status: 503, code: "UPSTREAM_ERROR" });
    return makeCompletion("p0-ok");
  });
  const p1 = makeMockProvider("p1", async () => {
    clock += 500;
    if (r1Fail) throw new ProviderError("down-1", { status: 503, code: "UPSTREAM_ERROR" });
    return makeCompletion("p1-ok");
  });

  const router = createProviderRouter({
    routes: [p0.provider, p1.provider],
    failureThreshold: 1,
    cooldownMs: 10_000,
    now: () => clock,
  });

  // Both routes fail -> throws the last attempted route's error
  await assert.rejects(
    () => router.complete({ model: "m", task: "t", facts: [] }),
    (err) => err instanceof ProviderError && err.message === "down-1"
  );
  // p0 openUntil=11_000, p1 openUntil=11_500
  assert.equal(router.stats().routes[0].openUntil, 11_000);
  assert.equal(router.stats().routes[1].openUntil, 11_500);

  // At t=5_000 both are open; p0 is closest to recovery (11_000 < 11_500)
  clock = 5_000;
  r0Fail = false;
  const res = await router.complete({ model: "m", task: "t", facts: [] });
  assert.equal(res.fact.args, "p0-ok");
  assert.equal(p0.calls.length, 2);
  assert.equal(p1.calls.length, 1);
  assert.equal(router.stats().routes[0].circuit, "closed");
});

test("'fastest' strategy explores untried routes then routes to lowest EMA latency", async () => {
  let clock = 0;
  const slow = makeMockProvider("slow-provider", async () => {
    clock += 250;
    return makeCompletion("slow");
  });
  const fast = makeMockProvider("fast-provider", async () => {
    clock += 40;
    return makeCompletion("fast");
  });

  const router = createProviderRouter({
    routes: [slow.provider, fast.provider],
    strategy: "fastest",
    now: () => clock,
  });

  // Call 1: both untried -> explores route 0 (slow, 250ms)
  assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "slow");
  // Call 2: route 1 still untried -> explores route 1 (fast, 40ms)
  assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "fast");
  // Calls 3..5: both measured -> picks fast (40ms < 250ms)
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "fast");
  }

  assert.equal(slow.calls.length, 1);
  assert.equal(fast.calls.length, 4);

  const snap = router.stats();
  assert.equal(snap.routes[0].emaLatencyMs, 250);
  assert.equal(snap.routes[1].emaLatencyMs, 40);
});

test("'cheapest' strategy routes to lowest costPerMillion and fails over to next cheapest when tripped", async () => {
  let clock = 1_000;
  let cheapFails = false;

  const expensive = makeMockProvider("expensive", async () => makeCompletion("expensive"));
  const cheap = makeMockProvider("cheap", async () => {
    if (cheapFails) {
      throw new ProviderError("overloaded", { status: 503, code: "UPSTREAM_ERROR" });
    }
    return makeCompletion("cheap");
  });
  const medium = makeMockProvider("medium", async () => makeCompletion("medium"));

  const router = createProviderRouter({
    routes: [
      { provider: expensive.provider, costPerMillion: 15.0 },
      { provider: cheap.provider, costPerMillion: 0.2 },
      { provider: medium.provider, costPerMillion: 1.5 },
    ],
    strategy: "cheapest",
    failureThreshold: 1,
    cooldownMs: 10_000,
    now: () => clock,
  });

  // Healthy: picks cheap ($0.20)
  assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "cheap");
  assert.equal(cheap.calls.length, 1);

  // Cheap fails -> trips breaker and fails over to medium ($1.50), not expensive ($15.00)
  cheapFails = true;
  assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "medium");
  assert.equal(router.stats().routes[1].circuit, "open");
  assert.equal(expensive.calls.length, 0);

  // Subsequent call while cheap is open goes straight to medium
  clock += 1_000;
  assert.equal((await router.complete({ model: "m", task: "t", facts: [] })).fact.args, "medium");
  assert.equal(cheap.calls.length, 2);
  assert.equal(medium.calls.length, 2);
});

test("'round-robin' strategy distributes calls across healthy routes and skips tripped routes", async () => {
  let clock = 1_000;
  let bFails = false;

  const a = makeMockProvider("a", async () => makeCompletion("a"));
  const b = makeMockProvider("b", async () => {
    if (bFails) throw new ProviderError("502", { status: 502, code: "UPSTREAM_ERROR" });
    return makeCompletion("b");
  });
  const c = makeMockProvider("c", async () => makeCompletion("c"));

  const router = createProviderRouter({
    routes: [a.provider, b.provider, c.provider],
    strategy: "round-robin",
    failureThreshold: 1,
    cooldownMs: 10_000,
    now: () => clock,
  });

  const results = [];
  for (let i = 0; i < 6; i += 1) {
    results.push((await router.complete({ model: "m", task: "t", facts: [] })).fact.args);
  }
  assert.deepEqual(results, ["a", "b", "c", "a", "b", "c"]);

  // Trip b; remaining healthy routes a and c alternate cleanly
  bFails = true;
  const r1 = (await router.complete({ model: "m", task: "t", facts: [] })).fact.args; // a
  const r2 = (await router.complete({ model: "m", task: "t", facts: [] })).fact.args; // b fails -> c
  assert.equal(r1, "a");
  assert.equal(r2, "c");
  assert.equal(router.stats().routes[1].circuit, "open");

  const next = [];
  for (let i = 0; i < 4; i += 1) {
    next.push((await router.complete({ model: "m", task: "t", facts: [] })).fact.args);
  }
  assert.deepEqual(next, ["a", "c", "a", "c"]);
});

test("'cheapest' tie-breaks equal cost by EMA latency and 'round-robin' respects weights", async () => {
  let clock = 0;
  const slowCheap = makeMockProvider("slow-cheap", async () => {
    clock += 180;
    return makeCompletion("slow-cheap");
  });
  const fastCheap = makeMockProvider("fast-cheap", async () => {
    clock += 30;
    return makeCompletion("fast-cheap");
  });

  const cheapRouter = createProviderRouter({
    routes: [
      { provider: slowCheap.provider, costPerMillion: 0.5 },
      { provider: fastCheap.provider, costPerMillion: 0.5 },
    ],
    strategy: "cheapest",
    now: () => clock,
  });

  assert.equal((await cheapRouter.complete({ model: "m", task: "t", facts: [] })).fact.args, "slow-cheap");
  assert.equal((await cheapRouter.complete({ model: "m", task: "t", facts: [] })).fact.args, "fast-cheap");
  assert.equal((await cheapRouter.complete({ model: "m", task: "t", facts: [] })).fact.args, "fast-cheap");

  const heavy = makeMockProvider("heavy", async () => makeCompletion("heavy"));
  const light = makeMockProvider("light", async () => makeCompletion("light"));
  const weightedRouter = createProviderRouter({
    routes: [
      { provider: heavy.provider, weight: 3 },
      { provider: light.provider, weight: 1 },
    ],
    strategy: "round-robin",
  });

  const picks = [];
  for (let i = 0; i < 4; i += 1) {
    picks.push((await weightedRouter.complete({ model: "m", task: "t", facts: [] })).fact.args);
  }
  assert.equal(picks.filter((x) => x === "heavy").length, 3);
  assert.equal(picks.filter((x) => x === "light").length, 1);
});

test("stats() returns deeply frozen snapshots and reset() clears all state and circuits", async () => {
  let clock = 100;
  const p1 = makeMockProvider("openrouter", async () => {
    throw new ProviderError("timeout", { code: "TIMEOUT" });
  });
  const p2 = makeMockProvider("groq", async () => {
    clock += 75;
    return makeCompletion("ok");
  });

  const router = createProviderRouter({
    routes: [
      { provider: p1.provider, model: "model-a" },
      { provider: p2.provider, model: "model-b" },
    ],
    failureThreshold: 1,
    cooldownMs: 5_000,
    now: () => clock,
  });

  await router.complete({ model: "x", task: "t", facts: [] });

  const snap = router.stats();
  assert.equal(Object.isFrozen(snap), true);
  assert.equal(Object.isFrozen(snap.routes), true);
  assert.equal(Object.isFrozen(snap.routes[0]), true);

  assert.equal(snap.strategy, "failover");
  assert.equal(snap.totalCalls, 1);
  assert.equal(snap.totalFailovers, 1);
  assert.deepEqual(snap.routes[0], {
    index: 0,
    label: "openrouter/model-a",
    providerId: "openrouter",
    model: "model-a",
    calls: 1,
    successes: 0,
    failures: 1,
    consecutiveFailures: 1,
    emaLatencyMs: null,
    lastErrorCode: "TIMEOUT",
    circuit: "open",
    openUntil: 5_100,
  });
  assert.deepEqual(snap.routes[1], {
    index: 1,
    label: "groq/model-b",
    providerId: "groq",
    model: "model-b",
    calls: 1,
    successes: 1,
    failures: 0,
    consecutiveFailures: 0,
    emaLatencyMs: 75,
    lastErrorCode: null,
    circuit: "closed",
    openUntil: null,
  });

  router.reset();
  const afterReset = router.stats();
  assert.equal(afterReset.totalCalls, 0);
  assert.equal(afterReset.totalFailovers, 0);
  assert.equal(afterReset.routes[0].calls, 0);
  assert.equal(afterReset.routes[0].failures, 0);
  assert.equal(afterReset.routes[0].consecutiveFailures, 0);
  assert.equal(afterReset.routes[0].circuit, "closed");
  assert.equal(afterReset.routes[0].openUntil, null);
  assert.equal(afterReset.routes[0].lastErrorCode, null);
  assert.equal(afterReset.routes[1].emaLatencyMs, null);
  assert.equal(afterReset.routes[1].successes, 0);
});
