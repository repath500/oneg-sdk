import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inspect } from "node:util";
import {
  DEFAULT_TIMEOUT_MS,
  HARNESS_TOOLS,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  ProviderError,
  createProvider,
  isProviderError,
} from "./index.mjs";

const SHA256_SAMPLE = createHash("sha256").update('{\n  "minute": 60,\n  "hour": 360\n}\n').digest("hex");
const SECRET_KEY = "sk-super-secret-do-not-leak-987654321";

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function toolCallPayload({
  id = "call_1",
  name,
  args,
  model = "gpt-5-mini",
  promptTokens = 120,
  completionTokens = 35,
  finishReason = "tool_calls",
  content = null,
}) {
  return {
    id: "chatcmpl_test",
    object: "chat.completion",
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
          tool_calls: [
            {
              id,
              type: "function",
              function: {
                name,
                arguments: typeof args === "string" ? args : JSON.stringify(args),
              },
            },
          ],
        },
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

function donePayload({
  content = "Updated src/units.json and verified checks pass.",
  model = "gpt-5-mini",
  promptTokens = 210,
  completionTokens = 18,
  finishReason = "stop",
}) {
  return {
    id: "chatcmpl_done",
    object: "chat.completion",
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
        },
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

function createScriptedFetch(handlers) {
  const calls = [];
  let index = 0;

  async function fakeFetch(url, init = {}) {
    const record = {
      url: String(url),
      method: init.method,
      headers: { ...(init.headers ?? {}) },
      redirect: init.redirect,
      signal: init.signal,
      rawBody: typeof init.body === "string" ? init.body : undefined,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(record);
    const handler = handlers[index++];
    assert.ok(handler, `Unexpected fetch call #${index}`);
    return typeof handler === "function" ? handler(record) : handler;
  }

  return { fakeFetch, calls };
}

function assertNoLeak(err, forbiddenSnippets) {
  const serialized = `${err.message}\n${err.stack ?? ""}\n${inspect(err, { depth: 6 })}`;
  for (const snippet of forbiddenSnippets) {
    assert.equal(
      serialized.includes(snippet),
      false,
      `Error leaked forbidden text: ${snippet}`
    );
  }
}

test("createProvider validates options strictly and hides apiKey", () => {
  assert.throws(() => createProvider(null), TypeError);
  assert.throws(() => createProvider([]), TypeError);
  assert.throws(() => createProvider({ id: "unknown-provider", apiKey: SECRET_KEY }), TypeError);
  assert.throws(() => createProvider({ id: "openai-direct", apiKey: "" }), TypeError);
  assert.throws(() => createProvider({ id: "openai-direct", apiKey: "   " }), TypeError);
  assert.throws(() => createProvider({ id: "openai-direct", apiKey: ` ${SECRET_KEY}` }), TypeError);
  assert.throws(
    () => createProvider({ id: "openai-direct", apiKey: `${SECRET_KEY}\r\nX-Bad: 1` }),
    (err) => {
      assert.ok(err instanceof TypeError);
      assertNoLeak(err, [SECRET_KEY]);
      return true;
    }
  );
  assert.throws(() => createProvider({ id: "openai-direct", apiKey: SECRET_KEY, fetch: "nope" }), TypeError);
  assert.throws(() => createProvider({ id: "openai-direct", apiKey: SECRET_KEY, timeoutMs: 0 }), RangeError);
  assert.throws(() => createProvider({ id: "openai-direct", apiKey: SECRET_KEY, timeoutMs: -5 }), RangeError);
  assert.throws(() => createProvider({ id: "openai-direct", apiKey: SECRET_KEY, timeoutMs: 1.5 }), RangeError);
  assert.throws(() => createProvider({ id: "openai-direct", apiKey: SECRET_KEY, timeoutMs: "50" }), TypeError);

  // openai-direct rejects upstream override
  assert.throws(
    () => createProvider({ id: "openai-direct", apiKey: SECRET_KEY, upstream: "openai" }),
    TypeError
  );

  // openrouter takes an optional upstream pin, which must be valid
  assert.equal("upstream" in createProvider({ id: "openrouter", apiKey: SECRET_KEY }), false);
  assert.throws(() => createProvider({ id: "openrouter", apiKey: SECRET_KEY, upstream: "" }), TypeError);
  assert.throws(() => createProvider({ id: "openrouter", apiKey: SECRET_KEY, upstream: " openai" }), TypeError);
  assert.throws(() => createProvider({ id: "openrouter", apiKey: SECRET_KEY, upstream: "openai/../azure" }), TypeError);
  assert.throws(() => createProvider({ id: "openrouter", apiKey: SECRET_KEY, upstream: "/openai" }), TypeError);
  assert.throws(() => createProvider({ id: "openrouter", apiKey: SECRET_KEY, upstream: "openai/" }), TypeError);

  const openai = createProvider({ id: "openai-direct", apiKey: SECRET_KEY, fetch: async () => new Response("{}") });
  assert.equal(openai.id, "openai-direct");
  assert.equal(Object.isFrozen(openai), true);
  assert.deepEqual(Object.keys(openai), ["id", "complete"]);
  assert.equal(inspect(openai).includes(SECRET_KEY), false);

  const openrouter = createProvider({
    id: "openrouter",
    apiKey: SECRET_KEY,
    upstream: "google-vertex/us-east5",
    fetch: async () => new Response("{}"),
  });
  assert.equal(openrouter.id, "openrouter");
  assert.equal(Object.isFrozen(openrouter), true);
  assert.ok(DEFAULT_TIMEOUT_MS > 0);
  assert.ok(MAX_REQUEST_BYTES > 0);
  assert.ok(MAX_RESPONSE_BYTES > 0);
});

test("HARNESS_TOOLS defines exact Blood harness tool schemas", () => {
  const byName = new Map(HARNESS_TOOLS.map((t) => [t.function.name, t.function.parameters]));
  assert.deepEqual([...byName.keys()], ["read", "list", "search", "apply_patch", "run_recipe"]);

  assert.deepEqual(Object.keys(byName.get("read").properties), ["path"]);
  assert.deepEqual(byName.get("read").required, ["path"]);
  assert.equal(byName.get("read").additionalProperties, false);

  assert.deepEqual(Object.keys(byName.get("list").properties), []);
  assert.deepEqual(byName.get("list").required, []);
  assert.equal(byName.get("list").additionalProperties, false);

  assert.deepEqual(Object.keys(byName.get("search").properties), ["query"]);
  assert.deepEqual(byName.get("search").required, ["query"]);
  assert.equal(byName.get("search").additionalProperties, false);

  assert.deepEqual(Object.keys(byName.get("apply_patch").properties), [
    "path",
    "expected",
    "before",
    "after",
  ]);
  assert.deepEqual(byName.get("apply_patch").required, ["path", "expected", "before", "after"]);
  assert.equal(byName.get("apply_patch").additionalProperties, false);
  assert.match(byName.get("apply_patch").properties.expected.description, /SHA-256/i);

  assert.deepEqual(Object.keys(byName.get("run_recipe").properties), ["recipe"]);
  assert.deepEqual(byName.get("run_recipe").required, ["recipe"]);
  assert.deepEqual(byName.get("run_recipe").properties.recipe.enum, ["verify"]);
  assert.equal(byName.get("run_recipe").additionalProperties, false);
});

test("openai-direct executes multi-turn tool loop across all 5 tools and done with history reconstruction", async () => {
  const task = "Correct the seconds in an hour without changing minutes.";
  const { fakeFetch, calls } = createScriptedFetch([
    jsonResponse(toolCallPayload({ id: "c1", name: "list", args: {}, model: "gpt-5-mini-2026-01" })),
    jsonResponse(toolCallPayload({ id: "c2", name: "search", args: { query: "hour" }, model: "gpt-5-mini-2026-01" })),
    jsonResponse(toolCallPayload({ id: "c3", name: "read", args: { path: "src/units.json" }, model: "gpt-5-mini-2026-01" })),
    jsonResponse(
      toolCallPayload({
        id: "c4",
        name: "apply_patch",
        args: {
          path: "src/units.json",
          expected: SHA256_SAMPLE,
          before: '"hour": 360',
          after: '"hour": 3600',
        },
        model: "gpt-5-mini-2026-01",
      })
    ),
    jsonResponse(toolCallPayload({ id: "c5", name: "run_recipe", args: { recipe: "verify" }, model: "gpt-5-mini-2026-01" })),
    jsonResponse(
      donePayload({
        content: "Fixed hour to 3600 seconds and verify passed.",
        model: "gpt-5-mini-2026-01",
        promptTokens: 512,
        completionTokens: 24,
      })
    ),
  ]);

  const provider = createProvider({
    id: "openai-direct",
    apiKey: SECRET_KEY,
    fetch: fakeFetch,
  });

  const facts = [];
  const toolOutputs = {
    c1: JSON.stringify({ files: ["src/units.json"] }),
    c2: JSON.stringify({ matches: [{ path: "src/units.json", line: 3 }] }),
    c3: JSON.stringify({ text: '{\n  "minute": 60,\n  "hour": 360\n}\n', digest: SHA256_SAMPLE }),
    c4: JSON.stringify({ digest: "a".repeat(64) }),
    c5: JSON.stringify({ status: "passed" }),
  };

  let finalTurn;
  for (let step = 0; step < 6; step += 1) {
    const res = await provider.complete({
      model: "gpt-5-mini",
      task,
      facts,
      maxOutputTokens: step === 0 ? 1024 : undefined,
    });
    assert.deepEqual(Object.keys(res), ["fact", "usage", "model"]);
    assert.deepEqual(Object.keys(res.fact), ["kind", "callId", "name", "args"]);
    assert.equal(res.model, "gpt-5-mini-2026-01");

    if (res.fact.kind === "done") {
      finalTurn = res;
      break;
    }

    facts.push(res.fact);
    facts.push({
      kind: "result",
      callId: res.fact.callId,
      name: res.fact.name,
      args: toolOutputs[res.fact.callId],
    });
  }

  assert.ok(finalTurn);
  assert.deepEqual(finalTurn, {
    fact: {
      kind: "done",
      callId: "",
      name: "",
      args: "Fixed hour to 3600 seconds and verify passed.",
    },
    usage: { inputTokens: 512, outputTokens: 24 },
    model: "gpt-5-mini-2026-01",
  });

  // Verify wire request details on turn 1
  assert.equal(calls.length, 6);
  assert.equal(calls[0].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].redirect, "error");
  assert.equal(calls[0].headers.Authorization, `Bearer ${SECRET_KEY}`);
  assert.equal(calls[0].headers["Content-Type"], "application/json");
  assert.equal(calls[0].headers.Accept, "application/json");
  assert.equal(calls[0].body.model, "gpt-5-mini");
  assert.equal(calls[0].body.stream, false);
  assert.equal(calls[0].body.parallel_tool_calls, false);
  assert.equal(calls[0].body.tool_choice, "auto");
  assert.equal(calls[0].body.max_completion_tokens, 1024);
  assert.equal("provider" in calls[0].body, false);
  assert.deepEqual(calls[0].body.tools, HARNESS_TOOLS);
  assert.equal(calls[0].body.messages.length, 2);
  assert.equal(calls[0].body.messages[0].role, "system");
  for (const toolName of ["read", "list", "search", "apply_patch", "run_recipe"]) {
    assert.ok(calls[0].body.messages[0].content.includes(toolName));
  }
  assert.deepEqual(calls[0].body.messages[1], { role: "user", content: task });

  // Turn 2 omitted maxOutputTokens -> max_completion_tokens omitted
  assert.equal("max_completion_tokens" in calls[1].body, false);

  // Turn 6 reconstructed full 5-pair tool history (2 + 10 = 12 messages)
  const finalMessages = calls[5].body.messages;
  assert.equal(finalMessages.length, 12);
  assert.deepEqual(finalMessages[2], {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "c1", type: "function", function: { name: "list", arguments: "{}" } }],
  });
  assert.deepEqual(finalMessages[3], {
    role: "tool",
    tool_call_id: "c1",
    content: toolOutputs.c1,
  });
  assert.deepEqual(finalMessages[10], {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "c5",
        type: "function",
        function: { name: "run_recipe", arguments: '{"recipe":"verify"}' },
      },
    ],
  });
  assert.deepEqual(finalMessages[11], {
    role: "tool",
    tool_call_id: "c5",
    content: toolOutputs.c5,
  });
});

