import path from "node:path";
import {
  SDK_VERSIONS,
  SandboxDriverError,
  assertBoundedInteger,
  assertHostname,
  assertNoInsecureOverrides,
  assertNonEmptySecretString,
  assertOptionalSignal,
  assertSafeWorkspacePath,
  createBoundedCollector,
  createCloseController,
  isAlreadyClosedError,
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
} from "./common.mjs";

const PROVIDER_ID = "e2b";
const DEFAULT_WORKSPACE_BASE_DIR = "/tmp/cloud-agent-runs";

/**
 * Lazily loads the official `e2b` SDK (`e2b@2.68.0`) only when no mock class is injected.
 *
 * @param {() => Promise<any>} [importer]
 * @returns {Promise<{ create: Function }>}
 */
export async function loadE2BSandboxClass(importer) {
  let mod;
  try {
    mod = importer ? await importer() : await import("e2b");
  } catch (err) {
    throw new SandboxDriverError(
      `Failed to import official '${SDK_VERSIONS.e2b.package}' SDK (verified ${SDK_VERSIONS.e2b.version}). Install '${SDK_VERSIONS.e2b.package}@${SDK_VERSIONS.e2b.version}' or inject a mock Sandbox class.`,
      {
        code: "SDK_UNAVAILABLE",
        provider: PROVIDER_ID,
        details: {
          package: SDK_VERSIONS.e2b.package,
          verifiedVersion: SDK_VERSIONS.e2b.version,
        },
      }
    );
  }
  if (!mod || !mod.Sandbox || typeof mod.Sandbox.create !== "function") {
    throw new SandboxDriverError(
      `Loaded '${SDK_VERSIONS.e2b.package}' module does not export Sandbox.create`,
      { code: "SDK_UNAVAILABLE", provider: PROVIDER_ID }
    );
  }
  return mod.Sandbox;
}

/**
 * Validates E2B provider credentials. Does not fall back to ambient environment variables.
 *
 * @param {unknown} credentials
 * @returns {{ apiKey: string, domain?: string }}
 */
function validateE2BCredentials(credentials) {
  if (!isPlainObject(credentials)) {
    throw new SandboxDriverError("E2B driver requires a credentials object with { apiKey }", {
      code: "INVALID_CREDENTIALS",
      provider: PROVIDER_ID,
    });
  }
  const apiKey = assertNonEmptySecretString(credentials.apiKey, "credentials.apiKey", PROVIDER_ID);
  const domain =
    credentials.domain !== undefined
      ? assertHostname(credentials.domain, "credentials.domain", PROVIDER_ID)
      : undefined;
  return { apiKey, domain };
}

/**
 * Validates an optional E2B template identifier.
 *
 * @param {unknown} template
 * @returns {string | undefined}
 */
