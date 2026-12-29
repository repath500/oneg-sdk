import { noRedirect } from "../client/redirect.mjs";
import path from "node:path";
import {
  SandboxDriverError,
  assertBoundedInteger,
  assertNoInsecureOverrides,
  assertNonEmptySecretString,
  assertOptionalSignal,
  assertSecureBaseUrl,
  isNotFoundError,
  isPlainObject,
  resolveLimits,
  resolveWorkspacePath,
  sanitizeError,
  throwIfAborted,
  truncateUtf8,
  validateRunId,
  validateRunInput,
  validateWorkspaceBaseDir,
  validateWriteFiles,
  createCloseController,
} from "./common.mjs";
import { assertProviderId, maxResponseBytes, readBounded } from "./remote.mjs";

const PROVIDER_ID = "boat";
const WRITE_CONCURRENCY = 16;
const DEFAULT_BASE_URL = "https://boat.dev/api/v1";
const DEFAULT_WORKSPACE_BASE_DIR = "/tmp/cloud-agent-runs";
const BOAT_SIZES = Object.freeze(["small", "default", "large", "xlarge"]);
const READY_STATES = new Set(["ready", "idle", "running"]);
const TERMINAL_STATES = new Set(["deleted", "failed", "error", "stopped", "archived"]);

function shellQuote(arg) {
  return "'" + String(arg).replaceAll("'", "'\\''") + "'";
}

function buildSafeCommand(cmd, args) {
  // Always invoke via `exec` with POSIX-single-quoted argv so no shell
  // expansion, pipes, or command substitution can ever occur.
  const parts = [cmd, ...args].map(shellQuote);
  return "exec " + parts.join(" ");
}

function validateBoatCredentials(credentials) {
  if (!isPlainObject(credentials)) {
    throw new SandboxDriverError("Boat driver requires a credentials object with { apiKey }", {
      code: "INVALID_CREDENTIALS",
      provider: PROVIDER_ID,
    });
  }
  const apiKey = assertNonEmptySecretString(credentials.apiKey, "credentials.apiKey", PROVIDER_ID);
  const baseUrl =
    credentials.baseUrl !== undefined
      ? assertSecureBaseUrl(credentials.baseUrl, "credentials.baseUrl", PROVIDER_ID).replace(/\/+$/, "")
      : DEFAULT_BASE_URL;
  return { apiKey, baseUrl };
}

