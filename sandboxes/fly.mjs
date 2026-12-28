import {
  SandboxDriverError,
  assertBoundedInteger,
  assertNoInsecureOverrides,
  assertNonEmptySecretString,
  extractStatusCode,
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
} from "./remote.mjs";

const PROVIDER_ID = "fly";
const DEFAULT_BASE_URL = "https://api.machines.dev/v1";
const DEFAULT_IMAGE = "node:22-bookworm";
const RUN_ID_KEY = "oneg_run_id";
const MANAGED_KEY = "oneg_managed";
const POLICY_NAME = "oneg-deny-network";
const MAX_EXEC_TIMEOUT_MS = 600_000;
const FAILED_STATES = new Set(["failed", "destroyed", "destroying", "stopped", "stopping", "suspended"]);
const GONE_STATES = new Set(["destroyed", "destroying"]);

/** Machine shapes the API accepts. Memory bounds are per CPU. */
export const FLY_GUEST = Object.freeze({
  cpus: Object.freeze([1, 2, 4, 6, 8, 10, 12, 14, 16, 32, 64, 128]),
  shared: Object.freeze({ memoryStepMB: 256, minMemoryMB: 256, maxMemoryMB: 2048 }),
  performance: Object.freeze({ memoryStepMB: 1024, minMemoryMB: 2048, maxMemoryMB: 8192 }),
});

/**
 * A Fly policy only holds allow rules, and the first rule for a direction denies
 * everything else in it. Allowing just the discard port is the closest thing to
 * "deny all" the API can express.
 */
const POLICY_RULES = ["egress", "ingress"].map((direction) => ({
  action: "allow",
  direction,
  ports: [{ protocol: "tcp", port: 9 }],
}));

function validateCredentials(credentials) {
  const invalid = (message) =>
    new SandboxDriverError(message, { code: "INVALID_CREDENTIALS", provider: PROVIDER_ID });
  if (!isPlainObject(credentials)) {
    throw invalid("Fly driver requires a credentials object with { apiToken, appName }");
  }
  const { appName } = credentials;
  if (typeof appName !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(appName)) {
    throw invalid("credentials.appName must be a Fly app name (lowercase letters, digits, dashes)");
  }
  return {
    apiToken: assertNonEmptySecretString(credentials.apiToken, "credentials.apiToken", PROVIDER_ID),
    appName,
    baseUrl: assertSecureBaseUrl(credentials.baseUrl ?? DEFAULT_BASE_URL, "credentials.baseUrl", PROVIDER_ID),
  };
}

function validateGuest({ cpuKind = "shared", cpus = 1, memoryMB }) {
  if (cpuKind !== "shared" && cpuKind !== "performance") {
    throw configError("cpuKind must be 'shared' or 'performance'", PROVIDER_ID);
  }
  if (!FLY_GUEST.cpus.includes(cpus)) {
    throw configError(`cpus must be one of: ${FLY_GUEST.cpus.join(", ")}`, PROVIDER_ID);
  }
  const { memoryStepMB, minMemoryMB, maxMemoryMB } = FLY_GUEST[cpuKind];
  const memory = memoryMB ?? 2048 * cpus;
  if (
    !Number.isSafeInteger(memory) ||
    memory % memoryStepMB !== 0 ||
    memory < minMemoryMB * cpus ||
    memory > maxMemoryMB * cpus
  ) {
    throw configError(
      `memoryMB must be a multiple of ${memoryStepMB} between ${minMemoryMB * cpus} and ${maxMemoryMB * cpus} for ${cpus} ${cpuKind} CPU(s)`,
      PROVIDER_ID
    );
  }
  return { cpu_kind: cpuKind, cpus, memory_mb: memory };
}

/**
 * Creates a zero-dependency Fly.io sandbox driver on the Machines REST API.
 *
 * Every run gets its own Firecracker machine with no services, no restarts and
 * `auto_destroy`. Its main process is a bounded `sleep`, so an abandoned machine
 * destroys itself. Before the first create, the driver installs a network policy
 * on the app that covers its own machines; `enforceNetworkPolicy: false` skips
 * that and leaves outbound networking open.
 *
 * App secrets are visible inside every machine of the app: use a dedicated app
 * that has none.
 *
 * @param {{
 *   credentials: { apiToken: string, appName: string, baseUrl?: string },
 *   image?: string,
 *   cpuKind?: 'shared' | 'performance',
 *   cpus?: number,
 *   memoryMB?: number,
 *   region?: string,
 *   enforceNetworkPolicy?: boolean,
 *   workspaceBaseDir?: string,
 *   readyTimeoutMs?: number,
 *   readyPollMs?: number,
 *   fetch?: typeof globalThis.fetch,
 *   limits?: Record<string, number>,
 *   sleep?: (ms: number) => Promise<void>
 * }} options
 */
