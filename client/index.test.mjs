import test from "node:test";
import assert from "node:assert/strict";
import { CloudAgentError, createClient, isCloudAgentError } from "./index.mjs";

const BASE_URL = "http://127.0.0.1:8787/v1";

/**
 * Helper to create a Response object with JSON body.
 */
function jsonResponse(body, { status = 200, statusText = "", headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json", ...headers },
  });
}

/**
 * Helper to build a valid RunEvent record.
 */
function makeEvent(sequence, overrides = {}) {
  return {
    version: 1,
    id: `evt_${sequence}`,
    runId: "run_81",
    attemptId: "att_1",
    sequence,
    kind: "message.delta",
    recordedAt: `2026-12-28T10:01:0${sequence % 10}.000Z`,
    data: { text: `chunk-${sequence}` },
    ...overrides,
  };
}

/**
 * Helper to create a fake fetch that records calls and pops scripted responses.
 */
function createFakeFetch(handlers) {
  const calls = [];
  let index = 0;

  async function fakeFetch(url, init = {}) {
    const record = {
      url: String(url),
      method: init.method ?? "GET",
      headers: { ...(init.headers ?? {}) },
      body: init.body !== undefined ? JSON.parse(String(init.body)) : undefined,
      signal: init.signal,
    };
    calls.push(record);

    const handler = handlers[index++];
    assert.ok(handler, `Unexpected fetch #${index}: ${record.method} ${record.url}`);
    return typeof handler === "function" ? handler(record) : handler;
  }

  return { fakeFetch, calls };
}

test("createClient validates options and normalizes baseUrl", async () => {
  assert.throws(() => createClient(null), TypeError);
  assert.throws(() => createClient({ baseUrl: "" }), TypeError);
  assert.throws(() => createClient({ baseUrl: "not-a-url" }), TypeError);
  assert.throws(() => createClient({ baseUrl: "file:///tmp/v1" }), TypeError);
  assert.throws(() => createClient({ baseUrl: `${BASE_URL}?foo=1` }), TypeError);
  assert.throws(() => createClient({ baseUrl: `${BASE_URL}#hash` }), TypeError);
  assert.throws(() => createClient({ baseUrl: BASE_URL, token: "   " }), TypeError);
  assert.throws(() => createClient({ baseUrl: BASE_URL, token: "abc\r\ndef" }), TypeError);
  assert.throws(() => createClient({ baseUrl: BASE_URL, timeoutMs: 0 }), RangeError);
  assert.throws(() => createClient({ baseUrl: BASE_URL, fetch: "nope" }), TypeError);

  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_1", sessionId: "ses_1", phase: "running" }),
  ]);

  const client = createClient({
    baseUrl: `${BASE_URL}///`,
    token: "secret-token-123",
    headers: { "X-Client-Trace": "trace-1" },
    fetch: fakeFetch,
  });

  await client.runs.get("run_1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE_URL}/runs/run_1`);
  assert.equal(calls[0].headers.Authorization, "Bearer secret-token-123");
  assert.equal(calls[0].headers["X-Client-Trace"], "trace-1");
  assert.equal(calls[0].headers.Accept, "application/json");
});

test("createClient omits Authorization header when token is not provided", async () => {
  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_1", sessionId: "ses_1", phase: "queued" }),
  ]);
  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  await client.runs.get("run_1");
  assert.equal("Authorization" in calls[0].headers, false);
});

test("createClient refuses cleartext http for remote hosts when token is set and disables redirects on authenticated calls", async () => {
  assert.throws(
    () => createClient({ baseUrl: "http://api.example.com/v1", token: "tok_secret" }),
    { name: "TypeError", message: /https:/ }
  );
  assert.throws(
    () => createClient({ baseUrl: BASE_URL, allowInsecureHttp: "yes" }),
    TypeError
  );

  for (const name of ["authorization", "Cookie", "X-Api-Key", "CF-Access-Client-Secret"]) {
    assert.throws(() => createClient({ baseUrl: "http://host.example/v1", headers: { [name]: "private" } }), /https:/);
  }
  assert.throws(() => createClient({ baseUrl: "https://user:password@host.example/v1" }), /credentials/);

  // Unauthenticated http, loopback http with token, https with token, and explicit opt-in all work.
  assert.ok(createClient({ baseUrl: "http://api.example.com/v1", fetch: async () => new Response() }));
  for (const baseUrl of [
    "http://127.0.0.1:8787/v1",
    "http://localhost:8787/v1",
    "http://[::1]:8787/v1",
    "https://api.example.com/v1",
  ]) {
    assert.ok(createClient({ baseUrl, token: "tok_secret", fetch: async () => new Response() }));
  }

  const seen = [];
  const sseBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"kind":"run.finished"}\n\n'));
      controller.close();
    },
  });
  const recordingFetch = async (url, init = {}) => {
    seen.push({ url: String(url), redirect: init.redirect, headers: init.headers });
    if (String(url).includes("/stream")) {
      return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return jsonResponse({ id: "run_1", sessionId: "ses_1", phase: "running" });
  };

  const optedIn = createClient({
    baseUrl: "http://api.example.com/v1",
    token: "tok_secret",
    allowInsecureHttp: true,
    fetch: recordingFetch,
  });
  const handle = await optedIn.runs.get("run_1");
  for await (const _ of handle.stream()) {
    // consume stream
  }
  assert.equal(seen.length, 2);
  assert.equal(seen[0].redirect, "error");
  assert.equal(seen[1].redirect, "error");
});

