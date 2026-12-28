import {
  SandboxDriverError,
  assertBoundedInteger,
  assertNoInsecureOverrides,
  assertNonEmptySecretString,
  isPlainObject,
  resolveLimits,
  validateWorkspaceBaseDir,
} from "./common.mjs";
import {
  assertImage,
  assertProviderId,
  assertSecureBaseUrl,
  configError,
  createHttpClient,
  createRemoteDriver,
  defaultSleep,
  maxResponseBytes,
  policyError,
  pollUntil,
  protocolError,
  resolveFunction,
  shellQuote,
} from "./remote.mjs";

const PROVIDER_ID = "daytona";
const DEFAULT_BASE_URL = "https://app.daytona.io/api";
const DEFAULT_IMAGE = "node:22-bookworm";
const READY_STATE = "started";
const PENDING_STATES = new Set([
  "creating",
  "pending_build",
  "building_snapshot",
  "pulling_snapshot",
  "restoring",
  "resuming",
  "starting",
  "unknown",
]);
const GONE_STATES = new Set(["destroyed", "destroying"]);
const MAX_LIST_PAGES = 100;
/** Linux refuses a single argument over 128 KiB, and Daytona takes the command as one string. */
const MAX_COMMAND_BYTES = 120 * 1024;

function validateCredentials(credentials) {
  if (!isPlainObject(credentials)) {
    throw new SandboxDriverError("Daytona driver requires a credentials object with { apiKey }", {
      code: "INVALID_CREDENTIALS",
      provider: PROVIDER_ID,
    });
  }
  return {
    apiKey: assertNonEmptySecretString(credentials.apiKey, "credentials.apiKey", PROVIDER_ID),
    baseUrl: assertSecureBaseUrl(credentials.baseUrl ?? DEFAULT_BASE_URL, "credentials.baseUrl", PROVIDER_ID),
  };
}

function optionalToken(value, name) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/.test(value)) {
    throw configError(`${name} must be a non-empty identifier`, PROVIDER_ID);
  }
  return value;
}

/**
 * Creates a zero-dependency Daytona sandbox driver (REST control plane + toolbox API).
 *
 * Isolation defaults: `networkBlockAll: true`, `public: false`, empty guest env,
 * a wall-clock TTL, and delete-on-stop. Daytona fixes CPU/RAM/disk in a snapshot,
 * so `snapshot` cannot be combined with `image` or a resource option.
 *
 * @param {{
 *   credentials: { apiKey: string, baseUrl?: string },
 *   image?: string,
 *   snapshot?: string,
 *   cpu?: number,
 *   memoryGB?: number,
 *   diskGB?: number,
 *   target?: string,
 *   workspaceBaseDir?: string,
 *   readyTimeoutMs?: number,
 *   readyPollMs?: number,
 *   fetch?: typeof globalThis.fetch,
 *   limits?: Record<string, number>,
 *   sleep?: (ms: number) => Promise<void>
 * }} options
 */