function validateSize(size) {
  if (size === undefined) return "small";
  if (typeof size !== "string" || !BOAT_SIZES.includes(size)) {
    throw new SandboxDriverError(`size must be one of: ${BOAT_SIZES.join(", ")}`, {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  return size;
}

function validateOptionalIdentifier(value, name) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 256 ||
    /[\u0000-\u001f\u007f\s]/.test(value)
  ) {
    throw new SandboxDriverError(`${name} must be a non-empty string without whitespace or control chars`, {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  return value;
}

/**
 * Creates a zero-dependency Boat Sandbox driver backed by the Boat Public REST API v1.
 *
 * Isolation defaults:
 * - `noEnv: true` (no account secrets/credentials injected)
 * - `snapshots: false` (ephemeral, no persistent disk snapshots)
 * - `network: { mode: 'deny', inbound: 'boat-only' }`, and no sandbox is returned until Boat reports it as enforced (unless `enforceNetworkPolicy: false`)
 * - finite `ttlSeconds` + per-run `labels: { runId }`
 * - irreversible immediate delete on `close()` via `DELETE /sandboxes/{id}` with `X-Ascii-Confirm-Delete: <id>`
 *
 * @param {{
 *   credentials: { apiKey: string, baseUrl?: string },
 *   size?: 'small' | 'default' | 'large' | 'xlarge',
 *   ci?: boolean,
 *   environment?: string,
 *   from?: string,
 *   ttlSeconds?: number,
 *   workspaceBaseDir?: string,
 *   readyTimeoutMs?: number,
 *   readyPollMs?: number,
 *   enforceNetworkPolicy?: boolean,
 *   fetch?: typeof globalThis.fetch,
 *   limits?: Record<string, number>,
 *   sleep?: (ms: number) => Promise<void>
 * }} options
 */
export function createBoatSandboxDriver(options) {
  if (!isPlainObject(options)) {
    throw new SandboxDriverError("createBoatSandboxDriver requires an options object", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  assertNoInsecureOverrides(options, PROVIDER_ID);

  const credentials = validateBoatCredentials(options.credentials);
  const size = validateSize(options.size);
  const ci = options.ci === true;
  if (options.ci !== undefined && typeof options.ci !== "boolean") {
    throw new SandboxDriverError("ci must be a boolean", { code: "INVALID_CONFIG", provider: PROVIDER_ID });
  }
  const environment = validateOptionalIdentifier(options.environment, "environment");
  // A saved snapshot to start from, for tools the sandbox cannot install without a network.
  const from = validateOptionalIdentifier(options.from, "from");
  const defaultTtlSeconds =
    options.ttlSeconds !== undefined
      ? assertBoundedInteger(options.ttlSeconds, "ttlSeconds", 60, 86_400, PROVIDER_ID)
      : undefined;
  const workspaceBaseDir =
    options.workspaceBaseDir !== undefined
      ? validateWorkspaceBaseDir(options.workspaceBaseDir, PROVIDER_ID)
      : DEFAULT_WORKSPACE_BASE_DIR;
  if (!["/tmp", "/home/user"].some((base) => workspaceBaseDir === base || workspaceBaseDir.startsWith(base + "/"))) {
    throw new SandboxDriverError("Boat workspaceBaseDir must resolve under /tmp or /home/user", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  const readyTimeoutMs =
    options.readyTimeoutMs !== undefined
      ? assertBoundedInteger(options.readyTimeoutMs, "readyTimeoutMs", 1_000, 300_000, PROVIDER_ID)
      : 90_000;
  const readyPollMs =
    options.readyPollMs !== undefined
      ? assertBoundedInteger(options.readyPollMs, "readyPollMs", 50, 10_000, PROVIDER_ID)
      : 500;
  const enforceNetworkPolicy = options.enforceNetworkPolicy !== false;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new SandboxDriverError("fetch must be a function", { code: "INVALID_CONFIG", provider: PROVIDER_ID });
  }
  const limits = resolveLimits(options.limits, PROVIDER_ID);
  const sleepFn =
    options.sleep ??
    ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  if (typeof sleepFn !== "function") {
    throw new SandboxDriverError("sleep must be a function", { code: "INVALID_CONFIG", provider: PROVIDER_ID });
  }

  const secrets = new Set([credentials.apiKey]);
  const responseByteLimit = maxResponseBytes(limits);

  // Boat sometimes drops one request with 409 sandbox_direct_failed. That does not prove the
  // request never ran, so only requests that are safe to repeat are sent again.
  async function apiRequest(method, relPath, options = {}) {
    const { repeatable = method === "GET" || method === "PUT", signal } = options;
    for (let attempt = 0; ; attempt++) {
      try {
        return await sendRequest(method, relPath, options);
      } catch (err) {
        if (!repeatable || attempt >= 3 || err?.status !== 409 || err.apiCode !== "sandbox_direct_failed") throw err;
        await sleepFn(500 * 2 ** attempt);
        throwIfAborted(signal, PROVIDER_ID, `${method} ${relPath}`);
      }
    }
  }

  async function sendRequest(method, relPath, { body, headers = {}, signal, timeoutMs = 30_000, maxBytes = responseByteLimit } = {}) {
    throwIfAborted(signal, PROVIDER_ID, `${method} ${relPath}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Request timeout")), timeoutMs);
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const reqHeaders = {
        Authorization: `Bearer ${credentials.apiKey}`,
        Accept: "application/json",
        ...headers,
      };
      if (body !== undefined) reqHeaders["Content-Type"] = "application/json";
      const response = await fetchImpl(`${credentials.baseUrl}${relPath}`, {
        method,
        headers: reqHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: noRedirect(),
        signal: controller.signal,
      });
      const raw = (await readBounded(response, maxBytes, PROVIDER_ID)).toString("utf8");
      let json = null;
      if (raw.trim().length > 0) {
        try { json = JSON.parse(raw); } catch {}
      }
      if (!response.ok) {
        const apiCode = [json?.code, json?.error?.code, json?.error].find(
          (value) => typeof value === "string" && /^[a-zA-Z0-9_]{1,80}$/.test(value)
        );
        const err = new Error(
          `Boat API ${method} ${relPath} returned HTTP ${response.status}${apiCode ? ` (${apiCode})` : ""}`
        );
        err.status = response.status;
        err.apiCode = apiCode;
        err.retryable = json?.retryable === true;
        const delay = json?.retryAfterSeconds ?? json?.error?.retryAfterSeconds;
        err.retryAfterMs = Number.isFinite(delay) && delay > 0 ? Math.max(100, delay * 1000) : 5_000;
        throw err;
      }
      return json ?? {};
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function deleteBoatSandbox(sandboxId, signal) {
    try {
      await apiRequest("DELETE", `/sandboxes/${encodeURIComponent(sandboxId)}`, {
        headers: { "X-Ascii-Confirm-Delete": sandboxId },
        signal,
        timeoutMs: 30_000,
      });
    } catch (err) {
      if (err?.status === 404 || isNotFoundError(err)) return;
      throw err;
    }
  }

  return Object.freeze({
    id: PROVIDER_ID,

    async create(params) {
      if (!isPlainObject(params)) {
        throw new SandboxDriverError("create() requires { runId, timeoutMs?, signal? }", {
          code: "INVALID_ARGUMENT",
          provider: PROVIDER_ID,
        });
      }
      const runId = validateRunId(params.runId, PROVIDER_ID);
      const timeoutMs =
        params.timeoutMs !== undefined
          ? assertBoundedInteger(params.timeoutMs, "timeoutMs", 1_000, limits.maxTimeoutMs, PROVIDER_ID)
          : limits.defaultTimeoutMs;
      const signal = assertOptionalSignal(params.signal, PROVIDER_ID);
      throwIfAborted(signal, PROVIDER_ID, "create");

      if (ci && enforceNetworkPolicy) {
        throw new SandboxDriverError(
          "Boat 'ci: true' cannot enforce a deny networkPolicy. Omit 'ci' or pass enforceNetworkPolicy: false to explicitly opt out of network isolation.",
          { code: "POLICY_NOT_ENFORCED", provider: PROVIDER_ID }
        );
      }

      const ttlSeconds = defaultTtlSeconds ?? Math.max(60, Math.min(21_600, Math.ceil(timeoutMs / 1000) + 60));
      const createBody = {
        // Boat ignores a field it does not know, so these names matter.
        type: size,
        ttlSeconds,
        snapshots: false,
        monitoring: false, // Bridge commands may contain workspace text or run credentials.
        noEnv: true,
        labels: { runId, onegManaged: "true" },
        ...(ci ? { ci: true } : {}),
        ...(environment ? { environment } : {}),
        ...(from ? { from } : {}),
        ...(enforceNetworkPolicy ? { network: { mode: "deny", inbound: "boat-only" } } : {}),
      };

      let created;
      try {
        // A start over the limit did not run, and Boat says when the next one can.
        const startBy = Date.now() + readyTimeoutMs;
        for (let attempt = 0; !created; attempt++) {
          try {
            created = await apiRequest("POST", "/sandboxes", { body: createBody, signal, timeoutMs: 30_000 });
          } catch (err) {
            if (attempt >= 10 || err?.status !== 429 || err.apiCode !== "rate_limited" || Date.now() + err.retryAfterMs > startBy) throw err;
            await sleepFn(err.retryAfterMs);
          }
        }
      } catch (err) {
        // If the API key lacks `network.write` and caller didn't strictly require
        // setting networkPolicy explicitly, surface a clear policy error.
        if (err?.status === 403 && err?.apiCode === "api_key_action_forbidden") {
          throw new SandboxDriverError(
            "Boat API key lacks 'network.write' permission to enforce 'deny'/'boat-only' networkPolicy. Grant 'network.write' or configure a locked Boat environment with enforceNetworkPolicy: false.",
            { code: "POLICY_NOT_ENFORCED", provider: PROVIDER_ID }
          );
        }
        if (enforceNetworkPolicy && err?.status === 403 && err?.apiCode === "plan_required") {
          throw new SandboxDriverError(
            "This Boat plan has no network controls, so the sandbox could reach the internet. Change the plan, or pass enforceNetworkPolicy: false to accept that.",
            { code: "POLICY_NOT_ENFORCED", provider: PROVIDER_ID }
          );
        }
        throw sanitizeError(err, {
          provider: PROVIDER_ID,
          operation: "create",
          secrets,
          defaultCode: "CREATE_FAILED",
        });
      }

      const sandboxId = assertProviderId(created?.sandbox?.id ?? created?.id, PROVIDER_ID);

      const closeController = createCloseController({
        provider: PROVIDER_ID,
        secrets,
        retries: limits.closeRetries,
        retryDelayMs: limits.closeRetryDelayMs,
        sleep: sleepFn,
        async destroy() {
          await deleteBoatSandbox(sandboxId);
        },
      });

      const workspaceRoot = path.posix.join(workspaceBaseDir, runId);

      try {
        params.onAllocated?.(sandboxId);

        // Wait until the Boat VM transitions from starting/creating -> ready/idle.
        let state = created?.sandbox?.state;
        const deadline = Date.now() + readyTimeoutMs;
        while (!READY_STATES.has(state)) {
          throwIfAborted(signal, PROVIDER_ID, "create");
          if (TERMINAL_STATES.has(state)) {
            throw new SandboxDriverError(`Boat sandbox entered terminal state '${state}' during startup`, {
              code: "CREATE_FAILED",
              provider: PROVIDER_ID,
            });
          }
          if (Date.now() >= deadline) {
            throw new SandboxDriverError(`Boat sandbox did not become ready within ${readyTimeoutMs}ms`, {
              code: "TIMEOUT",
              provider: PROVIDER_ID,
            });
          }
          await sleepFn(readyPollMs);
          const info = await apiRequest("GET", `/sandboxes/${encodeURIComponent(sandboxId)}`, { signal });
          state = info?.sandbox?.state ?? info?.state;
        }

        // Accepting the policy is not applying it, so ask what is in force.
        while (enforceNetworkPolicy) {
          throwIfAborted(signal, PROVIDER_ID, "create");
          const { network } = await apiRequest("GET", `/sandboxes/${encodeURIComponent(sandboxId)}/network`, { signal });
          const asked = network?.mode === "deny" && network.inbound === "boat-only";
          if (asked && network.status === "enforced") break;
          if (!asked || network.status !== "pending" || Date.now() >= deadline) {
            throw new SandboxDriverError("Boat did not enforce the network policy that denies outbound traffic", {
              code: "POLICY_NOT_ENFORCED",
              provider: PROVIDER_ID,
            });
          }
          await sleepFn(readyPollMs);
        }

        // Create isolated per-run workspace directory and verify it is not a symlink.
        const prep = await apiRequest("POST", `/sandboxes/${encodeURIComponent(sandboxId)}/commands`, {
          body: {
            command: `mkdir -p ${shellQuote(workspaceRoot)} && test -d ${shellQuote(workspaceRoot)} && test ! -L ${shellQuote(workspaceRoot)}`,
            timeoutSeconds: 15,
          },
          signal,
          repeatable: true,
        });
        if (prep?.exitCode !== 0) {
          throw new SandboxDriverError("Failed to prepare isolated Boat workspace directory", {
            code: "INVALID_WORKSPACE",
            provider: PROVIDER_ID,
          });
        }
      } catch (setupErr) {
        let cleanupFailed = false;
        try {
          await closeController.close();
        } catch {
          cleanupFailed = true;
        }
        throw sanitizeError(setupErr, {
          provider: PROVIDER_ID,
          operation: "setup",
          secrets,
          defaultCode: "SETUP_FAILED",
          details: { cleanupFailed, sandboxId },
        });
      }

      return Object.freeze({
        id: sandboxId,

        async writeFiles(files) {
          closeController.assertOpen();
          const entries = validateWriteFiles(files, workspaceRoot, limits, PROVIDER_ID);
          if (entries.length === 0) return;

          try {
            // Ensure parent directories exist in a single fast command if any nested paths exist.
            const parentDirs = [...new Set(entries.map((e) => path.posix.dirname(e.absPath)))];
            if (parentDirs.length > 0) {
              const mk = await apiRequest("POST", `/sandboxes/${encodeURIComponent(sandboxId)}/commands`, {
                body: { command: "mkdir -p " + parentDirs.map(shellQuote).join(" "), timeoutSeconds: 15 },
                repeatable: true,
              });
              if (mk?.exitCode !== 0) {
                throw new SandboxDriverError("Failed to create parent directories in Boat sandbox", {
                  code: "WRITE_FAILED",
                  provider: PROVIDER_ID,
                });
              }
            }

            // Boat takes one file per request. A cap keeps a large upload under its
            // rate limit, and the first failure stops the rest.
            let next = 0;
            const upload = async () => {
              while (next < entries.length) {
                const entry = entries[next++];
                try {
                  await apiRequest("PUT", `/sandboxes/${encodeURIComponent(sandboxId)}/files`, {
                    body: { path: entry.absPath, content: entry.content, encoding: "utf8" },
                  });
                } catch (err) {
                  next = entries.length;
                  throw err;
                }
              }
            };
            await Promise.all(Array.from({ length: Math.min(WRITE_CONCURRENCY, entries.length) }, upload));
          } catch (err) {
            throw sanitizeError(err, {
              provider: PROVIDER_ID,
              operation: "writeFiles",
              secrets,
              defaultCode: "WRITE_FAILED",
            });
          }
        },

        async readFile(relPath) {
          closeController.assertOpen();
          const { absPath } = resolveWorkspacePath(relPath, workspaceRoot, PROVIDER_ID);
          try {
            const query = new URLSearchParams({ path: absPath, encoding: "utf8" }).toString();
            const res = await apiRequest("GET", `/sandboxes/${encodeURIComponent(sandboxId)}/files?${query}`);
            if (typeof res?.content !== "string") {
              throw new SandboxDriverError("Boat readFile did not return UTF-8 content", {
                code: "PROTOCOL_ERROR",
                provider: PROVIDER_ID,
              });
            }
            if (Buffer.byteLength(res.content, "utf8") > limits.maxFileBytes) {
              throw new SandboxDriverError(`File '${relPath}' exceeds maxFileBytes limit (${limits.maxFileBytes})`, {
                code: "FILE_TOO_LARGE",
                provider: PROVIDER_ID,
              });
            }
            return res.content;
          } catch (err) {
            if (err?.status === 404) {
              throw new SandboxDriverError(`File not found: '${relPath}'`, {
                code: "FILE_NOT_FOUND",
                provider: PROVIDER_ID,
              });
            }
            throw sanitizeError(err, {
              provider: PROVIDER_ID,
              operation: "readFile",
              secrets,
              defaultCode: "READ_FAILED",
            });
          }
        },

        async deleteFile(relPath) {
          closeController.assertOpen();
          const { absPath } = resolveWorkspacePath(relPath, workspaceRoot, PROVIDER_ID);
          try {
            const res = await apiRequest("POST", `/sandboxes/${encodeURIComponent(sandboxId)}/commands`, {
              body: { command: `rm -f -- ${shellQuote(absPath)}`, timeoutSeconds: 15 },
              repeatable: true,
            });
            if (res?.exitCode !== 0) {
              throw new SandboxDriverError(`Failed to delete '${relPath}'`, {
                code: "DELETE_FAILED",
                provider: PROVIDER_ID,
              });
            }
          } catch (err) {
            throw sanitizeError(err, {
              provider: PROVIDER_ID,
              operation: "deleteFile",
              secrets,
              defaultCode: "DELETE_FAILED",
            });
          }
        },

        async listFiles() {
          closeController.assertOpen();
          try {
            const res = await apiRequest("POST", `/sandboxes/${encodeURIComponent(sandboxId)}/commands`, {
              body: {
                command: `cd ${shellQuote(workspaceRoot)} && find . -type f | sed 's|^\\./||' | sort`,
                timeoutSeconds: 15,
              },
              repeatable: true,
            });
            if (res?.exitCode !== 0) return [];
            return String(res.stdout ?? "")
              .split("\n")
              .map((s) => s.trim())
              .filter(Boolean);
          } catch (err) {
            throw sanitizeError(err, {
              provider: PROVIDER_ID,
              operation: "listFiles",
              secrets,
              defaultCode: "LIST_FAILED",
            });
          }
        },

        async run(input) {
          closeController.assertOpen();
          const {
            cmd,
            args,
            timeoutMs: cmdTimeoutMs,
            signal: cmdSignal,
            onStdout,
            onStderr,
          } = validateRunInput(input, limits, PROVIDER_ID);
          throwIfAborted(cmdSignal, PROVIDER_ID, "run");

          const timeoutSeconds = Math.max(1, Math.ceil(cmdTimeoutMs / 1000));
          const command = `cd ${shellQuote(workspaceRoot)} && ${buildSafeCommand(cmd, args)}`;

          try {
            let res;
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                res = await apiRequest("POST", `/sandboxes/${encodeURIComponent(sandboxId)}/commands`, {
                  body: { command, timeoutSeconds },
                  signal: cmdSignal,
                  timeoutMs: cmdTimeoutMs + 15_000,
                });
                break;
              } catch (err) {
                // Only HTTP 429 proves the command was rejected before execution.
                if (err?.status === 429 && attempt < 2) {
                  await sleepFn(500 * (attempt + 1));
                  continue;
                }
                throw err;
              }
            }

            if (!res || typeof res.exitCode !== "number") {
              throw new SandboxDriverError("Boat command response missing integer exitCode", {
                code: "PROTOCOL_ERROR",
                provider: PROVIDER_ID,
              });
            }
            const stdout = truncateUtf8(String(res.stdout ?? ""), limits.maxOutputBytes);
            const stderr = truncateUtf8(String(res.stderr ?? ""), limits.maxOutputBytes);
            if (stdout && onStdout) try { onStdout(stdout); } catch {}
            if (stderr && onStderr) try { onStderr(stderr); } catch {}
            return { exitCode: res.exitCode, stdout, stderr };
          } catch (err) {
            throw sanitizeError(err, {
              provider: PROVIDER_ID,
              operation: "run",
              secrets,
              defaultCode: "RUN_FAILED",
            });
          }
        },

        async close() {
          return closeController.close();
        },
      });
    },

    async listActive(filter = {}) {
      const runId = filter?.runId === undefined ? undefined : validateRunId(filter.runId, PROVIDER_ID);
      try {
        const qs = runId ? `?label=${encodeURIComponent("runId=" + runId)}` : "";
        const res = await apiRequest("GET", `/sandboxes${qs}`);
        const rows = Array.isArray(res?.sandboxes) ? res.sandboxes : [];
        return rows
          .filter((s) => !TERMINAL_STATES.has(s?.state) && (!runId || s?.labels?.runId === runId))
          .map((s) => ({
            id: assertProviderId(s.id, PROVIDER_ID),
            runId: s.labels?.runId,
            managed: s.labels?.onegManaged === "true",
            state: s.state,
            createdAt: s.createdAt,
          }));
      } catch (err) {
        throw sanitizeError(err, {
          provider: PROVIDER_ID,
          operation: "listActive",
          secrets,
          defaultCode: "LIST_FAILED",
        });
      }
    },

    async sweepOrphans({ maxAgeMs = 3_600_000, runId } = {}) {
      assertBoundedInteger(maxAgeMs, "maxAgeMs", 0, Number.MAX_SAFE_INTEGER, PROVIDER_ID);
      if (runId !== undefined) validateRunId(runId, PROVIDER_ID);
      const active = await this.listActive(runId ? { runId } : {});
      const cutoff = Date.now() - maxAgeMs;
      const deleted = [];
      const failed = [];
      for (const item of active) {
        if (!item.managed || !item.runId) continue;
        if (runId && item.runId !== runId) continue;
        const createdMs = Date.parse(item.createdAt ?? "");
        if (maxAgeMs > 0 && (!Number.isFinite(createdMs) || createdMs > cutoff)) continue;
        try {
          await deleteBoatSandbox(item.id);
          deleted.push(item.id);
        } catch {
          failed.push(item.id);
        }
      }
      return { deleted, failed };
    },
  });
}