test("plans.resolve posts nested RunSpec and handles ready and rejected plans", async () => {
  const spec = {
    harness: { id: "blood" },
    sandbox: { id: "e2b", template: "node-offline-v1" },
    model: { id: "catalog-m1", maxOutputTokens: 4096 },
    provider: { id: "openai-direct", credential: "ref:team-inference" },
    source: { repository: "repo_1", commit: "abc123" },
    task: { text: "Fix the parser regression." },
    policy: { profile: "patch-only", allowedPaths: ["src/**", "test/**"] },
    verification: { suite: "parser-v1", required: true },
    limits: { wallSeconds: 900, modelCalls: 24, inferenceMicrosUSD: 1500000 },
    labels: { issue: "ISS-418" },
  };

  const readyPlan = {
    ready: true,
    id: "pl_17",
    digest: "sha256:deadbeef",
    expiresAt: "2026-12-28T10:15:00.000Z",
    warnings: [],
    requiredConsents: [],
  };

  const rejectedPlan = {
    ready: false,
    issues: [
      {
        code: "WIRE_API_UNSUPPORTED",
        path: "/provider/id",
        requires: "responses",
        observed: "chat-completions-only",
        retry: "change_request",
        alternatives: [
          {
            changes: { "/provider/id": "openai-direct" },
            requiresNewPlan: true,
          },
        ],
      },
    ],
    resourcesAllocated: false,
  };

  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse(readyPlan),
    jsonResponse(rejectedPlan),
    jsonResponse(readyPlan),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });

  const resolvedReady = await client.plans.resolve(spec);
  assert.deepEqual(resolvedReady, readyPlan);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, `${BASE_URL}/plans`);
  assert.equal(calls[0].headers["Content-Type"], "application/json");
  assert.deepEqual(calls[0].body, spec);

  const resolvedRejected = await client.plans.resolve(spec);
  assert.equal(resolvedRejected.ready, false);
  assert.equal(resolvedRejected.issues[0].code, "WIRE_API_UNSUPPORTED");

  const fetchedPlan = await client.plans.get("pl/17");
  assert.equal(calls[2].method, "GET");
  assert.equal(calls[2].url, `${BASE_URL}/plans/pl%2F17`);
  assert.deepEqual(fetchedPlan, readyPlan);
});

test("runs.start sends Idempotency-Key header and returns immutable RunHandle", async () => {
  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse(
      { id: "run_81", sessionId: "ses_12", phase: "accepted", latestSequence: 0 },
      { status: 202 }
    ),
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running", latestSequence: 5 }),
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running", latestSequence: 6 }),
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running", latestSequence: 7 }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, token: "tok_1", fetch: fakeFetch });

  await assert.rejects(
    () => client.runs.start({ planId: "", digest: "d" }, { idempotencyKey: "k" }),
    TypeError
  );
  await assert.rejects(
    () => client.runs.start({ planId: "pl_1", digest: "d" }, { idempotencyKey: "" }),
    TypeError
  );
  await assert.rejects(
    () => client.runs.start({ planId: "pl_1", digest: "d" }, { idempotencyKey: "bad\nkey" }),
    TypeError
  );

  const run = await client.runs.start(
    { planId: "pl_17", digest: "sha256:deadbeef" },
    { idempotencyKey: "issue-418-attempt-1" }
  );

  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, `${BASE_URL}/runs`);
  assert.equal(calls[0].headers["Idempotency-Key"], "issue-418-attempt-1");
  assert.deepEqual(calls[0].body, { planId: "pl_17", digest: "sha256:deadbeef" });

  assert.equal(run.id, "run_81");
  assert.equal(run.sessionId, "ses_12");
  assert.equal(run.phase, "accepted");
  assert.equal(run.snapshot.latestSequence, 0);
  assert.equal(Object.isFrozen(run), true);
  assert.equal(Object.isFrozen(run.snapshot), true);

  const loaded = await client.runs.get("run_81");
  assert.equal(calls[1].method, "GET");
  assert.equal(calls[1].url, `${BASE_URL}/runs/run_81`);
  assert.equal(loaded.id, "run_81");
  assert.equal(loaded.phase, "running");

  const recovered = await client.runs.getByKey("issue-418-attempt-1");
  assert.equal(calls[2].method, "GET");
  assert.equal(calls[2].url, `${BASE_URL}/runs/by-key/issue-418-attempt-1`);
  assert.equal(recovered.id, "run_81");

  const refreshed = await run.refresh();
  assert.equal(calls[3].method, "GET");
  assert.equal(calls[3].url, `${BASE_URL}/runs/run_81`);
  assert.equal(refreshed.snapshot.latestSequence, 7);
});

