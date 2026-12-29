import path from "node:path";
import {
  SandboxDriverError,
  assertBoundedInteger,
  assertHttpBaseUrl,
  assertNoInsecureOverrides,
  assertNonEmptySecretString,
  assertOptionalSignal,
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
      ? assertHttpBaseUrl(credentials.baseUrl, "credentials.baseUrl", PROVIDER_ID).replace(/\/+$/, "")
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
 * - `networkPolicy: { mode: 'deny', inbound: 'boat-only' }` (unless `allowEnvironmentNetworkPolicy: true` for keys without `network.write`)
 * - finite `ttlSeconds` + per-run `labels: { runId }`
 * - irreversible immediate delete on `close()` via `DELETE /sandboxes/{id}` with `X-Ascii-Confirm-Delete: <id>`
 *
 * @param {{
 *   credentials: { apiKey: string, baseUrl?: string },
 *   size?: 'small' | 'default' | 'large' | 'xlarge',
 *   ci?: boolean,
 *   environment?: string,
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
  const defaultTtlSeconds =
    options.ttlSeconds !== undefined
      ? assertBoundedInteger(options.ttlSeconds, "ttlSeconds", 60, 86_400, PROVIDER_ID)
      : undefined;
  const workspaceBaseDir =
    options.workspaceBaseDir !== undefined
      ? validateWorkspaceBaseDir(options.workspaceBaseDir, PROVIDER_ID)
      : DEFAULT_WORKSPACE_BASE_DIR;
  if (!workspaceBaseDir.startsWith("/tmp") && !workspaceBaseDir.startsWith("/home/user")) {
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

  async function apiRequest(method, relPath, { body, headers = {}, signal, timeoutMs = 30_000 } = {}) {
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
        redirect: "error",
        signal: controller.signal,
      });
      const raw = await response.text();
      let json = null;
      if (raw.trim().length > 0) {
        try { json = JSON.parse(raw); } catch {}
      }
      if (!response.ok) {
        const apiCode = typeof json?.error === "string" ? json.error : typeof json?.code === "string" ? json.code : undefined;
        const err = new Error(
          `Boat API ${method} ${relPath} returned HTTP ${response.status}${apiCode ? ` (${apiCode})` : ""}`
        );
        err.status = response.status;
        err.apiCode = apiCode;
        err.retryable = json?.retryable === true;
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

      const ttlSeconds = defaultTtlSeconds ?? Math.max(60, Math.min(21_600, Math.ceil(timeoutMs / 1000) + 60));
      const createBody = {
        size,
        ttlSeconds,
        snapshots: false,
        noEnv: true,
        labels: { runId },
        ...(ci ? { ci: true } : {}),
        ...(environment ? { environment } : {}),
        ...(enforceNetworkPolicy && !ci ? { networkPolicy: { mode: "deny", inbound: "boat-only" } } : {}),
      };

      let created;
      try {
        created = await apiRequest("POST", "/sandboxes", { body: createBody, signal, timeoutMs: 30_000 });
      } catch (err) {
        // If the API key lacks `network.write` and caller didn't strictly require
        // setting networkPolicy explicitly, surface a clear policy error.
        if (err?.status === 403 && err?.apiCode === "api_key_action_forbidden") {
          throw new SandboxDriverError(
            "Boat API key lacks 'network.write' permission to enforce 'deny'/'boat-only' networkPolicy. Grant 'network.write' or configure a locked Boat environment with enforceNetworkPolicy: false.",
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

      const sandboxId = created?.sandbox?.id ?? created?.id;
      if (typeof sandboxId !== "string" || sandboxId.length === 0) {
        throw new SandboxDriverError("Boat create response missing sandbox.id", {
          code: "PROTOCOL_ERROR",
          provider: PROVIDER_ID,
        });
      }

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

        // Create isolated per-run workspace directory and verify it is not a symlink.
        const prep = await apiRequest("POST", `/sandboxes/${encodeURIComponent(sandboxId)}/commands`, {
          body: {
            command: `mkdir -p ${shellQuote(workspaceRoot)} && test -d ${shellQuote(workspaceRoot)} && test ! -L ${shellQuote(workspaceRoot)}`,
            timeoutSeconds: 15,
          },
          signal,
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
          details: { cleanupFailed },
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
                if (err?.retryable && attempt < 2) {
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
      try {
        const qs = filter?.runId ? `?label=${encodeURIComponent("runId=" + filter.runId)}` : "";
        const res = await apiRequest("GET", `/sandboxes${qs}`);
        const rows = Array.isArray(res?.sandboxes) ? res.sandboxes : [];
        return rows
          .filter((s) => !TERMINAL_STATES.has(s?.state))
          .map((s) => ({
            id: s.id,
            runId: s.labels?.runId,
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
      const active = await this.listActive(runId ? { runId } : {});
      const cutoff = Date.now() - maxAgeMs;
      const deleted = [];
      const failed = [];
      for (const item of active) {
        if (!item.runId) continue;
        if (runId && item.runId !== runId) continue;
        const createdMs = item.createdAt ? Date.parse(item.createdAt) : 0;
        if (maxAgeMs > 0 && createdMs > cutoff) continue;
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
