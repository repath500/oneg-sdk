# Cloud Agent SDK Client (`cloud-agent/client`)

Zero-dependency server-side ES module (`index.mjs`) with TypeScript declarations (`index.d.mts`) for the Cloud Agent `/v1` HTTP contract.

## Run locally

The [offline example](../examples/recover.mjs) uses an injected transport and a scripted model. Run `make -C cloud-agent demo` from the repository root with the [local prerequisites](../README.md).

## Example for a compatible HTTP service

This example assumes a compatible server on port 8787. The example spec below is illustrative. The development listener accepts only operator-registered specs.

```js
import { createClient, isCloudAgentError } from "./index.mjs";

const client = createClient({
  baseUrl: "http://127.0.0.1:8787/v1", // must include /v1
  token: process.env.CLOUD_AGENT_TOKEN, // optional Bearer token
});

const spec = {
  harness: { id: "blood" },
  sandbox: { id: "e2b", template: "node-offline-v1" },
  model: { id: "catalog-m1", maxOutputTokens: 4096 },
  provider: { id: "openai-direct", credential: "ref:team-inference" },
  source: { repository: "repo_1", commit: "abc123" },
  task: { text: "Fix the failing parser test. Leave public exports unchanged." },
  policy: { profile: "patch-only", allowedPaths: ["src/**", "test/**"] },
  verification: { suite: "parser-v1", required: true },
  limits: { wallSeconds: 900, modelCalls: 24, inferenceMicrosUSD: 1500000 },
  labels: { issue: "ISS-418" },
};

const plan = await client.plans.resolve(spec);
if (!plan.ready) {
  console.error("Plan rejected:", plan.issues);
  process.exit(2);
}

const run = await client.runs.start(
  { planId: plan.id, digest: plan.digest },
  { idempotencyKey: "issue-418-attempt-1" }
);

let cursor = 0;
for await (const event of run.events({ after: cursor })) {
  console.log(event.sequence, event.kind, event.data);
  cursor = event.sequence;
}

const result = await run.result();
if (result.pending) {
  console.log("Still running; retry after ms:", result.retryAfterMs);
} else {
  console.log("Finished:", result.outcome, result.verification);
}
```

## API summary

Use an opaque launch key such as a UUID. Keep it free of private data because lookup embeds it in a URL. Launch keys must be printable ASCII without outer whitespace and cannot equal `.` or `..`. The offline host accepts up to 200 characters. Save the key before launch. Recover a lost response with `getByKey` or retry `runs.start` with the same plan, digest and key.

- `createClient({ baseUrl, token?, fetch?, headers?, timeoutMs? })`
  - `baseUrl` must be an `http:` or `https:` URL including `/v1` (trailing slashes are normalized).
  - `token` sends `Authorization: Bearer <token>` when provided.
  - `fetch` defaults to `globalThis.fetch` and can be replaced for custom transports or tests.
- `client.plans.resolve(spec, { signal? }?)` — `POST /plans`. Returns a discriminated union (`ReadyPlan | RejectedPlan`). Validation rejections (`ready: false`) are returned normally rather than thrown.
- `client.plans.get(id, { signal? }?)` — `GET /plans/{id}`.
- `client.runs.list({ phase?, limit?, signal? }?)` — `GET /runs`. Lists frozen run summaries with optional filtering.
- `client.runs.start({ planId, digest }, { idempotencyKey, signal? })` — `POST /runs` with `Idempotency-Key` header. Returns an immutable `RunHandle` with `{ id, sessionId, phase, snapshot }`.
- `client.runs.get(id, { signal? }?)` — `GET /runs/{id}`. Returns the same `RunHandle`.
- `client.runs.getByKey(idempotencyKey, { signal? }?)` — `GET /runs/by-key/{key}`. Recovers a lost launch response.
- `client.run(spec, { idempotencyKey, signal? })` — Convenience combining `plans.resolve` + `runs.start`; throws `CloudAgentError` (`PLAN_REJECTED` or `CONSENT_REQUIRED`) without launching if the plan cannot proceed.
- `run.events({ after?, signal?, limit?, maxPages? }?)` — Async generator over `GET /runs/{id}/events?after=<cursor>`.
  - Enforces strict cursor ordering, gap detection (`EVENT_GAP`), out-of-order / conflicting duplicate detection (`EVENT_ORDER_ERROR`), stalled pagination detection (`CURSOR_STALLED`), and deduplication across overlapping pages.
  - Stops immediately after the last page (`hasMore: false`).