test("runs.get rejects mismatched run ID in server response", async () => {
  const { fakeFetch } = createFakeFetch([
    jsonResponse({ id: "run_other", sessionId: "ses_1", phase: "running" }),
  ]);
  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });

  await assert.rejects(
    () => client.runs.get("run_81"),
    (err) => {
      assert.ok(isCloudAgentError(err));
      assert.equal(err.code, "PROTOCOL_ERROR");
      return true;
    }
  );
});

test("run.events paginates strictly from after=0 and stops after hasMore:false", async () => {
  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    jsonResponse({
      events: [
        makeEvent(1, { attemptId: null, kind: "run.accepted" }),
        makeEvent(2, { kind: "attempt.started" }),
      ],
      hasMore: true,
    }),
    jsonResponse({
      events: [makeEvent(3, { kind: "run.finished" })],
      hasMore: false,
    }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  const received = [];
  for await (const event of run.events()) {
    received.push(event);
  }

  assert.deepEqual(
    received.map((e) => e.sequence),
    [1, 2, 3]
  );
  assert.equal(received[0].attemptId, null);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, `${BASE_URL}/runs/run_81/events?after=0`);
  assert.equal(calls[2].url, `${BASE_URL}/runs/run_81/events?after=2`);
});

test("run.events handles empty final page and non-zero after cursor with limit", async () => {
  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    jsonResponse({ events: [], hasMore: false }),
    jsonResponse({ events: [makeEvent(6), makeEvent(7)], hasMore: false }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  const empty = [];
  for await (const event of run.events({ after: 0 })) {
    empty.push(event);
  }
  assert.deepEqual(empty, []);

  const resumed = [];
  for await (const event of run.events({ after: 5, limit: 20 })) {
    resumed.push(event);
  }
  assert.deepEqual(
    resumed.map((e) => e.sequence),
    [6, 7]
  );
  assert.equal(calls[2].url, `${BASE_URL}/runs/run_81/events?after=5&limit=20`);
});

test("run.events deduplicates overlapping pages, duplicate records, and inclusive after echoes", async () => {
  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    jsonResponse({
      events: [makeEvent(2), makeEvent(3), makeEvent(3), makeEvent(4)],
      hasMore: true,
    }),
    jsonResponse({
      events: [makeEvent(3), makeEvent(4), makeEvent(5)],
      hasMore: false,
    }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  const received = [];
  for await (const event of run.events({ after: 2 })) {
    received.push(event);
  }

  assert.deepEqual(
    received.map((e) => e.sequence),
    [3, 4, 5]
  );
  assert.equal(calls[1].url, `${BASE_URL}/runs/run_81/events?after=2`);
  assert.equal(calls[2].url, `${BASE_URL}/runs/run_81/events?after=4`);
});

test("run.events detects sequence gaps on first page and across page boundaries", async () => {
  const { fakeFetch } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    jsonResponse({ events: [makeEvent(2)], hasMore: false }),
    jsonResponse({ events: [makeEvent(1), makeEvent(2)], hasMore: true }),
    jsonResponse({ events: [makeEvent(4)], hasMore: false }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  await assert.rejects(
    async () => {
      for await (const _ of run.events({ after: 0 })) {
        // unreachable
      }
    },
    (err) => {
      assert.ok(isCloudAgentError(err));
      assert.equal(err.code, "EVENT_GAP");
      assert.deepEqual(err.details, {
        runId: "run_81",
        expectedSequence: 1,
        actualSequence: 2,
        eventId: "evt_2",
      });
      return true;
    }
  );

  const yieldedBeforeGap = [];
  await assert.rejects(
    async () => {
      for await (const event of run.events({ after: 0 })) {
        yieldedBeforeGap.push(event.sequence);
      }
    },
    (err) => {
      assert.ok(isCloudAgentError(err));
      assert.equal(err.code, "EVENT_GAP");
      assert.equal(err.details?.expectedSequence, 3);
      assert.equal(err.details?.actualSequence, 4);
      return true;
    }
  );
  assert.deepEqual(yieldedBeforeGap, [1, 2]);
});

test("run.events rejects out-of-order regressions, conflicting duplicates, and reused IDs", async () => {
  const { fakeFetch } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    // Regression within page: 1, 2, 1
    jsonResponse({
      events: [makeEvent(1), makeEvent(2), makeEvent(1)],
      hasMore: false,
    }),
    // Conflicting duplicate sequence with different event ID
    jsonResponse({
      events: [makeEvent(1, { id: "evt_1a" }), makeEvent(1, { id: "evt_1b" })],
      hasMore: false,
    }),
    // Duplicate event ID reused at a different sequence
    jsonResponse({
      events: [makeEvent(1, { id: "evt_same" }), makeEvent(2, { id: "evt_same" })],
      hasMore: false,
    }),
    // Wrong runId on event
    jsonResponse({
      events: [makeEvent(1, { runId: "run_other" })],
      hasMore: false,
    }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  for (const expectedCode of [
    "EVENT_ORDER_ERROR",
    "EVENT_ORDER_ERROR",
    "EVENT_ORDER_ERROR",
    "PROTOCOL_ERROR",
  ]) {
    await assert.rejects(
      async () => {
        for await (const _ of run.events()) {
          // drain until error
        }
      },
      (err) => {
        assert.ok(isCloudAgentError(err));
        assert.equal(err.code, expectedCode);
        return true;
      }
    );
  }
});

test("run.events detects stalled pagination when hasMore is true without cursor progress", async () => {
  const { fakeFetch } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    jsonResponse({ events: [], hasMore: true }),
    jsonResponse({ events: [makeEvent(1)], hasMore: true }),
    jsonResponse({ events: [makeEvent(1)], hasMore: true }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  await assert.rejects(
    async () => {
      for await (const _ of run.events()) {
        // drain
      }
    },
    (err) => isCloudAgentError(err) && err.code === "CURSOR_STALLED"
  );

  await assert.rejects(
    async () => {
      for await (const _ of run.events()) {
        // drain
      }
    },
    (err) => isCloudAgentError(err) && err.code === "CURSOR_STALLED"
  );
});

test("run.events enforces maxPages, eager argument validation, early break, and AbortSignal", async () => {
  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    // For early break test: page 1 hasMore:true, consumer breaks after seq 1
    jsonResponse({ events: [makeEvent(1), makeEvent(2)], hasMore: true }),
    // For maxPages test
    jsonResponse({ events: [makeEvent(1)], hasMore: true }),
    // For mid-stream abort test
    jsonResponse({ events: [makeEvent(1), makeEvent(2)], hasMore: true }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  // Eager argument validation
  assert.throws(() => run.events({ after: -1 }), RangeError);
  assert.throws(() => run.events({ after: 1.5 }), RangeError);
  assert.throws(() => run.events({ limit: 0 }), RangeError);
  assert.throws(() => run.events({ maxPages: 0 }), RangeError);

  // Pre-aborted signal makes zero fetch calls
  const preAborted = new AbortController();
  preAborted.abort(new DOMException("Cancelled early", "AbortError"));
  const callsBefore = calls.length;
  await assert.rejects(
    async () => {
      for await (const _ of run.events({ signal: preAborted.signal })) {
        // unreachable
      }
    },
    (err) => err.name === "AbortError"
  );
  assert.equal(calls.length, callsBefore);

  // Consumer early break does not fetch page 2
  const seenBreak = [];
  for await (const event of run.events()) {
    seenBreak.push(event.sequence);
    break;
  }
  assert.deepEqual(seenBreak, [1]);
  assert.equal(calls.length, callsBefore + 1);

  // maxPages cap
  await assert.rejects(
    async () => {
      for await (const _ of run.events({ maxPages: 1 })) {
        // drain
      }
    },
    (err) => isCloudAgentError(err) && err.code === "MAX_PAGES_EXCEEDED"
  );

  // Abort between yielded events
  const controller = new AbortController();
  const seenBeforeAbort = [];
  await assert.rejects(
    async () => {
      for await (const event of run.events({ signal: controller.signal })) {
        seenBeforeAbort.push(event.sequence);
        controller.abort();
      }
    },
    (err) => err.name === "AbortError"
  );
  assert.deepEqual(seenBeforeAbort, [1]);
});

test("run.result returns pending on 202 and finished on 200 without unbounded auto-wait", async () => {
  const finishedBody = {
    runId: "run_81",
    outcome: "succeeded",
    verification: { status: "passed", suite: "parser-v1" },
    patch: "diff --git a/src/parser.js b/src/parser.js\n",
  };

  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    jsonResponse({ runId: "run_81", phase: "running", retryAfterMs: 750 }, { status: 202 }),
    new Response("", { status: 202, headers: { "Retry-After": "3" } }),
    jsonResponse(finishedBody, { status: 200 }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  // 202 with JSON body
  const pending1 = await run.result();
  assert.equal(pending1.pending, true);
  assert.equal(pending1.status, "pending");
  assert.equal(pending1.runId, "run_81");
  assert.equal(pending1.phase, "running");
  assert.equal(pending1.retryAfterMs, 750);
  assert.equal(calls.length, 2); // strictly one request

  // 202 with empty body and Retry-After header
  const pending2 = await run.result();
  assert.equal(pending2.pending, true);
  assert.equal(pending2.status, "pending");
  assert.equal(pending2.runId, "run_81");
  assert.equal(pending2.retryAfterMs, 3000);
  assert.equal(calls.length, 3); // strictly one request

  // 200 finished
  const finished = await run.result();
  assert.equal(finished.pending, false);
  assert.equal(finished.status, "finished");
  assert.equal(finished.runId, "run_81");
  assert.equal(finished.outcome, "succeeded");
  assert.deepEqual(finished.verification, { status: "passed", suite: "parser-v1" });
  assert.equal(finished.patch, finishedBody.patch);
  assert.equal(calls.length, 4);
});

test("run.pollResult is strictly bounded and returns finished or final pending result", async () => {
  const slept = [];
  const fakeSleep = async (ms) => {
    slept.push(ms);
  };

  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    // First pollResult: 202 -> 200
    jsonResponse({ runId: "run_81", phase: "verifying" }, { status: 202, headers: { "Retry-After": "1" } }),
    jsonResponse({
      runId: "run_81",
      outcome: "succeeded",
      verification: { status: "passed" },
      patch: "",
    }),
    // Second pollResult: stays 202 across maxAttempts=2
    jsonResponse({ runId: "run_81", phase: "running", retryAfterMs: 100 }, { status: 202 }),
    jsonResponse({ runId: "run_81", phase: "running", retryAfterMs: 100 }, { status: 202 }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  const done = await run.pollResult({ maxAttempts: 3, maxWaitMs: 5000, sleep: fakeSleep });
  assert.equal(done.pending, false);
  assert.equal(done.outcome, "succeeded");
  assert.deepEqual(slept, [1000]);

  const stillPending = await run.pollResult({ maxAttempts: 2, maxWaitMs: 5000, sleep: fakeSleep });
  assert.equal(stillPending.pending, true);
  assert.equal(calls.length, 5); // did not exceed maxAttempts
});

test("run.cancel posts to /runs/{id}/cancel with optional reason and Idempotency-Key", async () => {
  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "cancelling" }, { status: 202 }),
    new Response(null, { status: 204 }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  const res1 = await run.cancel({ reason: "operator", idempotencyKey: "cancel-81-1" });
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].url, `${BASE_URL}/runs/run_81/cancel`);
  assert.equal(calls[1].headers["Idempotency-Key"], "cancel-81-1");
  assert.deepEqual(calls[1].body, { reason: "operator" });
  assert.equal(res1.phase, "cancelling");

  const res2 = await run.cancel();
  assert.deepEqual(calls[2].body, {});
  assert.equal(res2.id, "run_81");
  assert.equal(res2.phase, "cancelling");
});

test("JSON error bodies {error:{code,message,path?,retry?}} map to CloudAgentError", async () => {
  const { fakeFetch } = createFakeFetch([
    jsonResponse(
      {
        error: {
          code: "PLAN_STALE",
          message: "Plan digest no longer matches policy revision",
          path: "/digest",
          retry: "replan",
          diff: { "/policy/profile": "strict" },
        },
      },
      {
        status: 409,
        statusText: "Conflict",
        headers: { "X-Request-Id": "req_99", "Retry-After": "5" },
      }
    ),
    jsonResponse(
      {
        error: {
          code: "CURSOR_EXPIRED",
          message: "Event retention window elapsed",
          retry: "reload_summary",
        },
        earliestSequence: 120,
      },
      { status: 410 }
    ),
    new Response("<html>502 Bad Gateway</html>", {
      status: 502,
      statusText: "Bad Gateway",
      headers: { "content-type": "text/html" },
    }),
    new Response("{invalid json", {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
    () => Promise.reject(new Error("ECONNREFUSED")),
  ]);

  const client = createClient({
    baseUrl: BASE_URL,
    token: "super-secret-bearer-token",
    fetch: fakeFetch,
  });

  await assert.rejects(
    () => client.runs.start({ planId: "pl_1", digest: "old" }, { idempotencyKey: "k1" }),
    (err) => {
      assert.ok(err instanceof CloudAgentError);
      assert.equal(err.code, "PLAN_STALE");
      assert.equal(err.message, "Plan digest no longer matches policy revision");
      assert.equal(err.status, 409);
      assert.equal(err.path, "/digest");
      assert.equal(err.retry, "replan");
      assert.equal(err.retryAfterMs, 5000);
      assert.equal(err.requestId, "req_99");
      assert.deepEqual(err.details, { diff: { "/policy/profile": "strict" } });
      assert.equal(err.message.includes("super-secret-bearer-token"), false);
      return true;
    }
  );

  // 410 CURSOR_EXPIRED retains top-level summary/earliestSequence in details
  await assert.rejects(
    () => client.runs.get("run_expired"),
    (err) => {
      assert.ok(isCloudAgentError(err));
      assert.equal(err.status, 410);
      assert.equal(err.code, "CURSOR_EXPIRED");
      assert.deepEqual(err.details, { earliestSequence: 120 });
      return true;
    }
  );

  // Non-JSON proxy error
  await assert.rejects(
    () => client.runs.get("run_502"),
    (err) => {
      assert.ok(isCloudAgentError(err));
      assert.equal(err.status, 502);
      assert.equal(err.code, "HTTP_ERROR");
      assert.match(err.message, /502/);
      return true;
    }
  );

  // Malformed 200 JSON
  await assert.rejects(
    () => client.runs.get("run_bad_json"),
    (err) => {
      assert.ok(isCloudAgentError(err));
      assert.equal(err.status, 200);
      assert.equal(err.code, "PROTOCOL_ERROR");
      return true;
    }
  );

  // Network failure
  await assert.rejects(
    () => client.runs.get("run_net_err"),
    (err) => {
      assert.ok(isCloudAgentError(err));
      assert.equal(err.status, null);
      assert.equal(err.code, "NETWORK_ERROR");
      assert.match(err.message, /ECONNREFUSED/);
      assert.equal(err.message.includes("super-secret-bearer-token"), false);
      return true;
    }
  );
});

test("client.run convenience resolves and starts ready plans, rejecting non-ready or consent plans", async () => {
  const spec = {
    source: { repository: "repo_1", commit: "abc" },
    task: { text: "Fix bug" },
  };

  const { fakeFetch, calls } = createFakeFetch([
    // 1. Ready plan -> starts run
    jsonResponse({ ready: true, id: "pl_1", digest: "d_1", requiredConsents: [] }),
    jsonResponse({ id: "run_1", sessionId: "ses_1", phase: "accepted" }, { status: 202 }),
    // 2. Rejected plan -> throws PLAN_REJECTED without POST /runs
    jsonResponse({ ready: false, issues: [{ code: "POLICY_DENIED" }] }),
    // 3. Consent required -> throws CONSENT_REQUIRED without POST /runs
    jsonResponse({
      ready: true,
      id: "pl_2",
      digest: "d_2",
      requiredConsents: [{ id: "egress-1" }],
    }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });

  const handle = await client.run(spec, { idempotencyKey: "k-ready" });
  assert.equal(handle.id, "run_1");
  assert.equal(calls.length, 2);

  await assert.rejects(
    () => client.run(spec, { idempotencyKey: "k-rejected" }),
    (err) => isCloudAgentError(err) && err.code === "PLAN_REJECTED" && err.details?.plan?.ready === false
  );
  assert.equal(calls.length, 3); // did NOT call POST /runs

  await assert.rejects(
    () => client.run(spec, { idempotencyKey: "k-consent" }),
    (err) => isCloudAgentError(err) && err.code === "CONSENT_REQUIRED"
  );
  assert.equal(calls.length, 4); // did NOT call POST /runs
});

test("client supports minimal mock Response objects and timeoutMs", async () => {
  // Minimal fake fetch response without .text() or Headers instance
  const minimalFetch = async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    headers: { "X-Request-Id": "req_min" },
    json: async () => ({ id: "run_min", sessionId: "ses_min", phase: "running" }),
  });

  const client1 = createClient({ baseUrl: BASE_URL, fetch: minimalFetch });
  const run = await client1.runs.get("run_min");
  assert.equal(run.id, "run_min");

  // timeoutMs aborts slow fetch
  const slowFetch = (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        reject(signal.reason ?? new DOMException("Timed out", "AbortError"));
      });
    });

  const client2 = createClient({ baseUrl: BASE_URL, fetch: slowFetch, timeoutMs: 25 });
  await assert.rejects(
    () => client2.runs.get("run_slow"),
    (err) => isCloudAgentError(err) && err.code === "TIMEOUT_ERROR"
  );
});

test("in-flight AbortSignal, Retry-After HTTP-date, result protocol checks, and header deduplication", async () => {
  const futureDate = new Date(Date.now() + 10_000).toUTCString();
  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    // 202 with HTTP-date Retry-After
    new Response("", { status: 202, headers: { "Retry-After": futureDate } }),
    // Unexpected 204 on /result
    new Response(null, { status: 204 }),
    // Mismatched runId on 200 /result
    jsonResponse({ runId: "run_other", outcome: "succeeded" }),
    // Missing outcome on 200 /result
    jsonResponse({ runId: "run_81" }),
    // Omitted attemptId on run-level event
    jsonResponse({
      events: [
        {
          version: 1,
          id: "evt_1",
          runId: "run_81",
          sequence: 1,
          kind: "run.accepted",
          recordedAt: "2026-12-28T10:01:00.000Z",
          data: {},
        },
      ],
      hasMore: false,
    }),
    // In-flight abort during fetch
    (_record) =>
      new Promise((_resolve, reject) => {
        _record.signal.addEventListener("abort", () => {
          reject(_record.signal.reason ?? new DOMException("Aborted", "AbortError"));
        });
      }),
  ]);

  const client = createClient({
    baseUrl: BASE_URL,
    token: "real-token",
    headers: { authorization: "Basic stale" },
    fetch: fakeFetch,
  });

  const run = await client.runs.get("run_81");
  assert.equal(calls[0].headers.Authorization, "Bearer real-token");
  assert.equal("authorization" in calls[0].headers, false);

  const pendingDate = await run.result();
  assert.equal(pendingDate.pending, true);
  assert.equal(typeof pendingDate.retryAfterMs, "number");
  assert.ok(pendingDate.retryAfterMs > 0 && pendingDate.retryAfterMs <= 12_000);

  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(
      () => run.result(),
      (err) => isCloudAgentError(err) && err.code === "PROTOCOL_ERROR"
    );
  }

  const events = [];
  for await (const evt of run.events()) {
    events.push(evt);
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].attemptId, undefined);

  // Abort while fetch is in flight
  const controller = new AbortController();
  const streamPromise = (async () => {
    for await (const _ of run.events({ signal: controller.signal })) {
      // unreachable
    }
  })();
  queueMicrotask(() => controller.abort());
  await assert.rejects(() => streamPromise, (err) => err.name === "AbortError");
});