function validateTemplate(template) {
  if (template === undefined) return undefined;
  if (
    typeof template !== "string" ||
    template.trim().length === 0 ||
    template.length > 256 ||
    /[\u0000-\u001f\u007f\s]/.test(template)
  ) {
    throw new SandboxDriverError("template must be a non-empty string without whitespace or control chars", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  return template;
}

/**
 * Inspects a single path on E2B via `sandbox.files.getInfo(absPath)`.
 *
 * @param {any} sandbox
 * @param {string} absPath
 * @returns {Promise<{ type: 'file' | 'dir' | 'symlink' | 'other', size?: number } | null>}
 */
async function inspectE2BPath(sandbox, absPath) {
  let info;
  try {
    info = await sandbox.files.getInfo(absPath);
  } catch (err) {
    if (isNotFoundError(err)) return null;
    throw err;
  }
  if (!info || typeof info !== "object") {
    throw new SandboxDriverError("E2B files.getInfo returned an invalid entry", {
      code: "PROTOCOL_ERROR",
      provider: PROVIDER_ID,
    });
  }
  if (info.type === "symlink" || (typeof info.symlinkTarget === "string" && info.symlinkTarget.length > 0)) {
    return { type: "symlink", size: typeof info.size === "number" ? info.size : undefined };
  }
  if (info.type === "dir") {
    return { type: "dir", size: typeof info.size === "number" ? info.size : undefined };
  }
  if (info.type === "file") {
    return { type: "file", size: typeof info.size === "number" ? info.size : undefined };
  }
  return { type: "other", size: typeof info.size === "number" ? info.size : undefined };
}

/**
 * Checks whether an error thrown by E2B `commands.run()` is a non-zero `CommandExitError`.
 *
 * @param {unknown} err
 * @returns {err is { exitCode: number, stdout?: string, stderr?: string }}
 */
function isE2BCommandExitError(err) {
  return (
    err !== null &&
    typeof err === "object" &&
    /** @type {Record<string, unknown>} */ (err).name === "CommandExitError" &&
    typeof /** @type {Record<string, unknown>} */ (err).exitCode === "number"
  );
}

/**
 * Creates an E2B sandbox driver backed by the official `e2b` SDK (`2.68.0`).
 *
 * @param {{
 *   credentials: { apiKey: string, domain?: string },
 *   Sandbox?: { create: Function },
 *   template?: string,
 *   cpuCount?: number,
 *   memoryMB?: number,
 *   workspaceBaseDir?: string,
 *   limits?: Record<string, number>,
 *   sleep?: (ms: number) => Promise<void>
 * }} options
 */
export function createE2BSandboxDriver(options) {
  if (!isPlainObject(options)) {
    throw new SandboxDriverError("createE2BSandboxDriver requires an options object", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  assertNoInsecureOverrides(options, PROVIDER_ID);

  const credentials = validateE2BCredentials(options.credentials);
  const injectedSandbox = options.Sandbox;
  if (
    injectedSandbox !== undefined &&
    (injectedSandbox === null ||
      (typeof injectedSandbox !== "function" && typeof injectedSandbox !== "object") ||
      typeof injectedSandbox.create !== "function")
  ) {
    throw new SandboxDriverError("Injected Sandbox must provide a static create() function", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }

  const template = validateTemplate(options.template);
  const cpuCount =
    options.cpuCount !== undefined
      ? assertBoundedInteger(options.cpuCount, "cpuCount", 1, 64, PROVIDER_ID)
      : undefined;
  const memoryMB =
    options.memoryMB !== undefined
      ? assertBoundedInteger(options.memoryMB, "memoryMB", 128, 131_072, PROVIDER_ID)
      : undefined;
  const workspaceBaseDir =
    options.workspaceBaseDir !== undefined
      ? validateWorkspaceBaseDir(options.workspaceBaseDir, PROVIDER_ID)
      : DEFAULT_WORKSPACE_BASE_DIR;
  const limits = resolveLimits(options.limits, PROVIDER_ID);
  const loadSdk = options.loadSdk;
  if (loadSdk !== undefined && typeof loadSdk !== "function") {
    throw new SandboxDriverError("loadSdk must be a function", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  const sleep = options.sleep;
  if (sleep !== undefined && typeof sleep !== "function") {
    throw new SandboxDriverError("sleep must be a function", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }

  /** @type {Promise<{ create: Function }> | null} */
  let cachedSandboxClassPromise = null;
  async function getSandboxClass() {
    if (injectedSandbox) return injectedSandbox;
    if (!cachedSandboxClassPromise) {
      cachedSandboxClassPromise = loadE2BSandboxClass(loadSdk).catch((err) => {
        cachedSandboxClassPromise = null;
        throw err;
      });
    }
    return cachedSandboxClassPromise;
  }

  return Object.freeze({
    id: PROVIDER_ID,

    /**
     * Allocates a fresh isolated E2B sandbox with private access, denied outbound networking,
     * finite TTL, non-persistent kill-on-timeout lifecycle, and a dedicated per-run workspace root.
     *
     * @param {{ runId: string, timeoutMs?: number, signal?: AbortSignal, onAllocated?: (id: string) => void }} params
     */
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

      const secrets = new Set([credentials.apiKey]);
      const SandboxClass = await getSandboxClass();

      /** @type {Record<string, unknown>} */
      const createOpts = {
        apiKey: credentials.apiKey,
        timeoutMs,
        allowInternetAccess: false,
        network: {
          denyOut: ["0.0.0.0/0"],
          allowPublicTraffic: false,
        },
        lifecycle: {
          onTimeout: "kill",
          autoResume: false,
        },
        envs: {},
        metadata: { runId },
      };
      if (credentials.domain !== undefined) createOpts.domain = credentials.domain;
      if (template !== undefined) createOpts.template = template;
      if (cpuCount !== undefined) createOpts.cpuCount = cpuCount;
      if (memoryMB !== undefined) createOpts.memoryMB = memoryMB;
      if (signal !== undefined) createOpts.signal = signal;

      let sandbox;
      try {
        sandbox = await SandboxClass.create(createOpts);
      } catch (err) {
        throw sanitizeError(err, {
          provider: PROVIDER_ID,
          operation: "create",
          secrets,
          defaultCode: "CREATE_FAILED",
        });
      }

      if (sandbox && typeof sandbox === "object") {
        if (typeof sandbox.envdAccessToken === "string" && sandbox.envdAccessToken.length > 0) {
          secrets.add(sandbox.envdAccessToken);
        }
        if (typeof sandbox.trafficAccessToken === "string" && sandbox.trafficAccessToken.length > 0) {
          secrets.add(sandbox.trafficAccessToken);
        }
      }

      const closeController = createCloseController({
        provider: PROVIDER_ID,
        secrets,
        retries: limits.closeRetries,
        retryDelayMs: limits.closeRetryDelayMs,
        sleep,
        async destroy() {
          if (typeof sandbox?.kill !== "function") throw new Error("Missing kill capability");
          await sandbox.kill();
        },
      });

      const workspaceRoot = path.posix.join(workspaceBaseDir, runId);

      try {
        // Persist the provider ID before any setup RPC, even if setup fails.
        if (typeof sandbox?.sandboxId === "string" && sandbox.sandboxId) params.onAllocated?.(sandbox.sandboxId);
        if (
          !sandbox ||
          typeof sandbox !== "object" ||
          typeof sandbox.sandboxId !== "string" ||
          sandbox.sandboxId.length === 0 ||
          typeof sandbox.kill !== "function" ||
          !sandbox.files ||
          typeof sandbox.files.makeDir !== "function" ||
          typeof sandbox.files.writeFiles !== "function" ||
          typeof sandbox.files.read !== "function" ||
          typeof sandbox.files.getInfo !== "function" ||
          !sandbox.commands ||
          typeof sandbox.commands.run !== "function"
        ) {
          throw new SandboxDriverError(
            "E2B Sandbox instance does not implement required isolation, filesystem, or command APIs",
            { code: "CAPABILITY_UNSUPPORTED", provider: PROVIDER_ID }
          );
        }

        if (sandbox.allowInternetAccess === true || sandbox.network?.allowPublicTraffic === true) {
          throw new SandboxDriverError(
            "E2B Sandbox failed mandatory private/no-egress policy verification",
            { code: "POLICY_NOT_ENFORCED", provider: PROVIDER_ID }
          );
        }

        throwIfAborted(signal, PROVIDER_ID, "create");

        // Ensure workspaceBaseDir (if already present) is not an untrusted symlink.
        const baseEntry = await inspectE2BPath(sandbox, workspaceBaseDir);
        if (baseEntry !== null) {
          if (baseEntry.type === "symlink") {
            throw new SandboxDriverError("Workspace base directory must not be a symlink", {
              code: "SYMLINK_ESCAPE",
              provider: PROVIDER_ID,
            });
          }
          if (baseEntry.type !== "dir") {
            throw new SandboxDriverError("Workspace base path exists and is not a directory", {
              code: "INVALID_WORKSPACE",
              provider: PROVIDER_ID,
            });
          }
        }

        await sandbox.files.makeDir(workspaceRoot, signal ? { signal } : undefined);

        const rootEntry = await inspectE2BPath(sandbox, workspaceRoot);
        if (!rootEntry || rootEntry.type !== "dir") {
          throw new SandboxDriverError(
            rootEntry?.type === "symlink"
              ? "Isolated workspace root resolved to a symlink"
              : "Failed to verify isolated workspace root directory",
            {
              code: rootEntry?.type === "symlink" ? "SYMLINK_ESCAPE" : "INVALID_WORKSPACE",
              provider: PROVIDER_ID,
            }
          );
        }

        throwIfAborted(signal, PROVIDER_ID, "create");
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

      const instanceId = sandbox.sandboxId;
      const inspect = (absPath) => inspectE2BPath(sandbox, absPath);

      return Object.freeze({
        id: instanceId,

        /**
         * Writes text files specified as relative POSIX paths inside the per-run workspace root.
         *
         * @param {Record<string, string>} files
         */
        async writeFiles(files) {
          closeController.assertOpen();
          const entries = validateWriteFiles(files, workspaceRoot, limits, PROVIDER_ID);
          const inflight = new Map();
          const memoInspect = (absPath) => {
            if (!inflight.has(absPath)) inflight.set(absPath, inspect(absPath));
            return inflight.get(absPath);
          };

          try {
            if (entries.length === 0) {
              await assertSafeWorkspacePath({
                workspaceRoot,
                segments: [],
                mode: "write",
                inspect: memoInspect,
                provider: PROVIDER_ID,
              });
              return;
            }

            await Promise.all(
              entries.map((entry) =>
                assertSafeWorkspacePath({
                  workspaceRoot,
                  segments: entry.segments,
                  mode: "write",
                  inspect: memoInspect,
                  provider: PROVIDER_ID,
                })
              )
            );

            await sandbox.files.writeFiles(
              entries.map((entry) => ({ path: entry.absPath, data: entry.content }))
            );
          } catch (err) {
            throw sanitizeError(err, {
              provider: PROVIDER_ID,
              operation: "writeFiles",
              secrets,
              defaultCode: "WRITE_FAILED",
            });
          }
        },

        /**
         * Reads a UTF-8 text file at a relative POSIX path inside the per-run workspace root.
         *
         * @param {string} relPath
         * @returns {Promise<string>}
         */
        async readFile(relPath) {
          closeController.assertOpen();
          const { absPath, segments } = resolveWorkspacePath(relPath, workspaceRoot, PROVIDER_ID);

          try {
            await assertSafeWorkspacePath({
              workspaceRoot,
              segments,
              mode: "read",
              inspect,
              maxFileBytes: limits.maxFileBytes,
              provider: PROVIDER_ID,
            });

            const content = await sandbox.files.read(absPath, { format: "text" });
            if (typeof content !== "string") {
              throw new SandboxDriverError("E2B files.read did not return string text", {
                code: "PROTOCOL_ERROR",
                provider: PROVIDER_ID,
              });
            }
            if (Buffer.byteLength(content, "utf8") > limits.maxFileBytes) {
              throw new SandboxDriverError(
                `File '${relPath}' exceeds maxFileBytes limit (${limits.maxFileBytes})`,
                { code: "FILE_TOO_LARGE", provider: PROVIDER_ID }
              );
            }
            return content;
          } catch (err) {
            throw sanitizeError(err, {
              provider: PROVIDER_ID,
              operation: "readFile",
              secrets,
              defaultCode: "READ_FAILED",
            });
          }
        },

        /**
         * Deletes a regular file at a relative POSIX path inside the per-run workspace root.
         * Idempotent if the file does not exist; refuses symlinks and directories.
         *
         * @param {string} relPath
         * @returns {Promise<void>}
         */
        async deleteFile(relPath) {
          closeController.assertOpen();
          const { absPath, segments } = resolveWorkspacePath(relPath, workspaceRoot, PROVIDER_ID);

          try {
            await assertSafeWorkspacePath({
              workspaceRoot,
              segments,
              mode: "write",
              inspect,
              provider: PROVIDER_ID,
            });
            const existing = await inspect(absPath);
            if (!existing) return;
            if (typeof sandbox.files.remove !== "function") {
              throw new SandboxDriverError("E2B sandbox.files.remove capability is unavailable", {
                code: "CAPABILITY_UNSUPPORTED",
                provider: PROVIDER_ID,
              });
            }
            try {
              await sandbox.files.remove(absPath);
            } catch (err) {
              if (!isNotFoundError(err)) throw err;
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

        /**
         * Lists regular files inside the per-run workspace root as sorted relative POSIX paths.
         * Skips symlinks and never escapes `workspaceRoot`.
         *
         * @returns {Promise<string[]>}
         */
        async listFiles() {
          closeController.assertOpen();
          try {
            await assertSafeWorkspacePath({
              workspaceRoot,
              segments: [],
              mode: "write",
              inspect,
              provider: PROVIDER_ID,
            });
            if (typeof sandbox.files.list !== "function") {
              throw new SandboxDriverError("E2B sandbox.files.list capability is unavailable", {
                code: "CAPABILITY_UNSUPPORTED",
                provider: PROVIDER_ID,
              });
            }
            const prefix = `${workspaceRoot}/`;
            const files = new Set();
            const visitedDirs = new Set([workspaceRoot]);
            const queue = [workspaceRoot];

            while (queue.length > 0) {
              const dir = queue.shift();
              const entries = await sandbox.files.list(dir);
              if (!Array.isArray(entries)) {
                throw new SandboxDriverError("E2B files.list returned a non-array response", {
                  code: "PROTOCOL_ERROR",
                  provider: PROVIDER_ID,
                });
              }
              for (const entry of entries) {
                if (!entry || typeof entry !== "object") continue;
                if (
                  entry.type === "symlink" ||
                  (typeof entry.symlinkTarget === "string" && entry.symlinkTarget.length > 0)
                ) {
                  continue;
                }
                const entryPath =
                  typeof entry.path === "string" && entry.path.startsWith("/")
                    ? entry.path
                    : typeof entry.name === "string" && entry.name.length > 0
                      ? path.posix.join(dir, entry.name)
                      : null;
                if (!entryPath || !entryPath.startsWith(prefix)) continue;
                const rel = entryPath.slice(prefix.length);
                if (!rel || rel.split("/").some((s) => !s || s === "." || s === "..")) continue;
                if (entry.type === "dir") {
                  if (!visitedDirs.has(entryPath)) {
                    visitedDirs.add(entryPath);
                    queue.push(entryPath);
                  }
                } else if (entry.type === "file") {
                  files.add(rel);
                }
              }
            }
            return [...files].sort();
          } catch (err) {
            throw sanitizeError(err, {
              provider: PROVIDER_ID,
              operation: "listFiles",
              secrets,
              defaultCode: "LIST_FAILED",
            });
          }
        },

        /**
         * Executes a host-controlled executable + argument vector in the per-run workspace root
         * without shell interpolation.
         *
         * E2B `commands.run(cmdArg, { shell })` starts `process.cmd = shell[0]` with
         * `process.args = [...shell.slice(1), cmdArg]`. We therefore execute directly via:
         * - `args.length > 0`: `shell = [cmd, ...args.slice(0, -1)]`, `cmdArg = args.at(-1)`
         * - `args.length === 0`: `shell = ['/usr/bin/env', '--']`, `cmdArg = cmd`
         *
         * @param {{ cmd: string, args?: string[], timeoutMs?: number, signal?: AbortSignal, onStdout?: (chunk: string) => void, onStderr?: (chunk: string) => void }} input
         * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
         */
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

          const stdoutCollector = createBoundedCollector(limits.maxOutputBytes);
          const stderrCollector = createBoundedCollector(limits.maxOutputBytes);

          const shell =
            args.length > 0 ? [cmd, ...args.slice(0, -1)] : ["/usr/bin/env", "--"];
          const cmdArg = args.length > 0 ? args[args.length - 1] : cmd;

          /** @type {Record<string, unknown>} */
          const runOpts = {
            shell,
            cwd: workspaceRoot,
            envs: {},
            timeoutMs: cmdTimeoutMs,
            retainOutput: false,
            onStdout: (chunk) => {
              stdoutCollector.push(chunk);
              if (onStdout && typeof chunk === "string" && chunk.length > 0) {
                try {
                  onStdout(chunk);
                } catch {}
              }
            },
            onStderr: (chunk) => {
              stderrCollector.push(chunk);
              if (onStderr && typeof chunk === "string" && chunk.length > 0) {
                try {
                  onStderr(chunk);
                } catch {}
              }
            },
          };
          if (cmdSignal !== undefined) runOpts.signal = cmdSignal;

          try {
            let result;
            try {
              result = await sandbox.commands.run(cmdArg, runOpts);
            } catch (err) {
              if (isE2BCommandExitError(err)) {
                result = err;
              } else {
                throw err;
              }
            }

            if (!result || typeof result.exitCode !== "number") {
              throw new SandboxDriverError("E2B commands.run returned an invalid result", {
                code: "PROTOCOL_ERROR",
                provider: PROVIDER_ID,
              });
            }

            if (!stdoutCollector.hasData() && typeof result.stdout === "string" && result.stdout.length > 0 && onStdout) {
              try {
                onStdout(result.stdout);
              } catch {}
            }
            if (!stderrCollector.hasData() && typeof result.stderr === "string" && result.stderr.length > 0 && onStderr) {
              try {
                onStderr(result.stderr);
              } catch {}
            }

            const stdout = stdoutCollector.hasData()
              ? stdoutCollector.toString()
              : truncateUtf8(result.stdout ?? "", limits.maxOutputBytes);
            const stderr = stderrCollector.hasData()
              ? stderrCollector.toString()
              : truncateUtf8(result.stderr ?? "", limits.maxOutputBytes);

            return {
              exitCode: result.exitCode,
              stdout,
              stderr,
            };
          } catch (err) {
            throw sanitizeError(err, {
              provider: PROVIDER_ID,
              operation: "run",
              secrets,
              defaultCode: "RUN_FAILED",
            });
          }
        },

        /**
         * Safely destroys the sandbox with bounded retries. Idempotent once closed.
         */
        async close() {
          return closeController.close();
        },
      });
    },

    /**
     * Lists active E2B sandboxes, optionally filtered by `metadata.runId`.
     *
     * @param {{ runId?: string, signal?: AbortSignal }} [params]
     * @returns {Promise<Array<{ id: string, runId?: string, startedAt?: string, state?: string, metadata: Record<string, string> }>>}
     */
    async listActive(params = {}) {
      if (params !== undefined && !isPlainObject(params)) {
        throw new SandboxDriverError("listActive() expects a plain options object", {
          code: "INVALID_ARGUMENT",
          provider: PROVIDER_ID,
        });
      }
      const runId = params.runId !== undefined ? validateRunId(params.runId, PROVIDER_ID) : undefined;
      const signal = assertOptionalSignal(params.signal, PROVIDER_ID);
      throwIfAborted(signal, PROVIDER_ID, "listActive");

      const secrets = new Set([credentials.apiKey]);
      const SandboxClass = await getSandboxClass();
      if (typeof SandboxClass.list !== "function") {
        throw new SandboxDriverError("E2B Sandbox.list capability is unavailable", {
          code: "CAPABILITY_UNSUPPORTED",
          provider: PROVIDER_ID,
        });
      }

      /** @type {Record<string, unknown>} */
      const listOpts = { apiKey: credentials.apiKey };
      if (credentials.domain !== undefined) listOpts.domain = credentials.domain;
      if (runId !== undefined) listOpts.query = { metadata: { runId } };
      if (signal !== undefined) listOpts.signal = signal;

      try {
        const raw = await SandboxClass.list(listOpts);
        /** @type {any[]} */
        const collected = [];
        if (Array.isArray(raw)) {
          collected.push(...raw);
        } else if (raw && typeof raw.nextItems === "function") {
          while (raw.hasNext) {
            const page = await raw.nextItems();
            if (Array.isArray(page)) collected.push(...page);
          }
        } else if (raw && typeof raw[Symbol.asyncIterator] === "function") {
          for await (const item of raw) collected.push(item);
        } else if (raw && Array.isArray(raw.sandboxes)) {
          collected.push(...raw.sandboxes);
        }

        const out = [];
        for (const item of collected) {
          if (!item || typeof item !== "object") continue;
          const sbxId = typeof item.sandboxId === "string" ? item.sandboxId : item.id;
          if (typeof sbxId !== "string" || sbxId.length === 0) continue;
          const metadata = isPlainObject(item.metadata) ? { ...item.metadata } : {};
          const itemRunId = typeof metadata.runId === "string" ? metadata.runId : undefined;
          if (runId !== undefined && itemRunId !== runId) continue;
          let startedAt;
          if (item.startedAt instanceof Date) startedAt = item.startedAt.toISOString();
          else if (typeof item.startedAt === "number" || typeof item.startedAt === "string") {
            const d = new Date(item.startedAt);
            if (!Number.isNaN(d.getTime())) startedAt = d.toISOString();
          }
          out.push({
            id: sbxId,
            ...(itemRunId !== undefined ? { runId: itemRunId } : {}),
            ...(startedAt !== undefined ? { startedAt } : {}),
            ...(typeof item.state === "string" ? { state: item.state } : {}),
            metadata,
          });
        }
        return out;
      } catch (err) {
        throw sanitizeError(err, {
          provider: PROVIDER_ID,
          operation: "listActive",
          secrets,
          defaultCode: "LIST_FAILED",
        });
      }
    },

    /**
     * Sweeps orphaned E2B sandboxes matching optional `runId` and/or `maxAgeMs`.
     * Only targets sandboxes carrying `metadata.runId` so unrelated account sandboxes are untouched.
     *
     * @param {{ maxAgeMs?: number, runId?: string, signal?: AbortSignal }} [params]
     * @returns {Promise<{ swept: string[], failed: Array<{ id: string, code: string, message: string }> }>}
     */
    async sweepOrphans(params = {}) {
      if (params !== undefined && !isPlainObject(params)) {
        throw new SandboxDriverError("sweepOrphans() expects a plain options object", {
          code: "INVALID_ARGUMENT",
          provider: PROVIDER_ID,
        });
      }
      const runId = params.runId !== undefined ? validateRunId(params.runId, PROVIDER_ID) : undefined;
      const maxAgeMs =
        params.maxAgeMs !== undefined
          ? assertBoundedInteger(params.maxAgeMs, "maxAgeMs", 0, 86_400_000 * 30, PROVIDER_ID)
          : undefined;
      const signal = assertOptionalSignal(params.signal, PROVIDER_ID);
      throwIfAborted(signal, PROVIDER_ID, "sweepOrphans");

      const secrets = new Set([credentials.apiKey]);
      const SandboxClass = await getSandboxClass();
      if (typeof SandboxClass.kill !== "function") {
        throw new SandboxDriverError("E2B Sandbox.kill capability is unavailable", {
          code: "CAPABILITY_UNSUPPORTED",
          provider: PROVIDER_ID,
        });
      }

      const active = await this.listActive({ runId, signal });
      const now = Date.now();
      const targets = active.filter((item) => {
        if (!item.runId) return false;
        if (runId !== undefined && item.runId !== runId) return false;
        if (maxAgeMs !== undefined) {
          const startedMs = item.startedAt ? Date.parse(item.startedAt) : NaN;
          if (!Number.isFinite(startedMs) || now - startedMs < maxAgeMs) return false;
        }
        return true;
      });

      /** @type {string[]} */
      const swept = [];
      /** @type {Array<{ id: string, code: string, message: string }>} */
      const failed = [];

      /** @type {Record<string, unknown>} */
      const killOpts = { apiKey: credentials.apiKey };
      if (credentials.domain !== undefined) killOpts.domain = credentials.domain;
      if (signal !== undefined) killOpts.signal = signal;

      for (const target of targets) {
        throwIfAborted(signal, PROVIDER_ID, "sweepOrphans");
        try {
          await SandboxClass.kill(target.id, killOpts);
          swept.push(target.id);
        } catch (err) {
          if (isAlreadyClosedError(err)) {
            swept.push(target.id);
          } else {
            const safe = sanitizeError(err, {
              provider: PROVIDER_ID,
              operation: "sweepOrphans",
              secrets,
              defaultCode: "SWEEP_FAILED",
            });
            failed.push({ id: target.id, code: safe.code, message: safe.message });
          }
        }
      }

      return { swept, failed };
    },
  });
}
