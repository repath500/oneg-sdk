import {
  SandboxDriverError,
  assertNoInsecureOverrides,
  assertNonEmptySecretString,
  assertBoundedInteger,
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
  protocolError,
  resolveFunction,
} from "./remote.mjs";

const PROVIDER_ID = "modal";
const DEFAULT_IMAGE = "node:22-bookworm";
const RUN_ID_TAG = "oneg_run_id";
const TRANSPORT_BASE_URL = "https://modal-transport.invalid";

function invalidCredentials(message) {
  return new SandboxDriverError(message, { code: "INVALID_CREDENTIALS", provider: PROVIDER_ID });
}

/** Adapts `transport(request) => { status, body }` to the fetch signature the HTTP client uses. */
function transportFetch(transport) {
  return async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const result = await transport({
      method: init.method,
      path: pathname,
      query: Object.fromEntries(searchParams),
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
    });
    if (!Number.isInteger(result?.status) || result.status < 200 || result.status > 599) {
      throw protocolError("transport must resolve to { status, body? }", PROVIDER_ID);
    }
    return new Response(result.body === undefined ? null : JSON.stringify(result.body), { status: result.status });
  };
}

/**
 * Creates a zero-dependency Modal sandbox driver.
 *
 * Modal publishes SDKs but no REST API for sandboxes, so this driver talks to a
 * small gateway you run (`credentials.baseUrl`), or to an injected `transport`.
 * The five endpoints it needs are listed in README.md. Credentials go out as
 * `Modal-Key` / `Modal-Secret`, which is what a Modal web endpoint with proxy
 * auth checks.
 *
 * The gateway must echo `block_network: true`; otherwise the sandbox is destroyed.
 *
 * @param {{
 *   credentials: { tokenId: string, tokenSecret: string, baseUrl?: string },
 *   image?: string,
 *   cpu?: number,
 *   memoryMB?: number,
 *   workspaceBaseDir?: string,
 *   transport?: (request: { method: string, path: string, query: Record<string, string>, body?: any, signal: AbortSignal }) => Promise<{ status: number, body?: unknown }>,
 *   fetch?: typeof globalThis.fetch,
 *   limits?: Record<string, number>,
 *   sleep?: (ms: number) => Promise<void>
 * }} options `credentials.baseUrl` is required unless `transport` is given
 */
export function createModalSandboxDriver(options) {
  if (!isPlainObject(options)) {
    throw configError("createModalSandboxDriver requires an options object", PROVIDER_ID);
  }
  assertNoInsecureOverrides(options, PROVIDER_ID);
  if (options.block_network !== undefined && options.block_network !== true) {
    throw new SandboxDriverError("block_network cannot be disabled", { code: "POLICY_VIOLATION", provider: PROVIDER_ID });
  }
  const { credentials, transport } = options;
  if (!isPlainObject(credentials)) {
    throw invalidCredentials("Modal driver requires a credentials object with { tokenId, tokenSecret, baseUrl }");
  }
  const tokenId = assertNonEmptySecretString(credentials.tokenId, "credentials.tokenId", PROVIDER_ID);
  const tokenSecret = assertNonEmptySecretString(credentials.tokenSecret, "credentials.tokenSecret", PROVIDER_ID);
  if (transport !== undefined && (typeof transport !== "function" || options.fetch !== undefined)) {
    throw configError("transport must be a function and replaces fetch", PROVIDER_ID);
  }
  if (credentials.baseUrl === undefined && !transport) {
    throw invalidCredentials(
      "credentials.baseUrl is required: Modal has no public sandbox REST API, so point it at your gateway"
    );
  }
  const gatewayUrl =
    credentials.baseUrl !== undefined
      ? assertSecureBaseUrl(credentials.baseUrl, "credentials.baseUrl", PROVIDER_ID)
      : undefined;
  const baseUrl = transport ? TRANSPORT_BASE_URL : gatewayUrl;
  const image = assertImage(options.image ?? DEFAULT_IMAGE, PROVIDER_ID);
  const cpu = options.cpu ?? 1;
  if (typeof cpu !== "number" || !(cpu >= 0.125 && cpu <= 64)) {
    throw configError("cpu must be a number between 0.125 and 64", PROVIDER_ID);
  }
  const memory = assertBoundedInteger(options.memoryMB ?? 2048, "memoryMB", 128, 344_064, PROVIDER_ID);
  const limits = resolveLimits(options.limits, PROVIDER_ID);
  const sleep = resolveFunction(options.sleep, defaultSleep, "sleep", PROVIDER_ID);
  const workspaceBaseDir = validateWorkspaceBaseDir(options.workspaceBaseDir ?? "/tmp/cloud-agent-runs", PROVIDER_ID);

  const secrets = new Set([tokenId, tokenSecret]);
  const request = createHttpClient({
    provider: PROVIDER_ID,
    fetch: transport ? transportFetch(transport) : resolveFunction(options.fetch, globalThis.fetch, "fetch", PROVIDER_ID),
    headers: { "Modal-Key": tokenId, "Modal-Secret": tokenSecret },
    secrets,
    maxResponseBytes: maxResponseBytes(limits),
  });
  const root = `${baseUrl}/v1/sandboxes`;

  return createRemoteDriver({
    provider: PROVIDER_ID,
    limits,
    secrets,
    sleep,
    workspaceBaseDir,

    async allocate({ runId, timeoutMs, signal }) {
      const created = await request("POST", root, {
        signal,
        // Modal builds an image the first time it is used.
        timeoutMs: 300_000,
        body: {
          image,
          cpu,
          memory,
          timeout: Math.ceil(timeoutMs / 1000),
          block_network: true,
          tags: { [RUN_ID_TAG]: runId },
        },
      });
      return {
        id: assertProviderId(created?.sandbox_id, PROVIDER_ID),
        verify() {
          if (created.block_network !== true) {
            throw policyError("The Modal gateway did not confirm block_network: true", PROVIDER_ID);
          }
        },
      };
    },

    async exec(sandbox, command, { stdin, timeoutMs, clientTimeoutMs, signal }) {
      const res = await request("POST", `${root}/${sandbox.id}/exec`, {
        body: { command, timeout: Math.ceil(timeoutMs / 1000), ...(stdin !== undefined ? { stdin } : {}) },
        timeoutMs: clientTimeoutMs,
        signal,
      });
      return { exitCode: res?.returncode, stdout: res?.stdout };
    },

    async destroy(id) {
      await request("DELETE", `${root}/${encodeURIComponent(id)}`);
    },

    async list({ runId }) {
      const query = runId !== undefined ? `?${new URLSearchParams({ [RUN_ID_TAG]: runId })}` : "";
      const res = await request("GET", `${root}${query}`, { maxBytes: 16 * 1024 * 1024 });
      if (!Array.isArray(res?.sandboxes)) throw protocolError("Modal gateway list is missing sandboxes", PROVIDER_ID);
      return res.sandboxes
        .filter((row) => row.state !== "terminated")
        .map((row) => ({
          id: row.sandbox_id,
          runId: row.tags?.[RUN_ID_TAG],
          state: row.state,
          createdAt: row.created_at,
        }));
    },
  });
}