test("openrouter pins upstream and disables fallback on wire request", async () => {
  const { fakeFetch, calls } = createScriptedFetch([
    jsonResponse(
      toolCallPayload({
        id: "or_call_1",
        name: "read",
        args: { path: "README.md" },
        model: "openai/gpt-5-mini",
        promptTokens: 80,
        completionTokens: 15,
      }),
      { headers: { "x-request-id": "req_or_001" } }
    ),
    jsonResponse(
      donePayload({
        content: "Inspection complete.",
        model: "openai/gpt-5-mini",
        promptTokens: 140,
        completionTokens: 12,
      })
    ),
  ]);

  const provider = createProvider({
    id: "openrouter",
    apiKey: SECRET_KEY,
    upstream: "openai",
    fetch: fakeFetch,
  });

  const turn1 = await provider.complete({
    model: "openai/gpt-5-mini",
    task: "Inspect README.md",
    facts: [],
    maxOutputTokens: 2048,
  });

  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[0].redirect, "error");
  assert.deepEqual(calls[0].body.provider, {
    only: ["openai"],
    allow_fallbacks: false,
  });
  assert.equal(calls[0].body.parallel_tool_calls, false);
  assert.equal(calls[0].body.max_completion_tokens, 2048);
  assert.deepEqual(turn1, {
    fact: {
      kind: "call",
      callId: "or_call_1",
      name: "read",
      args: '{"path":"README.md"}',
    },
    usage: { inputTokens: 80, outputTokens: 15 },
    model: "openai/gpt-5-mini",
  });

  const turn2 = await provider.complete({
    model: "openai/gpt-5-mini",
    task: "Inspect README.md",
    facts: [
      turn1.fact,
      { kind: "result", callId: "or_call_1", name: "read", args: '{"text":"hello","digest":"..."}' },
    ],
  });
  assert.equal(turn2.fact.kind, "done");
  assert.equal(turn2.fact.callId, "");
  assert.equal(turn2.fact.name, "");
  assert.equal(turn2.fact.args, "Inspection complete.");
});