export function createFlySandboxDriver(options) {
  if (!isPlainObject(options)) {
    throw configError("createFlySandboxDriver requires an options object", PROVIDER_ID);
  }
  assertNoInsecureOverrides(options, PROVIDER_ID);
  if (options.services !== undefined && !(Array.isArray(options.services) && options.services.length === 0)) {
    throw new SandboxDriverError("Exposing public Fly services is not permitted", {
      code: "POLICY_VIOLATION",
      provider: PROVIDER_ID,
    });
  }
  const { apiToken, appName, baseUrl } = validateCredentials(options.credentials);
  const image = assertImage(options.image ?? DEFAULT_IMAGE, PROVIDER_ID);
  const guest = validateGuest(options);
  const { region, enforceNetworkPolicy = true } = options;
  if (region !== undefined && (typeof region !== "string" || !/^[a-z_]{2,32}(,[a-z_]{2,32}){0,15}$/.test(region))) {
    throw configError("region must be a Fly region code such as 'iad'", PROVIDER_ID);
  }
  if (typeof enforceNetworkPolicy !== "boolean") {
    throw configError("enforceNetworkPolicy must be a boolean", PROVIDER_ID);
  }
  const limits = resolveLimits(options.limits, PROVIDER_ID);
  if (limits.maxCommandTimeoutMs > MAX_EXEC_TIMEOUT_MS) {
    throw configError(`Fly commands run for at most ${MAX_EXEC_TIMEOUT_MS}ms; lower limits.maxCommandTimeoutMs`, PROVIDER_ID);
  }
  const fetchImpl = resolveFunction(options.fetch, globalThis.fetch, "fetch", PROVIDER_ID);
  const sleep = resolveFunction(options.sleep, defaultSleep, "sleep", PROVIDER_ID);
  const workspaceBaseDir = validateWorkspaceBaseDir(options.workspaceBaseDir ?? "/tmp/cloud-agent-runs", PROVIDER_ID);
  const readyTimeoutMs = assertBoundedInteger(options.readyTimeoutMs ?? 120_000, "readyTimeoutMs", 1_000, 600_000, PROVIDER_ID);
  const readyPollMs = assertBoundedInteger(options.readyPollMs ?? 500, "readyPollMs", 50, 10_000, PROVIDER_ID);

  // A Fly token may carry a scheme prefix ("FlyV1 fm2_..."); redact the bare part as well.
  const secrets = new Set([apiToken, ...apiToken.split(/[\s,]+/).filter((part) => part.length >= 16)]);
  const request = createHttpClient({
    provider: PROVIDER_ID,
    fetch: fetchImpl,
    headers: { Authorization: `Bearer ${apiToken}` },
    secrets,
    maxResponseBytes: maxResponseBytes(limits),
  });
  const appUrl = `${baseUrl}/apps/${appName}`;
  const machineUrl = (id) => `${appUrl}/machines/${encodeURIComponent(id)}`;

  let policyReady = false;

  /** Upserts the policy, so that a weakened one from elsewhere is reset. */
  async function ensureNetworkPolicy(signal) {
    if (policyReady || !enforceNetworkPolicy) return;
    try {
      const listed = (await request("GET", `${appUrl}/network_policies/`, { signal })) ?? [];
      const policies = Array.isArray(listed) ? listed : listed.network_policies ?? listed.policies;
      if (!Array.isArray(policies)) throw protocolError("Fly network policy list has an unknown shape", PROVIDER_ID);
      const existing = policies.find((policy) => policy?.name === POLICY_NAME);
      await request("POST", `${appUrl}/network_policies`, {
        signal,
        body: {
          ...(existing?.id ? { id: existing.id } : {}),
          name: POLICY_NAME,
          selector: { metadata: { [MANAGED_KEY]: "true" } },
          rules: POLICY_RULES,
        },
      });
      policyReady = true;
    } catch (err) {
      if (err?.code === "ABORTED" || err?.code === "TIMEOUT" || extractStatusCode(err) === 401) throw err;
      throw policyError(
        `Could not install the deny-network policy on the Fly app: ${err.message}. Set enforceNetworkPolicy: false only if open outbound networking is acceptable.`,
        PROVIDER_ID
      );
    }
  }

  return createRemoteDriver({
    provider: PROVIDER_ID,
    limits,
    secrets,
    sleep,
    workspaceBaseDir,

    async allocate({ runId, timeoutMs, signal }) {
      await ensureNetworkPolicy(signal);
      const lifetimeSeconds = Math.ceil((timeoutMs + readyTimeoutMs) / 1000);
      const created = await request("POST", `${appUrl}/machines`, {
        signal,
        timeoutMs: 120_000,
        body: {
          ...(region !== undefined ? { region } : {}),
          config: {
            image,
            guest,
            init: { exec: ["/bin/sleep", String(lifetimeSeconds)] },
            env: {},
            services: [],
            auto_destroy: true,
            restart: { policy: "no" },
            metadata: { [RUN_ID_KEY]: runId, [MANAGED_KEY]: "true" },
          },
        },
      });
      return {
        id: assertProviderId(created?.id, PROVIDER_ID),
        verify() {
          if (created.config?.services?.length > 0) {
            throw policyError("Fly created the machine with public services", PROVIDER_ID);
          }
        },
      };
    },

    async waitUntilReady(sandbox, signal) {
      const waitSeconds = Math.min(60, Math.ceil(readyTimeoutMs / 1000));
      await pollUntil(
        async () => {
          try {
            await request("GET", `${machineUrl(sandbox.id)}/wait?state=started&timeout=${waitSeconds}`, {
              signal,
              timeoutMs: (waitSeconds + 10) * 1000,
            });
            return true;
          } catch (err) {
            // The wait endpoint reports "not yet" as an error, so ask for the state itself.
            const status = extractStatusCode(err);
            if (err?.code !== "TIMEOUT" && status !== 408 && !(status >= 500)) throw err;
          }
          const machine = await request("GET", machineUrl(sandbox.id), { signal });
          if (machine?.state === "started") return true;
          if (FAILED_STATES.has(machine?.state)) {
            throw new SandboxDriverError(`Fly machine entered state '${machine.state}' during startup`, {
              code: "CREATE_FAILED",
              provider: PROVIDER_ID,
            });
          }
          return false;
        },
        { provider: PROVIDER_ID, signal, sleep, timeoutMs: readyTimeoutMs, intervalMs: readyPollMs }
      );
    },

    async exec(sandbox, command, { stdin, timeoutMs, clientTimeoutMs, signal }) {
      try {
        const res = await request("POST", `${machineUrl(sandbox.id)}/exec`, {
          body: { command, timeout: Math.ceil(timeoutMs / 1000), ...(stdin !== undefined ? { stdin } : {}) },
          timeoutMs: clientTimeoutMs,
          signal,
        });
        // Zero-valued fields may be left out, so a success can come without exit_code.
        const exitCode = res?.exit_signal ? 128 + res.exit_signal : res?.exit_code ?? 0;
        return { exitCode: res ? exitCode : undefined, stdout: res?.stdout };
      } catch (err) {
        if (err?.apiStatus === "exec_output_too_large") {
          throw new SandboxDriverError("Output exceeds Fly's exec response limit; lower limits.maxOutputBytes", {
            code: "RESPONSE_TOO_LARGE",
            provider: PROVIDER_ID,
            statusCode: 413,
          });
        }
        throw err;
      }
    },

    async destroy(id) {
      await request("DELETE", `${machineUrl(id)}?force=true`);
    },

    async list({ runId }) {
      const query = runId !== undefined ? `?metadata.${RUN_ID_KEY}=${encodeURIComponent(runId)}` : "";
      const machines = (await request("GET", `${appUrl}/machines${query}`, { maxBytes: 16 * 1024 * 1024 })) ?? [];
      if (!Array.isArray(machines)) throw protocolError("Fly machine list is not an array", PROVIDER_ID);
      return machines
        .filter((machine) => !GONE_STATES.has(machine.state))
        .map((machine) => ({
          id: machine.id,
          runId: machine.config?.metadata?.[RUN_ID_KEY],
          state: machine.state,
          createdAt: machine.created_at,
        }));
    },
  });
}