/**
 * Helper to create an SSE Response from raw byte chunks.
 */
function sseResponse(chunks, { status = 200, headers = {} } = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream", ...headers },
  });
}

test("runs.list queries /runs with optional filters and returns frozen summaries", async () => {
  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({
      runs: [
        { id: "run_1", sessionId: "ses_1", phase: "running" },
        { id: "run_2", sessionId: "ses_2", phase: "finished" },
      ],
    }),
    jsonResponse({
      runs: [{ id: "run_1", sessionId: "ses_1", phase: "running" }],
    }),
    jsonResponse({ items: [] }),
    jsonResponse({ runs: [{ id: "run_bad", phase: "running" }] }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });

  const all = await client.runs.list();
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, `${BASE_URL}/runs`);
  assert.equal(all.length, 2);
  assert.equal(Object.isFrozen(all), true);
  assert.equal(Object.isFrozen(all[0]), true);

  const filtered = await client.runs.list({ phase: "running", limit: 10 });
  assert.equal(calls[1].url, `${BASE_URL}/runs?phase=running&limit=10`);
  assert.equal(filtered.length, 1);

  await assert.rejects(() => client.runs.list({ limit: 0 }), RangeError);
  await assert.rejects(() => client.runs.list({ phase: "  " }), TypeError);

  await assert.rejects(
    () => client.runs.list(),
    (err) => isCloudAgentError(err) && err.code === "PROTOCOL_ERROR"
  );
  await assert.rejects(
    () => client.runs.list(),
    (err) => isCloudAgentError(err) && err.code === "PROTOCOL_ERROR"
  );
});