test("rejects malformed inputs, invalid harness histories, and oversized requests before calling fetch", async () => {
  let fetchCalls = 0;
  const provider = createProvider({
    id: "openai-direct",
    apiKey: SECRET_KEY,
    fetch: async () => {
      fetchCalls += 1;
      return jsonResponse(donePayload({}));
    },
  });

  // Invalid complete() arguments
  await assert.rejects(() => provider.complete(null), TypeError);
  await assert.rejects(() => provider.complete({ model: "", task: "hi", facts: [] }), TypeError);
  await assert.rejects(() => provider.complete({ model: "gpt-5", task: "   ", facts: [] }), TypeError);
  await assert.rejects(() => provider.complete({ model: "gpt-5", task: "hi", facts: "bad" }), TypeError);
  await assert.rejects(() => provider.complete({ model: "gpt-5", task: "hi", facts: [], signal: {} }), TypeError);
  await assert.rejects(
    () => provider.complete({ model: "gpt-5", task: "hi", facts: [], maxOutputTokens: 0 }),
    RangeError
  );

  // Invalid histories
  const badHistories = [
    // Missing/extra keys
    [{ kind: "call", callId: "c1", name: "list" }],
    [{ kind: "call", callId: "c1", name: "list", args: "{}", extra: "x" }],
    // Unresolved pending call
    [{ kind: "call", callId: "c1", name: "list", args: "{}" }],
    // Result without call
    [{ kind: "result", callId: "c1", name: "list", args: "{}" }],
    // Mismatched result callId
    [
      { kind: "call", callId: "c1", name: "list", args: "{}" },
      { kind: "result", callId: "c2", name: "list", args: "{}" },
    ],
    // Mismatched result tool name
    [
      { kind: "call", callId: "c1", name: "list", args: "{}" },
      { kind: "result", callId: "c1", name: "read", args: "{}" },
    ],
    // Duplicate callId
    [
      { kind: "call", callId: "c1", name: "list", args: "{}" },
      { kind: "result", callId: "c1", name: "list", args: "{}" },
      { kind: "call", callId: "c1", name: "list", args: "{}" },
      { kind: "result", callId: "c1", name: "list", args: "{}" },
    ],
    // Unknown tool
    [
      { kind: "call", callId: "c1", name: "shell", args: "{}" },
      { kind: "result", callId: "c1", name: "shell", args: "{}" },
    ],
    // Duplicate top-level key in call args
    [
      { kind: "call", callId: "c1", name: "read", args: '{"path":"a","path":"b"}' },
      { kind: "result", callId: "c1", name: "read", args: "{}" },
    ],
    // Terminal history (done / cancel)
    [{ kind: "done", callId: "", name: "", args: "already finished" }],
    [{ kind: "cancel", callId: "", name: "", args: "" }],
    // Unknown kind
    [{ kind: "note", callId: "", name: "", args: "hi" }],
  ];

  for (const facts of badHistories) {
    await assert.rejects(
      () => provider.complete({ model: "gpt-5", task: "Fix bug", facts }),
      (err) => isProviderError(err) && err.code === "INVALID_HISTORY"
    );
  }

  // Oversized request exceeding MAX_REQUEST_BYTES
  const hugeTask = "x".repeat(MAX_REQUEST_BYTES + 64);
  await assert.rejects(
    () => provider.complete({ model: "gpt-5", task: hugeTask, facts: [] }),
    (err) => isProviderError(err) && err.code === "REQUEST_TOO_LARGE"
  );

  assert.equal(fetchCalls, 0);
});

