/**
 * TypeScript declarations for the zero-dependency Cloud Agent SDK v1 HTTP client.
 */

export type FetchLike = (
  input: string | URL,
  init?: RequestInit
) => Promise<Response>;

export interface ClientOptions {
  /** Base API URL including the `/v1` prefix (e.g. `http://127.0.0.1:8787/v1`). */
  baseUrl: string;
  /** Optional Bearer token sent in the `Authorization` header. */
  token?: string;
  /** Allow sending `token` over plain `http:` to non-loopback hosts (default `false`). */
  allowInsecureHttp?: boolean;
  /** Optional custom `fetch` implementation (defaults to `globalThis.fetch`). */
  fetch?: FetchLike;
  /** Optional static headers included on every request. */
  headers?: Record<string, string>;
  /** Optional per-request timeout in milliseconds (positive integer). */
  timeoutMs?: number;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface RunSpecHarness {
  readonly id: string;
  readonly [key: string]: unknown;
}

export interface RunSpecSandbox {
  readonly id: string;
  readonly template?: string;
  readonly [key: string]: unknown;
}

export interface RunSpecModel {
  readonly id: string;
  readonly maxOutputTokens?: number;
  readonly [key: string]: unknown;
}

export interface RunSpecProvider {
  readonly id: string;
  readonly credential?: string;
  readonly [key: string]: unknown;
}

export interface RunSpecSource {
  readonly repository: string;
  readonly commit: string;
  readonly [key: string]: unknown;
}

export interface RunSpecTask {
  readonly text?: string;
  readonly ref?: string;
  readonly [key: string]: unknown;
}

export interface RunSpecPolicy {
  readonly profile: string;
  readonly allowedPaths?: readonly string[];
  readonly [key: string]: unknown;
}

export interface RunSpecVerification {
  readonly suite: string;
  readonly required?: boolean;
  readonly [key: string]: unknown;
}

export interface RunSpecLimits {
  readonly wallSeconds?: number;
  readonly modelCalls?: number;
  readonly inferenceMicrosUSD?: number;
  readonly [key: string]: unknown;
}

export interface RunSpec {
  readonly preset?: string;
  readonly harness?: RunSpecHarness;
  readonly sandbox?: RunSpecSandbox;
  readonly model?: RunSpecModel;
  readonly provider?: RunSpecProvider;
  readonly source: RunSpecSource;
  readonly task: RunSpecTask;
  readonly policy?: RunSpecPolicy;
  readonly verification?: RunSpecVerification;
  readonly limits?: RunSpecLimits;
  readonly labels?: Readonly<Record<string, string>>;
  readonly [key: string]: unknown;
}

export interface PlanIssueAlternative {
  changes: Record<string, unknown>;
  requiresNewPlan?: boolean;
  [key: string]: unknown;
}

export interface PlanIssue {
  code: string;
  message?: string;
  path?: string;
  requires?: string;
  observed?: string;
  retry?: string;
  alternatives?: readonly PlanIssueAlternative[];
  [key: string]: unknown;
}

export interface ReadyPlan {
  ready: true;
  id: string;
  digest: string;
  expiresAt?: string;
  requested?: Record<string, unknown>;
  resolved?: Record<string, unknown>;
  evidence?: unknown;
  dataFlows?: unknown;
  costRange?: unknown;
  upperBounds?: unknown;
  limits?: Record<string, unknown>;
  warnings?: readonly unknown[];
  requiredConsents?: readonly unknown[];
  [key: string]: unknown;
}

export interface RejectedPlan {
  ready: false;
  issues: readonly PlanIssue[];
  resourcesAllocated?: boolean;
  [key: string]: unknown;
}

export type ResolvedPlan = ReadyPlan | RejectedPlan;

export type RunPhase =
  | "accepted"
  | "queued"
  | "provisioning"
  | "running"
  | "waiting"
  | "recovering"
  | "verifying"
  | "cancelling"
  | "finalizing"
  | "finished"
  | (string & {});

export type RunOutcome =
  | "succeeded"
  | "verification_failed"
  | "failed"
  | "cancelled"
  | "expired"
  | "budget_exhausted"
  | "interrupted"
  | (string & {});

export interface RunRecord {
  id: string;
  sessionId: string;
  phase: RunPhase;
  [key: string]: unknown;
}

export interface StartRunInput {
  planId: string;
  digest: string;
}

export interface StartRunOptions extends RequestOptions {
  /** Opaque idempotency key sent via the `Idempotency-Key` header. */
  idempotencyKey: string;
}

export interface RunEvent<TData = unknown> {
  version: number;
  id: string;
  runId: string;
  attemptId?: string | null;
  sequence: number;
  kind: string;
  recordedAt: string;
  source?: string;
  data: TData;
  [key: string]: unknown;
}

export interface RunEventsPage<TData = unknown> {
  events: readonly RunEvent<TData>[];
  hasMore: boolean;
}

export interface RunEventsOptions extends RequestOptions {
  /** Exclusive sequence cursor (`?after=<number>`). Defaults to `0`. */
  after?: number;
  /** Optional page size hint (`&limit=<number>`). */
  limit?: number;
  /** Optional upper bound on pages fetched before throwing `MAX_PAGES_EXCEEDED`. */
  maxPages?: number;
}

export interface PendingRunResult {
  status: "pending";
  pending: true;
  runId: string;
  phase?: RunPhase;
  retryAfterMs?: number;
  [key: string]: unknown;
}

export type VerificationStatus =
  | "passed"
  | "failed"
  | "skipped"
  | "unavailable"
  | (string & {});

export interface VerificationResult {
  status?: VerificationStatus;
  suite?: string;
  required?: boolean;
  /** 'fresh': in a second sandbox the agent never touched. 'reuse': in the agent's own sandbox, which is weaker. */
  mode?: "fresh" | "reuse";
  [key: string]: unknown;
}

export interface FinishedRunResult {
  status: "finished";
  pending: false;
  runId: string;
  outcome: RunOutcome;
  reason?: string;
  generation?: number;
  route?: string;
  cleanup?: "not_started" | "pending" | "confirmed" | "unconfirmed" | "unknown";
  unresolved?: { id: string, kind: string, sandboxId?: string } | null;
  usage?: {
    modelCalls: number;
    inputTokens?: number;
    outputTokens?: number;
    /** Part of inputTokens. Absent when the provider does not report it. */
    cachedInputTokens?: number;
    cacheCreationInputTokens?: number;
    inferenceMicrosUSD: number | null;
    /** What tools of this run spent on runs of their own. */
    delegatedMicrosUSD?: number;
  };
  /** The model's closing words. */
  summary?: string;
  /** The value that a run with a schema returned. */
  data?: unknown;
  forkedFrom?: { runId: string; facts: number; modelCalls: number };
  /** For a run whose files live in the sandbox. */
  workspace?: {
    changedFiles: string[];
    createdFiles: string[];
    deletedFiles: string[];
    binaryFiles: string[];
    discardedFiles: string[];
  };
  verification?: VerificationResult | VerificationStatus | null;
  patch?: string | Record<string, unknown> | null;
  [key: string]: unknown;
}

export type RunResult = PendingRunResult | FinishedRunResult;

export interface PollResultOptions extends RequestOptions {
  /** Maximum number of `GET /runs/{id}/result` requests (integer >= 1, default 5). */
  maxAttempts?: number;
  /** Maximum total wait budget in milliseconds (integer >= 0, default 5000). */
  maxWaitMs?: number;
  /** Fallback delay between attempts when no retry hint is returned (default 200). */
  pollIntervalMs?: number;
  /** Optional custom sleep function (primarily for deterministic tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface CancelRunOptions extends RequestOptions {
  reason?: string;
  idempotencyKey?: string;
}

export interface CancelRunResponse {
  id?: string;
  runId?: string;
  sessionId?: string;
  phase?: RunPhase;
  [key: string]: unknown;
}

export interface RunStreamOptions extends RequestOptions {
  /** Exclusive sequence cursor (`?after=<number>`). Defaults to `0`. */
  after?: number;
}

export interface RunStreamTextDelta {
  kind: "text.delta";
  data: { text: string };
  [key: string]: unknown;
}

export type RunStreamEvent = RunEvent | RunStreamTextDelta | Record<string, unknown>;

export interface RunWaitOptions extends RequestOptions {
  /** Maximum total wait budget in milliseconds (integer >= 0, default 300_000). */
  maxWaitMs?: number;
  /** Fallback delay between polls when streaming is unavailable (default 500). */
  pollIntervalMs?: number;
  /** Whether to try SSE `stream()` before falling back to `pollResult()` (default true). */
  useStream?: boolean;
  /** Optional custom sleep function (primarily for deterministic tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ListRunsOptions extends RequestOptions {
  /** Optional run phase filter (`?phase=<phase>`). */
  phase?: RunPhase;
  /** Optional upper bound on returned summaries (`?limit=<number>`). */
  limit?: number;
}

export interface InterruptRunResponse {
  id?: string;
  sessionId?: string;
  operationId?: string;
  phase?: RunPhase;
  interrupted?: boolean;
  [key: string]: unknown;
}

export interface RunHandle {
  readonly id: string;
  readonly sessionId: string;
  readonly phase: RunPhase;
  readonly snapshot: Readonly<RunRecord>;
  /**
   * Streams run events starting strictly after `options.after` (default `0`).
   * Enforces monotonic ordering, gap detection, and deduplication, stopping
   * after the last page (`hasMore: false`).
   */
  events(options?: RunEventsOptions): AsyncGenerator<RunEvent, void, void>;
  /**
   * Streams live events over SSE (`GET /runs/{id}/stream?after=<cursor>`).
   * Yields durable `RunEvent` records and provisional `text.delta` events.
   */
  stream(options?: RunStreamOptions): AsyncGenerator<RunStreamEvent, void, void>;
  /**
   * Fetches the run result in one bounded request (`GET /runs/{id}/result`).
   * Returns `PendingRunResult` on HTTP 202 and `FinishedRunResult` on HTTP 200.
   */
  result(options?: RequestOptions): Promise<RunResult>;
  /**
   * Bounded polling helper over `result()`. Stops once finished or when
   * `maxAttempts` / `maxWaitMs` is exhausted.
   */
  pollResult(options?: PollResultOptions): Promise<RunResult>;
  /**
   * Waits for a run to finish using `stream()` when available, falling back
   * automatically to bounded `pollResult()` on HTTP 404/405/501.
   */
  wait(options?: RunWaitOptions): Promise<RunResult>;
  /** Continues this run with a follow-up spec (`POST /runs/{id}/handoff`). */
  handoff(spec: RunSpec, options: StartRunOptions): Promise<RunHandle>;
  /** Interrupts an in-flight operation (`POST /runs/{id}/interrupt`). */
  interrupt(operationId: string, options?: RequestOptions): Promise<InterruptRunResponse>;
  /** Sends a durable cancellation request (`POST /runs/{id}/cancel`). */
  cancel(options?: CancelRunOptions): Promise<CancelRunResponse>;
  /** Re-fetches `GET /runs/{id}` and returns a fresh immutable handle. */
  refresh(options?: RequestOptions): Promise<RunHandle>;
}

export interface PlansClient {
  resolve(spec: RunSpec, options?: RequestOptions): Promise<ResolvedPlan>;
  get(id: string, options?: RequestOptions): Promise<ResolvedPlan>;
}

export interface RunsClient {
  list(options?: ListRunsOptions): Promise<readonly Readonly<RunRecord>[]>;
  start(input: StartRunInput, options: StartRunOptions): Promise<RunHandle>;
  get(id: string, options?: RequestOptions): Promise<RunHandle>;
  getByKey(idempotencyKey: string, options?: RequestOptions): Promise<RunHandle>;
}

export interface CloudAgentClient {
  readonly plans: PlansClient;
  readonly runs: RunsClient;
  /**
   * Resolves `spec` and starts the run if ready with no required consents.
   * Throws `CloudAgentError` (`PLAN_REJECTED` or `CONSENT_REQUIRED`) otherwise.
   */
  run(spec: RunSpec, options: StartRunOptions): Promise<RunHandle>;
}

export interface CloudAgentErrorOptions {
  code?: string;
  status?: number | null;
  path?: string;
  retry?: unknown;
  retryAfterMs?: number;
  requestId?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export declare class CloudAgentError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly path?: string;
  readonly retry?: unknown;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  readonly details?: Record<string, unknown>;

  constructor(message: string, options?: CloudAgentErrorOptions);
}

export declare function isCloudAgentError(value: unknown): value is CloudAgentError;

export declare function createClient(options: ClientOptions): CloudAgentClient;