test("run.handoff posts spec with Idempotency-Key and returns a new RunHandle", async () => {
  const nextSpec = {
    source: { repository: "repo_1", commit: "def456" },
    task: { text: "Add regression test for edge case." },
  };

  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "finished" }),
    jsonResponse(
      { id: "run_82", sessionId: "ses_12", phase: "accepted", parentRunId: "run_81" },
      { status: 202 }
    ),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  await assert.rejects(
    () => run.handoff(null, { idempotencyKey: "k-1" }),
    TypeError
  );
  await assert.rejects(
    () => run.handoff(nextSpec, { idempotencyKey: "" }),
    TypeError
  );

  const next = await run.handoff(nextSpec, { idempotencyKey: "handoff-81-to-82" });
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].url, `${BASE_URL}/runs/run_81/handoff`);
  assert.equal(calls[1].headers["Idempotency-Key"], "handoff-81-to-82");
  assert.deepEqual(calls[1].body, { spec: nextSpec });
  assert.equal(next.id, "run_82");
  assert.equal(next.sessionId, "ses_12");
  assert.equal(next.phase, "accepted");
  assert.equal(Object.isFrozen(next), true);
});

test("run.interrupt posts operationId and handles JSON and 204 responses", async () => {
  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running", interruptedOperationId: "op_7" }),
    new Response(null, { status: 204 }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  await assert.rejects(() => run.interrupt(""), TypeError);

  const res1 = await run.interrupt("op_7");
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].url, `${BASE_URL}/runs/run_81/interrupt`);
  assert.deepEqual(calls[1].body, { operationId: "op_7" });
  assert.equal(res1.interruptedOperationId, "op_7");

  const res2 = await run.interrupt("op_8");
  assert.equal(res2.id, "run_81");
  assert.equal(res2.operationId, "op_8");
  assert.equal(res2.interrupted, true);
});