test("enforces no redirects across 3xx responses, redirected flag, and fetch redirect rejections", async () => {
  const { fakeFetch, calls } = createScriptedFetch([
    new Response("Moved to https://evil.example/steal", {
      status: 302,
      headers: { location: "https://evil.example/steal" },
    }),
    () => ({
      status: 200,
      redirected: true,
      headers: new Headers(),
      body: null,
      text: async () => JSON.stringify(donePayload({})),
    }),
    () => {
      const err = new TypeError("fetch failed");
      err.cause = new Error("unexpected redirect");
      return Promise.reject(err);
    },
  ]);

  const provider = createProvider({
    id: "openai-direct",
    apiKey: SECRET_KEY,
    fetch: fakeFetch,
  });

  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(
      () => provider.complete({ model: "gpt-5", task: "hi", facts: [] }),
      (err) => {
        assert.ok(isProviderError(err));
        assert.equal(err.code, "REDIRECT_NOT_ALLOWED");
        assertNoLeak(err, [SECRET_KEY, "evil.example"]);
        return true;
      }
    );
  }
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.redirect === "error"));
});

test("enforces no retries and leaks neither secrets nor raw response text in errors", async () => {
  const sensitiveBody = `SENSITIVE_BODY_${SECRET_KEY}_DO_NOT_ECHO`;
  const { fakeFetch, calls } = createScriptedFetch([
    new Response(sensitiveBody, { status: 401, headers: { "x-request-id": SECRET_KEY } }),
    new Response(sensitiveBody, { status: 429, headers: { "x-request-id": "req_rate_1" } }),
    new Response(sensitiveBody, { status: 503 }),
    new Response(sensitiveBody, { status: 400 }),
    new Response(`not json ${sensitiveBody}`, { status: 200 }),
    jsonResponse({ error: { code: 500, message: sensitiveBody } }, { status: 200 }),
    () => Promise.reject(new Error(`ECONNRESET using ${SECRET_KEY} body ${sensitiveBody}`)),
  ]);

  const provider = createProvider({
    id: "openrouter",
    apiKey: SECRET_KEY,
    upstream: "openai",
    fetch: fakeFetch,
  });

  const expected = [
    { code: "AUTH_ERROR", status: 401, requestId: undefined },
    { code: "RATE_LIMITED", status: 429, requestId: "req_rate_1" },
    { code: "UPSTREAM_ERROR", status: 503, requestId: undefined },
    { code: "HTTP_ERROR", status: 400, requestId: undefined },
    { code: "INVALID_RESPONSE", status: 200, requestId: undefined },
    { code: "UPSTREAM_ERROR", status: 200, requestId: undefined },
    { code: "NETWORK_ERROR", status: null, requestId: undefined },
  ];

  for (let i = 0; i < expected.length; i += 1) {
    const exp = expected[i];
    await assert.rejects(
      () => provider.complete({ model: "openai/gpt-5", task: "hi", facts: [] }),
      (err) => {
        assert.ok(err instanceof ProviderError);
        assert.equal(err.code, exp.code);
        assert.equal(err.status, exp.status);
        assert.equal(err.provider, "openrouter");
        assert.equal(err.requestId, exp.requestId);
        assertNoLeak(err, [SECRET_KEY, "SENSITIVE_BODY", "ECONNRESET"]);
        return true;
      }
    );
    // Strict single-attempt guarantee (no retries)
    assert.equal(calls.length, i + 1);
  }
});