export function createDaytonaSandboxDriver(options) {
  if (!isPlainObject(options)) {
    throw configError("createDaytonaSandboxDriver requires an options object", PROVIDER_ID);
  }
  assertNoInsecureOverrides(options, PROVIDER_ID);
  const { apiKey, baseUrl } = validateCredentials(options.credentials);
  const limits = resolveLimits(options.limits, PROVIDER_ID);
  const fetchImpl = resolveFunction(options.fetch, globalThis.fetch, "fetch", PROVIDER_ID);
  const sleep = resolveFunction(options.sleep, defaultSleep, "sleep", PROVIDER_ID);
  const workspaceBaseDir = validateWorkspaceBaseDir(options.workspaceBaseDir ?? "/tmp/cloud-agent-runs", PROVIDER_ID);
  const target = optionalToken(options.target, "target");
  const snapshot = optionalToken(options.snapshot, "snapshot");
  const resourceKeys = ["image", "cpu", "memoryGB", "diskGB"].filter((key) => options[key] !== undefined);
  if (snapshot !== undefined && resourceKeys.length > 0) {
    throw configError(`snapshot fixes the sandbox resources; remove ${resourceKeys.join(", ")}`, PROVIDER_ID);
  }
  const source =
    snapshot !== undefined
      ? { snapshot }
      : {
          buildInfo: { dockerfileContent: `FROM ${assertImage(options.image ?? DEFAULT_IMAGE, PROVIDER_ID)}\n` },
          cpu: assertBoundedInteger(options.cpu ?? 1, "cpu", 1, 128, PROVIDER_ID),
          memory: assertBoundedInteger(options.memoryGB ?? 2, "memoryGB", 1, 1024, PROVIDER_ID),
          ...(options.diskGB !== undefined
            ? { disk: assertBoundedInteger(options.diskGB, "diskGB", 1, 4096, PROVIDER_ID) }
            : {}),
        };
  // The first use of an image builds it, which takes much longer than a warm start.
  const readyTimeoutMs = assertBoundedInteger(options.readyTimeoutMs ?? 300_000, "readyTimeoutMs", 1_000, 1_800_000, PROVIDER_ID);
  const readyPollMs = assertBoundedInteger(options.readyPollMs ?? 500, "readyPollMs", 50, 10_000, PROVIDER_ID);

  const secrets = new Set([apiKey]);
  const request = createHttpClient({
    provider: PROVIDER_ID,
    fetch: fetchImpl,
    headers: { Authorization: `Bearer ${apiKey}` },
    secrets,
    maxResponseBytes: maxResponseBytes(limits),
  });
  const sandboxUrl = (id) => `${baseUrl}/sandbox/${encodeURIComponent(id)}`;

  function toolboxUrl(sandbox, endpoint) {
    // The API key is sent to this host too, so it gets the same scheme check as baseUrl.
    sandbox.toolbox ??= assertSecureBaseUrl(sandbox.toolboxProxyUrl, "toolboxProxyUrl", PROVIDER_ID);
    return `${sandbox.toolbox}/${encodeURIComponent(sandbox.id)}${endpoint}`;
  }

  return createRemoteDriver({
    provider: PROVIDER_ID,
    limits,
    secrets,
    sleep,
    workspaceBaseDir,

    async allocate({ runId, timeoutMs, signal }) {
      const ttlMinutes = Math.ceil(timeoutMs / 60_000) + 1;
      const created = await request("POST", `${baseUrl}/sandbox`, {
        signal,
        timeoutMs: 120_000,
        body: {
          ...source,
          ...(target !== undefined ? { target } : {}),
          labels: { runId },
          env: {},
          public: false,
          networkBlockAll: true,
          ttlMinutes,
          autoStopInterval: ttlMinutes,
          autoDeleteInterval: 0,
        },
      });
      return {
        id: assertProviderId(created?.id, PROVIDER_ID),
        state: created.state,
        toolboxProxyUrl: created.toolboxProxyUrl,
        verify() {
          if (created.networkBlockAll !== true || created.public !== false) {
            throw policyError("Daytona did not confirm networkBlockAll and a private sandbox", PROVIDER_ID);
          }
        },
      };
    },

    async waitUntilReady(sandbox, signal) {
      let first = true;
      await pollUntil(
        async () => {
          if (!first || !sandbox.state) {
            const info = await request("GET", sandboxUrl(sandbox.id), { signal });
            sandbox.state = info?.state;
            sandbox.toolboxProxyUrl = info?.toolboxProxyUrl ?? sandbox.toolboxProxyUrl;
          }
          first = false;
          if (sandbox.state === READY_STATE) return true;
          if (PENDING_STATES.has(sandbox.state)) return false;
          throw new SandboxDriverError(`Daytona sandbox entered state '${String(sandbox.state)}' during startup`, {
            code: "CREATE_FAILED",
            provider: PROVIDER_ID,
          });
        },
        { provider: PROVIDER_ID, signal, sleep, timeoutMs: readyTimeoutMs, intervalMs: readyPollMs }
      );
    },

    async exec(sandbox, argv, { timeoutMs, clientTimeoutMs, signal }) {
      const command = argv.map(shellQuote).join(" ");
      if (Buffer.byteLength(command) > MAX_COMMAND_BYTES) {
        throw new SandboxDriverError(`Quoted command exceeds ${MAX_COMMAND_BYTES} bytes`, {
          code: "LIMIT_EXCEEDED",
          provider: PROVIDER_ID,
        });
      }
      const res = await request("POST", toolboxUrl(sandbox, "/process/execute"), {
        body: { command, timeout: Math.ceil(timeoutMs / 1000) },
        timeoutMs: clientTimeoutMs,
        signal,
      });
      return { exitCode: res?.exitCode, stdout: res?.result };
    },

    async upload(sandbox, absPath, content) {
      await request("POST", toolboxUrl(sandbox, `/files/upload-v2?path=${encodeURIComponent(absPath)}`), {
        rawBody: content,
        timeoutMs: 60_000,
      });
    },

    download(sandbox, absPath, maxBytes) {
      return request("GET", toolboxUrl(sandbox, `/files/download?path=${encodeURIComponent(absPath)}`), {
        as: "buffer",
        maxBytes,
        timeoutMs: 60_000,
      });
    },

    async destroy(id) {
      await request("DELETE", sandboxUrl(id));
    },

    async list({ runId }) {
      const rows = [];
      let cursor;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const query = new URLSearchParams({ limit: "200" });
        if (runId !== undefined) query.set("labels", JSON.stringify({ runId }));
        if (cursor) query.set("cursor", cursor);
        const res = await request("GET", `${baseUrl}/sandbox?${query}`, { maxBytes: 16 * 1024 * 1024 });
        if (!Array.isArray(res?.items)) throw protocolError("Daytona list response is missing items", PROVIDER_ID);
        rows.push(...res.items);
        cursor = res.nextCursor;
        if (!cursor) break;
      }
      return rows
        .filter((row) => !GONE_STATES.has(row.state))
        .map((row) => ({ id: row.id, runId: row.labels?.runId, state: row.state, createdAt: row.createdAt }));
    },
  });
}