test("run.stream parses SSE events across split multi-byte UTF-8 chunks, ignores comments, and stops on run.finished", async () => {
  const encoder = new TextEncoder();
  const deltaJson = JSON.stringify({ kind: "text.delta", data: { text: "héllo 🌍!" } });
  const deltaFrame = encoder.encode(`event: text.delta\ndata: ${deltaJson}\n\n`);
  // Split directly inside the 4-byte emoji UTF-8 sequence
  const emojiBytes = encoder.encode("🌍");
  const fullStr = new TextDecoder().decode(deltaFrame);
  const splitIdx = deltaFrame.findIndex((_b, i) =>
    deltaFrame.slice(i, i + emojiBytes.length).every((v, j) => v === emojiBytes[j])
  );
  assert.ok(splitIdx > 0 && fullStr.includes("🌍"));

  const part1 = deltaFrame.slice(0, splitIdx + 2);
  const part2 = deltaFrame.slice(splitIdx + 2);
  const durable = JSON.stringify(makeEvent(3, { kind: "tool.finished", data: { name: "read_file" } }));
  const finished = JSON.stringify(makeEvent(4, { kind: "run.finished", data: { outcome: "succeeded" } }));
  const afterFinished = JSON.stringify(makeEvent(5, { kind: "never.seen" }));

  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    sseResponse([
      ": keepalive\r\n",
      part1,
      part2,
      `id: 3\r\ndata: ${durable}\r\n\r\n`,
      `id: 4\nevent: run.finished\ndata: ${finished}\n\n`,
      `id: 5\ndata: ${afterFinished}\n\n`,
    ]),
    sseResponse([`data: {not-json\n\n`]),
  ]);

  const client = createClient({ baseUrl: BASE_URL, token: "tok", fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  const received = [];
  for await (const event of run.stream({ after: 2 })) {
    received.push(event);
  }

  assert.equal(calls[1].method, "GET");
  assert.equal(calls[1].url, `${BASE_URL}/runs/run_81/stream?after=2`);
  assert.equal(calls[1].headers.Accept, "text/event-stream");
  assert.equal(calls[1].headers["Last-Event-ID"], "2");
  assert.equal(calls[1].headers.Authorization, "Bearer tok");

  assert.equal(received.length, 3);
  assert.deepEqual(received[0], { kind: "text.delta", data: { text: "héllo 🌍!" } });
  assert.equal(received[1].sequence, 3);
  assert.equal(received[1].kind, "tool.finished");
  assert.equal(received[2].sequence, 4);
  assert.equal(received[2].kind, "run.finished");

  // Invalid JSON frame raises PROTOCOL_ERROR
  await assert.rejects(
    async () => {
      for await (const _ of run.stream()) {
        // unreachable
      }
    },
    (err) => isCloudAgentError(err) && err.code === "PROTOCOL_ERROR"
  );
});