test("enforces bounded response size via Content-Length and streaming reader cancellation", async () => {
  let contentLengthStreamRead = false;
  let contentLengthCancelled = false;
  const declaredTooLargeStream = new ReadableStream(
    {
      pull() {
        contentLengthStreamRead = true;
      },
      cancel() {
        contentLengthCancelled = true;
      },
    },
    { highWaterMark: 0 }
  );

  let chunkedChunksEmitted = 0;
  let chunkedCancelled = false;
  const chunk = new Uint8Array(512 * 1024).fill(0x61); // 512 KiB
  const oversizedChunkedStream = new ReadableStream(
    {
      pull(controller) {
        chunkedChunksEmitted += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        chunkedCancelled = true;
      },
    },
    { highWaterMark: 0 }
  );

  const { fakeFetch } = createScriptedFetch([
    new Response(declaredTooLargeStream, {
      status: 200,
      headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) },
    }),
    new Response(oversizedChunkedStream, { status: 200 }),
  ]);

  const provider = createProvider({
    id: "openai-direct",
    apiKey: SECRET_KEY,
    fetch: fakeFetch,
  });

  await assert.rejects(
    () => provider.complete({ model: "gpt-5", task: "hi", facts: [] }),
    (err) => isProviderError(err) && err.code === "RESPONSE_TOO_LARGE"
  );
  assert.equal(contentLengthStreamRead, false);
  assert.equal(contentLengthCancelled, true);

  await assert.rejects(
    () => provider.complete({ model: "gpt-5", task: "hi", facts: [] }),
    (err) => isProviderError(err) && err.code === "RESPONSE_TOO_LARGE"
  );
  assert.equal(chunkedCancelled, true);
  assert.ok(chunkedChunksEmitted <= Math.ceil(MAX_RESPONSE_BYTES / chunk.byteLength) + 1);
});