- `run.stream({ after?, signal? }?)` — Async generator over SSE `GET /runs/{id}/stream?after=<cursor>` (with `Accept: text/event-stream` and `Last-Event-ID`). Yields durable `RunEvent` records and provisional `text.delta` events; ignores `: keepalive` comments and stops on EOF or `run.finished`.
- `run.result({ signal? }?)` — Single bounded `GET /runs/{id}/result` request (no unbounded auto-wait):
  - HTTP `202` -> `{ status: "pending", pending: true, runId, retryAfterMs?, ... }`
  - HTTP `200` -> `{ status: "finished", pending: false, runId, outcome, verification, patch, ... }`
- `run.pollResult({ maxAttempts?, maxWaitMs?, pollIntervalMs?, signal?, sleep? }?)` — Explicitly bounded polling convenience over `run.result()`.
- `run.wait({ maxWaitMs?, pollIntervalMs?, useStream?, signal?, sleep? }?)` — Waits for completion via `run.stream()`, automatically falling back to bounded `run.pollResult()` on HTTP 404/405/501.
- `run.handoff(spec, { idempotencyKey, signal? })` — `POST /runs/{id}/handoff`. Continues the run with a follow-up spec and returns a new `RunHandle`.
- `run.interrupt(operationId, { signal? }?)` — `POST /runs/{id}/interrupt`. Interrupts an in-flight operation.
- `run.cancel({ reason?, idempotencyKey?, signal? }?)` — `POST /runs/{id}/cancel`.
- `run.refresh({ signal? }?)` — Re-fetches `GET /runs/{id}` and returns a fresh `RunHandle`.
- `CloudAgentError` & `isCloudAgentError(err)` — Maps `{ error: { code, message, path?, retry? } }` responses and client-side protocol/cursor errors into typed errors with `code`, `status`, `path`, `retry`, `retryAfterMs`, `requestId`, and `details`.

## Running tests

```bash
node --test cloud-agent/client/*.test.mjs
```

## `oneg` in the terminal

The package installs an `oneg` command that runs an agent directly, without a server.

```sh
oneg "Fix the failing parser test" --dir . --sandbox boat:small --test "node --test" --apply
oneg "List the public functions without tests" --read-only --schema functions.schema.json --json
oneg "Fix the flaky date test" --repo my-org/my-repo --test "node --test" --pr
oneg "Keep the public API unchanged" --database runs.sqlite --fork run_123 --at-step 3
```

- The task is one quoted argument. A single word is refused, because it is more likely a mistyped command. `oneg run <word>` accepts one.
- It works on the current folder unless you pass `--dir` or `--repo`. Without `--apply`, nothing is written.
- Keys come from the environment, as for `oneg()`. `ONEG_MODEL` and `ONEG_SANDBOX` set defaults.
- The outcome goes to stdout and progress to stderr. `--json` prints the whole result, `--diff` only the patch, and `--quiet` hides progress.
- Ctrl-C cancels the run and closes its sandbox. A second Ctrl-C quits at once.
- Exit codes: 0 for success, 2 for bad arguments, 4 when the run failed or the pull request was not opened, 5 when it could not run, and 6 when it was cancelled or interrupted.

When `CLOUD_AGENT_URL` is set, use `oneg run "<task>"` for a local run.

## Development service and CLI

The [cloud worker guide](../CLOUD.md) describes the optional authenticated loopback listener. Run `node client/cli.mjs --help` from the SDK directory to see the CLI commands. The [simulated cloud demo](../examples/cloud-demo.mjs) uses a real loopback transport with no vendor calls.