test("run.stream supports AbortSignal mid-stream", async () => {
  const controller = new AbortController();
  const encoder = new TextEncoder();
  const frame = encoder.encode(`data: ${JSON.stringify({ kind: "text.delta", data: { text: "hi" } })}\n\n`);

  const infiniteStream = new ReadableStream({
    start(streamController) {
      streamController.enqueue(frame);
    },
    pull() {
      return new Promise(() => {});
    },
  });

  const { fakeFetch } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    new Response(infiniteStream, { status: 200, headers: { "content-type": "text/event-stream" } }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  const seen = [];
  await assert.rejects(
    async () => {
      for await (const event of run.stream({ signal: controller.signal })) {
        seen.push(event);
        controller.abort();
      }
    },
    (err) => err.name === "AbortError"
  );
  assert.equal(seen.length, 1);
});

test("run.wait uses stream() when available and falls back to polling on 404", async () => {
  const slept = [];
  const fakeSleep = async (ms) => {
    slept.push(ms);
  };

  const { fakeFetch, calls } = createFakeFetch([
    jsonResponse({ id: "run_81", sessionId: "ses_12", phase: "running" }),
    // 1. Stream path: initial result 202 -> SSE run.finished -> final result 200
    jsonResponse({ runId: "run_81", phase: "running" }, { status: 202 }),
    sseResponse([
      `: keepalive\n`,
      `data: ${JSON.stringify({ kind: "text.delta", data: { text: "working" } })}\n\n`,
      `data: ${JSON.stringify(makeEvent(1, { kind: "run.finished", data: { outcome: "succeeded" } }))}\n\n`,
    ]),
    jsonResponse({
      runId: "run_81",
      outcome: "succeeded",
      verification: { status: "passed" },
    }),
    // 2. 404 fallback path: initial result 202 -> stream 404 -> poll 202 -> poll 200
    jsonResponse({ runId: "run_81", phase: "running" }, { status: 202 }),
    jsonResponse({ error: { code: "NOT_FOUND", message: "No stream" } }, { status: 404 }),
    jsonResponse({ runId: "run_81", phase: "verifying", retryAfterMs: 10 }, { status: 202 }),
    jsonResponse({
      runId: "run_81",
      outcome: "succeeded",
      verification: { status: "passed" },
    }),
    // 3. Already finished: returns immediately without calling /stream
    jsonResponse({
      runId: "run_81",
      outcome: "succeeded",
      verification: { status: "passed" },
    }),
  ]);

  const client = createClient({ baseUrl: BASE_URL, fetch: fakeFetch });
  const run = await client.runs.get("run_81");

  const viaStream = await run.wait({ maxWaitMs: 5000, sleep: fakeSleep });
  assert.equal(viaStream.pending, false);
  assert.equal(viaStream.outcome, "succeeded");
  assert.equal(calls[2].url, `${BASE_URL}/runs/run_81/stream?after=0`);

  const viaFallback = await run.wait({ maxWaitMs: 5000, pollIntervalMs: 10, sleep: fakeSleep });
  assert.equal(viaFallback.pending, false);
  assert.equal(viaFallback.outcome, "succeeded");
  assert.deepEqual(slept, [10]);

  const immediate = await run.wait();
  assert.equal(immediate.pending, false);
  assert.equal(calls.length, 9);
});