test("handles pre-aborted signal, in-flight abort, and timeout during fetch and body streaming", async () => {
  let callsMade = 0;
  let stalledBodyCancelled = false;
  let abortBodyCancelled = false;

  const { fakeFetch } = createScriptedFetch([
    // 1. In-flight abort during fetch
    (_record) => {
      callsMade += 1;
      return new Promise(() => {});
    },
    // 2. In-flight abort during stalled response body stream
    () => {
      callsMade += 1;
      const stream = new ReadableStream(
        {
          pull() {
            return new Promise(() => {});
          },
          cancel() {
            abortBodyCancelled = true;
          },
        },
        { highWaterMark: 0 }
      );
      return new Response(stream, { status: 200 });
    },
    // 3. Timeout during fetch (mock ignores signal to prove raceWithAbort still enforces timeout)
    () => {
      callsMade += 1;
      return new Promise(() => {});
    },
    // 4. Timeout during stalled response body stream
    () => {
      callsMade += 1;
      const stalledStream = new ReadableStream(
        {
          pull() {
            return new Promise(() => {});
          },
          cancel() {
            stalledBodyCancelled = true;
          },
        },
        { highWaterMark: 0 }
      );
      return new Response(stalledStream, { status: 200 });
    },
  ]);

  const provider = createProvider({
    id: "openai-direct",
    apiKey: SECRET_KEY,
    fetch: fakeFetch,
    timeoutMs: 40,
  });

  // Pre-aborted signal makes 0 fetch calls
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => provider.complete({ model: "gpt-5", task: "hi", facts: [], signal: preAborted.signal }),
    (err) => isProviderError(err) && err.code === "ABORTED"
  );
  assert.equal(callsMade, 0);

  // In-flight user abort during fetch
  const inFlight = new AbortController();
  const abortPromise = provider.complete({
    model: "gpt-5",
    task: "hi",
    facts: [],
    signal: inFlight.signal,
  });
  queueMicrotask(() => inFlight.abort());
  await assert.rejects(() => abortPromise, (err) => isProviderError(err) && err.code === "ABORTED");
  assert.equal(callsMade, 1);

  // In-flight user abort during response body streaming
  const bodyAbort = new AbortController();
  const bodyAbortPromise = provider.complete({
    model: "gpt-5",
    task: "hi",
    facts: [],
    signal: bodyAbort.signal,
  });
  setTimeout(() => bodyAbort.abort(), 10);
  await assert.rejects(
    () => bodyAbortPromise,
    (err) => isProviderError(err) && err.code === "ABORTED"
  );
  assert.equal(callsMade, 2);
  assert.equal(abortBodyCancelled, true);

  // Timeout during fetch
  await assert.rejects(
    () => provider.complete({ model: "gpt-5", task: "hi", facts: [] }),
    (err) => isProviderError(err) && err.code === "TIMEOUT"
  );
  assert.equal(callsMade, 3);

  // Timeout during stalled response stream
  await assert.rejects(
    () => provider.complete({ model: "gpt-5", task: "hi", facts: [] }),
    (err) => isProviderError(err) && err.code === "TIMEOUT"
  );
  assert.equal(callsMade, 4);
  assert.equal(stalledBodyCancelled, true);
});

test("supports default globalThis.fetch, minimal mock responses, and rejects invalid UTF-8", async () => {
  // Default fetch option works without throwing
  const defaultProvider = createProvider({ id: "openai-direct", apiKey: SECRET_KEY });
  assert.equal(defaultProvider.id, "openai-direct");

  const { fakeFetch } = createScriptedFetch([
    // Minimal mock with .text() only
    () => ({
      status: 200,
      headers: {},
      text: async () => JSON.stringify(donePayload({ content: "via text()" })),
    }),
    // Minimal mock with .json() only
    () => ({
      status: 200,
      headers: {},
      json: async () => donePayload({ content: "via json()" }),
    }),
    // Invalid UTF-8 bytes
    new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200 }),
  ]);

  const provider = createProvider({ id: "openai-direct", apiKey: SECRET_KEY, fetch: fakeFetch });

  const r1 = await provider.complete({ model: "gpt-5", task: "hi", facts: [] });
  assert.equal(r1.fact.args, "via text()");

  const r2 = await provider.complete({ model: "gpt-5", task: "hi", facts: [] });
  assert.equal(r2.fact.args, "via json()");

  await assert.rejects(
    () => provider.complete({ model: "gpt-5", task: "hi", facts: [] }),
    (err) => isProviderError(err) && err.code === "INVALID_RESPONSE"
  );
});

test("validates finish_reason, usage, response shape, single tool call, and exact tool argument schemas", async () => {
  const validApplyPatchDelete = toolCallPayload({
    id: "c_del",
    name: "apply_patch",
    args: { path: "src/a.js", expected: SHA256_SAMPLE, before: "unused()", after: "" },
  });

  const deepJson = `${'{"a":'.repeat(33)}1${"}".repeat(33)}`;

  const negativeCases = [
    // Bad finish reasons
    { body: donePayload({ finishReason: "length" }), code: "INVALID_FINISH_REASON" },
    { body: donePayload({ finishReason: "content_filter" }), code: "INVALID_FINISH_REASON" },
    { body: donePayload({ finishReason: "function_call" }), code: "INVALID_FINISH_REASON" },
    { body: donePayload({ finishReason: null }), code: "INVALID_FINISH_REASON" },
    // Bad usage
    { body: { ...donePayload({}), usage: undefined }, code: "INVALID_RESPONSE" },
    { body: { ...donePayload({}), usage: { prompt_tokens: -1, completion_tokens: 5 } }, code: "INVALID_RESPONSE" },
    { body: { ...donePayload({}), usage: { prompt_tokens: 1.5, completion_tokens: 5 } }, code: "INVALID_RESPONSE" },
    { body: { ...donePayload({}), usage: { prompt_tokens: "10", completion_tokens: 5 } }, code: "INVALID_RESPONSE" },
    // Bad model & choices
    { body: { ...donePayload({}), model: "" }, code: "INVALID_RESPONSE" },
    { body: { ...donePayload({}), choices: [] }, code: "INVALID_RESPONSE" },
    { body: { ...donePayload({}), choices: [donePayload({}).choices[0], donePayload({}).choices[0]] }, code: "INVALID_RESPONSE" },
    // Refusal
    {
      body: {
        ...donePayload({}),
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "no", refusal: "policy" } }],
      },
      code: "INVALID_RESPONSE",
    },
    // Multiple tool calls in one turn (must be strictly 1)
    {
      body: {
        ...toolCallPayload({ id: "c_a", name: "list", args: {} }),
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "c_a", type: "function", function: { name: "list", arguments: "{}" } },
                { id: "c_b", type: "function", function: { name: "list", arguments: "{}" } },
              ],
            },
          },
        ],
      },
      code: "INVALID_RESPONSE",
    },
    // finish_reason tool_calls with empty tool_calls
    {
      body: {
        ...donePayload({}),
        choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [] } }],
      },
      code: "INVALID_RESPONSE",
    },
    // finish_reason stop with tool_calls present
    {
      body: toolCallPayload({ id: "c_bad_stop", name: "list", args: {}, finishReason: "stop", content: "done" }),
      code: "INVALID_RESPONSE",
    },
    // finish_reason stop with empty/whitespace content
    { body: donePayload({ content: "   " }), code: "INVALID_RESPONSE" },
    // Unknown tool
    { body: toolCallPayload({ id: "c_u", name: "shell", args: { cmd: "id" } }), code: "INVALID_RESPONSE" },
    // Invalid callId (whitespace)
    { body: toolCallPayload({ id: "bad id", name: "list", args: {} }), code: "INVALID_RESPONSE" },
    // Reused callId already present in facts
    { body: toolCallPayload({ id: "prior_1", name: "list", args: {} }), code: "INVALID_RESPONSE" },
    // Non-object JSON arguments
    { body: toolCallPayload({ id: "c_arr", name: "list", args: "[]" }), code: "INVALID_RESPONSE" },
    // Duplicate top-level keys (literal and unicode-escaped)
    { body: toolCallPayload({ id: "c_dup1", name: "read", args: '{"path":"a","path":"b"}' }), code: "INVALID_RESPONSE" },
    { body: toolCallPayload({ id: "c_dup2", name: "read", args: '{"\\u0070ath":"a","path":"b"}' }), code: "INVALID_RESPONSE" },
    // Lone surrogate in JSON string
    { body: toolCallPayload({ id: "c_sur", name: "read", args: '{"path":"\\uD800"}' }), code: "INVALID_RESPONSE" },
    // Excessive nesting depth
    { body: toolCallPayload({ id: "c_deep", name: "read", args: deepJson }), code: "INVALID_RESPONSE" },
    // Schema violations per tool
    { body: toolCallPayload({ id: "c_r1", name: "read", args: {} }), code: "INVALID_RESPONSE" },
    { body: toolCallPayload({ id: "c_r2", name: "read", args: { path: "a", extra: "1" } }), code: "INVALID_RESPONSE" },
    { body: toolCallPayload({ id: "c_l1", name: "list", args: { dir: "." } }), code: "INVALID_RESPONSE" },
    { body: toolCallPayload({ id: "c_s1", name: "search", args: { query: "" } }), code: "INVALID_RESPONSE" },
    {
      body: toolCallPayload({
        id: "c_p1",
        name: "apply_patch",
        args: { path: "a", expected: "not-a-sha256", before: "x", after: "y" },
      }),
      code: "INVALID_RESPONSE",
    },
    {
      body: toolCallPayload({
        id: "c_p2",
        name: "apply_patch",
        args: { path: "a", expected: SHA256_SAMPLE.toUpperCase(), before: "x", after: "y" },
      }),
      code: "INVALID_RESPONSE",
    },
    {
      body: toolCallPayload({
        id: "c_p3",
        name: "apply_patch",
        args: { path: "a", expected: SHA256_SAMPLE, before: "", after: "y" },
      }),
      code: "INVALID_RESPONSE",
    },
    { body: toolCallPayload({ id: "c_v1", name: "run_recipe", args: { recipe: "units-v1" } }), code: "INVALID_RESPONSE" },
  ];

  const { fakeFetch } = createScriptedFetch([
    jsonResponse(validApplyPatchDelete),
    ...negativeCases.map((c) => jsonResponse(c.body)),
  ]);

  const provider = createProvider({
    id: "openai-direct",
    apiKey: SECRET_KEY,
    fetch: fakeFetch,
  });

  const priorFacts = [
    { kind: "call", callId: "prior_1", name: "list", args: "{}" },
    { kind: "result", callId: "prior_1", name: "list", args: '{"files":["src/a.js"]}' },
  ];

  // Positive edge case: apply_patch with empty `after` (deleting text) is allowed
  const ok = await provider.complete({ model: "gpt-5", task: "remove unused", facts: priorFacts });
  assert.equal(ok.fact.kind, "call");
  assert.equal(ok.fact.name, "apply_patch");

  // All negative cases must reject with the expected ProviderError code
  for (let i = 0; i < negativeCases.length; i += 1) {
    const expectedCode = negativeCases[i].code;
    await assert.rejects(
      () => provider.complete({ model: "gpt-5", task: "hi", facts: priorFacts }),
      (err) => {
        assert.ok(isProviderError(err), `Case ${i} did not throw ProviderError`);
        assert.equal(err.code, expectedCode, `Case ${i} expected ${expectedCode}, got ${err.code}`);
        return true;
      }
    );
  }
});

test("openrouter without an upstream pin leaves host routing to OpenRouter", async () => {
  const { fakeFetch, calls } = createScriptedFetch([jsonResponse(donePayload({ content: "ok", model: "qwen/test" }))]);
  const provider = createProvider({ id: "openrouter", apiKey: SECRET_KEY, fetch: fakeFetch });
  await provider.complete({ model: "qwen/test", task: "Say ok", facts: [] });
  assert.equal("provider" in calls[0].body, false);
});

// Each reasoning token arrives as its own event, mostly framing.
function reasoningStream(events, { everyMs = 0, stallAfter = Infinity } = {}) {
  const encoder = new TextEncoder();
  const event = (body) => encoder.encode(`data: ${JSON.stringify(body)}\n\n`);
  const thought = event({
    id: "x".repeat(300), model: "test/reasoner",
    choices: [{ index: 0, delta: { role: "assistant", content: "", reasoning: "hm " } }],
  });
  let sent = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      if (sent === stallAfter) return new Promise(() => {});
      if (everyMs) await new Promise((resolve) => setTimeout(resolve, everyMs));
      if (sent++ < events) return controller.enqueue(thought);
      controller.enqueue(event({
        model: "test/reasoner", usage: { prompt_tokens: 3, completion_tokens: events },
        choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
      }));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}
const streamTurn = (response, options) => createProvider({
  id: "openrouter", apiKey: SECRET_KEY, fetch: async () => response, ...options,
}).complete({ model: "test/reasoner", task: "Think", facts: [], stream: true });

test("a long reasoning stream is not held to the limit for a JSON reply", async () => {
  const events = 8000; // about 3.6 MB of SSE
  const reply = await streamTurn(reasoningStream(events));
  assert.equal(reply.fact.kind, "done");
  assert.equal(reply.usage.outputTokens, events);
});

test("a stream is still bounded", async () => {
  await assert.rejects(streamTurn(reasoningStream(90_000)), { code: "RESPONSE_TOO_LARGE" });
});

test("timeoutMs limits silence in a stream, not its whole length", async () => {
  const reply = await streamTurn(reasoningStream(20, { everyMs: 15 }), { timeoutMs: 150 });
  assert.equal(reply.fact.kind, "done");
  await assert.rejects(streamTurn(reasoningStream(20, { stallAfter: 3 }), { timeoutMs: 100 }), { code: "TIMEOUT" });
});
