import { vercelFetchDriver } from "./vercel-fetch.mjs";
import { loadVercelSdk, nodeHost } from "#oneg-runtime";
import path from "node:path";
import {
  SDK_VERSIONS,
  SandboxDriverError,
  assertBoundedInteger,
  assertNoInsecureOverrides,
  assertNonEmptySecretString,
  assertOptionalSignal,
  assertSecureBaseUrl,
  assertSafeWorkspacePath,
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

const PROVIDER_ID = "vercel";
const DEFAULT_WORKSPACE_BASE_DIR = "/tmp/cloud-agent-runs";

/**
 * Lazily loads the official `@vercel/sandbox` SDK (`5.4.1`) only when no mock class is injected.
 *
 * @param {() => Promise<any>} [importer]
 * @returns {Promise<{ create: Function }>}
 */
async function loadVercelSandboxClass(importer = loadVercelSdk) {
  let mod;
  try {
    mod = await importer();
  } catch (err) {
    throw new SandboxDriverError(
      `Failed to import official '${SDK_VERSIONS.vercel.package}' SDK (verified ${SDK_VERSIONS.vercel.version}). Install '${SDK_VERSIONS.vercel.package}@${SDK_VERSIONS.vercel.version}' or inject a mock Sandbox class.`,
      {
        code: "SDK_UNAVAILABLE",
        provider: PROVIDER_ID,
        details: {
          package: SDK_VERSIONS.vercel.package,
          verifiedVersion: SDK_VERSIONS.vercel.version,
        },
      }
    );
  }
  if (!mod || !mod.Sandbox || typeof mod.Sandbox.create !== "function") {
    throw new SandboxDriverError(
      `Loaded '${SDK_VERSIONS.vercel.package}' module does not export Sandbox.create`,
      { code: "SDK_UNAVAILABLE", provider: PROVIDER_ID }
    );
  }
  return mod.Sandbox;
}

/**
 * Validates explicit Vercel Sandbox credentials. Does not fall back to ambient env or CLI prompts.
 *
 * @param {unknown} credentials
 * @returns {{ token: string, teamId: string, projectId: string, baseUrl?: string }}
 */
function validateVercelCredentials(credentials) {
  if (!isPlainObject(credentials)) {
    throw new SandboxDriverError(
      "Vercel driver requires a credentials object with { token, teamId, projectId }",
      { code: "INVALID_CREDENTIALS", provider: PROVIDER_ID }
    );
  }
  const token = assertNonEmptySecretString(credentials.token, "credentials.token", PROVIDER_ID);
  const teamId = assertNonEmptySecretString(credentials.teamId, "credentials.teamId", PROVIDER_ID);
  const projectId = assertNonEmptySecretString(
    credentials.projectId,
    "credentials.projectId",
    PROVIDER_ID
  );
  const baseUrl =
    credentials.baseUrl !== undefined
      ? assertSecureBaseUrl(credentials.baseUrl, "credentials.baseUrl", PROVIDER_ID)
      : undefined;
  return { token, teamId, projectId, baseUrl };
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string | undefined}
 */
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
 * Validates optional Vercel resources `{ vcpus }`.
 * Vercel allows `vcpus === 1` or an even integer (2..32).
 *
 * @param {unknown} resources
 * @returns {{ vcpus: number }}
 */
function validateVercelResources(resources) {
  if (resources === undefined) return { vcpus: 1 };
  if (!isPlainObject(resources)) {
    throw new SandboxDriverError("resources must be a plain object { vcpus }", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  const vcpus = assertBoundedInteger(resources.vcpus, "resources.vcpus", 1, 32, PROVIDER_ID);
  if (vcpus !== 1 && vcpus % 2 !== 0) {
    throw new SandboxDriverError("resources.vcpus must be 1 or an even integer up to 32", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  return { vcpus };
}

/**
 * Inspects a single path on Vercel Sandbox via `sandbox.fs.lstat(absPath)`.
 *
 * @param {any} sandbox
 * @param {string} absPath
 * @returns {Promise<{ type: 'file' | 'dir' | 'symlink' | 'other', size?: number } | null>}
 */
async function inspectVercelPath(sandbox, absPath) {
  let stats;
  try {
    stats = await sandbox.fs.lstat(absPath);
  } catch (err) {
    if (isNotFoundError(err)) return null;
    throw err;
  }
  if (
    !stats ||
    typeof stats !== "object" ||
    typeof stats.isSymbolicLink !== "function" ||
    typeof stats.isDirectory !== "function" ||
    typeof stats.isFile !== "function"
  ) {
    throw new SandboxDriverError("Vercel fs.lstat returned an invalid Stats object", {
      code: "PROTOCOL_ERROR",
      provider: PROVIDER_ID,
    });
  }
  const size = typeof stats.size === "number" ? stats.size : undefined;
  if (stats.isSymbolicLink()) return { type: "symlink", size };
  if (stats.isDirectory()) return { type: "dir", size };
  if (stats.isFile()) return { type: "file", size };
  return { type: "other", size };
}

/**
 * Creates a Vercel Sandbox driver backed by the official `@vercel/sandbox` SDK (`5.4.1`).
 *
 * @param {{
 *   credentials: { token: string, teamId: string, projectId: string, baseUrl?: string },
 *   Sandbox?: { create: Function },
 *   image?: string,
 *   region?: string,
 *   resources?: { vcpus: number },
 *   workspaceBaseDir?: string,
 *   limits?: Record<string, number>,
 *   sleep?: (ms: number) => Promise<void>
 * }} options
 */
export function createVercelSandboxDriver(options) {
  if (!isPlainObject(options)) {
    throw new SandboxDriverError("createVercelSandboxDriver requires an options object", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  assertNoInsecureOverrides(options, PROVIDER_ID);

  const credentials = validateVercelCredentials(options.credentials);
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

  const image = validateOptionalIdentifier(options.image, "image");
  const region = validateOptionalIdentifier(options.region, "region");
  const resources = validateVercelResources(options.resources);
  const workspaceBaseDir =
    options.workspaceBaseDir !== undefined
      ? validateWorkspaceBaseDir(options.workspaceBaseDir, PROVIDER_ID)
      : DEFAULT_WORKSPACE_BASE_DIR;
  const limits = resolveLimits(options.limits, PROVIDER_ID);
  if ((!nodeHost && !injectedSandbox) || options.snapshotId !== undefined || options.fetch !== undefined) {
    const snapshotId = validateOptionalIdentifier(options.snapshotId, "snapshotId");
    if (snapshotId && image) throw new SandboxDriverError("Choose snapshotId or image", { code: "INVALID_CONFIG", provider: PROVIDER_ID });
    return vercelFetchDriver({
      credentials, limits, resources, region, image, snapshotId, workspaceBaseDir, fetch: options.fetch, sleep: options.sleep,
    });
  }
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
      cachedSandboxClassPromise = loadVercelSandboxClass(loadSdk).catch((err) => {
        cachedSandboxClassPromise = null;
        throw err;
      });
    }
    return cachedSandboxClassPromise;
  }

  return Object.freeze({
    id: PROVIDER_ID,

    /**
     * Allocates a fresh isolated Vercel Sandbox with `persistent: false`, `networkPolicy: 'deny-all'`,
     * zero exposed ports, finite TTL, empty guest env, and a dedicated per-run workspace root.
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

      const secrets = new Set([credentials.token]);
      const SandboxClass = await getSandboxClass();

      /** @type {Record<string, unknown>} */
      const createParams = {
        token: credentials.token,
        teamId: credentials.teamId,
        projectId: credentials.projectId,
        timeout: timeoutMs,
        persistent: false,
        networkPolicy: "deny-all",
        ports: [],
        env: {},
        resources: { vcpus: resources.vcpus },
        tags: { runId },
      };
      if (credentials.baseUrl !== undefined) createParams.baseUrl = credentials.baseUrl;
      if (image !== undefined) createParams.image = image;
      if (region !== undefined) createParams.region = region;
      if (signal !== undefined) createParams.signal = signal;

      let sandbox;
      try {
        sandbox = await SandboxClass.create(createParams);
      } catch (err) {
        throw sanitizeError(err, {
          provider: PROVIDER_ID,
          operation: "create",
          secrets,
          defaultCode: "CREATE_FAILED",
        });
      }

      const closeController = createCloseController({
        provider: PROVIDER_ID,
        secrets,
        retries: limits.closeRetries,
        retryDelayMs: limits.closeRetryDelayMs,
        sleep,
        async destroy() {
          if (!sandbox || typeof sandbox !== "object") throw new Error("Missing sandbox");
          if (typeof sandbox.delete === "function") {
            await sandbox.delete({ deleteOrphanSnapshots: true });
          } else if (typeof sandbox.stop === "function") {
            await sandbox.stop();
          } else throw new Error("Missing delete capability");
        },
      });

      const workspaceRoot = path.posix.join(workspaceBaseDir, runId);

      try {
        // Persist the provider ID before any setup RPC, even if setup fails.
        if (typeof sandbox?.name === "string" && sandbox.name) params.onAllocated?.(sandbox.name);
        if (
          !sandbox ||
          typeof sandbox !== "object" ||
          typeof sandbox.name !== "string" ||
          sandbox.name.length === 0 ||
          typeof sandbox.mkDir !== "function" ||
          typeof sandbox.writeFiles !== "function" ||
          typeof sandbox.readFileToBuffer !== "function" ||
          typeof sandbox.runCommand !== "function" ||
          !sandbox.fs ||
          typeof sandbox.fs.lstat !== "function" ||
          (typeof sandbox.delete !== "function" && typeof sandbox.stop !== "function")
        ) {
          throw new SandboxDriverError(
            "Vercel Sandbox instance does not implement required isolation, filesystem, or command APIs",
            { code: "CAPABILITY_UNSUPPORTED", provider: PROVIDER_ID }
          );
        }

        // Verify provider-reported isolation properties; never silently accept relaxed policy.
        if (sandbox.networkPolicy !== undefined && sandbox.networkPolicy !== "deny-all") {
          throw new SandboxDriverError(
            "Vercel Sandbox failed mandatory 'deny-all' networkPolicy verification",
            { code: "POLICY_NOT_ENFORCED", provider: PROVIDER_ID }
          );
        }
        if (sandbox.persistent === true) {
          throw new SandboxDriverError(
            "Vercel Sandbox failed mandatory non-persistent lifecycle verification",
            { code: "POLICY_NOT_ENFORCED", provider: PROVIDER_ID }
          );
        }
        if (Array.isArray(sandbox.routes) && sandbox.routes.length > 0) {
          throw new SandboxDriverError(
            "Vercel Sandbox exposed public routes despite private access policy",
            { code: "POLICY_NOT_ENFORCED", provider: PROVIDER_ID }
          );
        }

        throwIfAborted(signal, PROVIDER_ID, "create");

        const baseEntry = await inspectVercelPath(sandbox, workspaceBaseDir);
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
        } else {
          // mkDir is not recursive, and a fresh guest has no base directory.
          await sandbox.mkDir(workspaceBaseDir, signal ? { signal } : undefined);
        }
        await sandbox.mkDir(workspaceRoot, signal ? { signal } : undefined);

        const rootEntry = await inspectVercelPath(sandbox, workspaceRoot);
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

      const instanceId = sandbox.name;
      const inspect = (absPath) => inspectVercelPath(sandbox, absPath);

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

            await sandbox.writeFiles(
              entries.map((entry) => ({
                path: entry.absPath,
                content: Buffer.from(entry.content, "utf8"),
              }))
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

            const buf = await sandbox.readFileToBuffer({ path: absPath });
            if (buf === null) {
              throw new SandboxDriverError(`File not found: '${relPath}'`, {
                code: "FILE_NOT_FOUND",
                provider: PROVIDER_ID,
              });
            }
            if (!(buf instanceof Uint8Array)) {
              throw new SandboxDriverError("Vercel readFileToBuffer did not return a Buffer/Uint8Array", {
                code: "PROTOCOL_ERROR",
                provider: PROVIDER_ID,
              });
            }
            if (buf.byteLength > limits.maxFileBytes) {
              throw new SandboxDriverError(
                `File '${relPath}' exceeds maxFileBytes limit (${limits.maxFileBytes})`,
                { code: "FILE_TOO_LARGE", provider: PROVIDER_ID }
              );
            }
            return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("utf8");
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
            try {
              if (typeof sandbox.fs.unlink === "function") {
                await sandbox.fs.unlink(absPath);
              } else if (typeof sandbox.fs.rm === "function") {
                await sandbox.fs.rm(absPath, { force: true });
              } else {
                throw new SandboxDriverError("Vercel sandbox.fs.unlink/rm capability is unavailable", {
                  code: "CAPABILITY_UNSUPPORTED",
                  provider: PROVIDER_ID,
                });
              }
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
            if (typeof sandbox.fs.readdir !== "function") {
              throw new SandboxDriverError("Vercel sandbox.fs.readdir capability is unavailable", {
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
              const entries = await sandbox.fs.readdir(dir, { withFileTypes: true });
              if (!Array.isArray(entries)) {
                throw new SandboxDriverError("Vercel fs.readdir returned a non-array response", {
                  code: "PROTOCOL_ERROR",
                  provider: PROVIDER_ID,
                });
              }
              for (const entry of entries) {
                let name;
                let type;
                if (typeof entry === "string") {
                  name = entry;
                } else if (entry && typeof entry === "object" && typeof entry.name === "string") {
                  name = entry.name;
                  if (typeof entry.isSymbolicLink === "function" && entry.isSymbolicLink()) type = "symlink";
                  else if (typeof entry.isDirectory === "function" && entry.isDirectory()) type = "dir";
                  else if (typeof entry.isFile === "function" && entry.isFile()) type = "file";
                }
                if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
                  continue;
                }
                const childAbs = path.posix.join(dir, name);
                if (!childAbs.startsWith(prefix)) continue;
                if (!type) {
                  const stat = await inspect(childAbs);
                  type = stat?.type;
                }
                if (type === "symlink") continue;
                if (type === "dir") {
                  if (!visitedDirs.has(childAbs)) {
                    visitedDirs.add(childAbs);
                    queue.push(childAbs);
                  }
                } else if (type === "file") {
                  files.add(childAbs.slice(prefix.length));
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
         * Executes a host-controlled executable + argument vector directly in the per-run workspace
         * root via Vercel's shell-free `runCommand`.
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

          /** @type {Record<string, unknown>} */
          const runParams = {
            cmd,
            args,
            cwd: workspaceRoot,
            env: {},
            sudo: false,
            detached: false,
            timeoutMs: cmdTimeoutMs,
          };
          if (cmdSignal !== undefined) runParams.signal = cmdSignal;

          try {
            const result = await sandbox.runCommand(runParams);
            if (
              !result ||
              typeof result.exitCode !== "number" ||
              typeof result.stdout !== "function" ||
              typeof result.stderr !== "function"
            ) {
              throw new SandboxDriverError("Vercel runCommand returned an invalid CommandFinished result", {
                code: "PROTOCOL_ERROR",
                provider: PROVIDER_ID,
              });
            }

            const readOpts = cmdSignal ? { signal: cmdSignal } : undefined;
            const [stdoutRaw, stderrRaw] = await Promise.all([
              result.stdout(readOpts),
              result.stderr(readOpts),
            ]);

            if (onStdout && typeof stdoutRaw === "string" && stdoutRaw.length > 0) {
              try {
                onStdout(stdoutRaw);
              } catch {}
            }
            if (onStderr && typeof stderrRaw === "string" && stderrRaw.length > 0) {
              try {
                onStderr(stderrRaw);
              } catch {}
            }

            return {
              exitCode: result.exitCode,
              stdout: truncateUtf8(stdoutRaw, limits.maxOutputBytes),
              stderr: truncateUtf8(stderrRaw, limits.maxOutputBytes),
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
         * Safely stops and deletes the sandbox with bounded retries. Idempotent once closed.
         */
        async close() {
          return closeController.close();
        },
      });
    },

    /**
     * Lists active Vercel Sandboxes, optionally filtered by `tags.runId`.
     *
     * @param {{ runId?: string, signal?: AbortSignal }} [params]
     * @returns {Promise<Array<{ id: string, runId?: string, createdAt?: string, status?: string, tags: Record<string, string> }>>}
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

      const secrets = new Set([credentials.token]);
      const SandboxClass = await getSandboxClass();
      if (typeof SandboxClass.list !== "function") {
        throw new SandboxDriverError("Vercel Sandbox.list capability is unavailable", {
          code: "CAPABILITY_UNSUPPORTED",
          provider: PROVIDER_ID,
        });
      }

      /** @type {Record<string, unknown>} */
      const listParams = {
        token: credentials.token,
        teamId: credentials.teamId,
        projectId: credentials.projectId,
      };
      if (credentials.baseUrl !== undefined) listParams.baseUrl = credentials.baseUrl;
      if (runId !== undefined) listParams.tags = { runId };
      if (signal !== undefined) listParams.signal = signal;

      try {
        const raw = await SandboxClass.list(listParams);
        /** @type {any[]} */
        const collected = [];
        if (Array.isArray(raw)) {
          collected.push(...raw);
        } else if (raw && typeof raw.toArray === "function") {
          const items = await raw.toArray();
          if (Array.isArray(items)) collected.push(...items);
        } else if (raw && typeof raw[Symbol.asyncIterator] === "function") {
          for await (const item of raw) collected.push(item);
        } else if (raw && Array.isArray(raw.sandboxes)) {
          collected.push(...raw.sandboxes);
        }

        const inactiveStatuses = new Set(["stopped", "failed", "aborted"]);
        const out = [];
        for (const item of collected) {
          if (!item || typeof item !== "object") continue;
          const sbxId = typeof item.name === "string" ? item.name : item.id;
          if (typeof sbxId !== "string" || sbxId.length === 0) continue;
          if (typeof item.status === "string" && inactiveStatuses.has(item.status)) continue;
          const tags = isPlainObject(item.tags) ? { ...item.tags } : {};
          const itemRunId = typeof tags.runId === "string" ? tags.runId : undefined;
          if (runId !== undefined && itemRunId !== runId) continue;
          let createdAt;
          if (item.createdAt instanceof Date) createdAt = item.createdAt.toISOString();
          else if (typeof item.createdAt === "number" || typeof item.createdAt === "string") {
            const d = new Date(item.createdAt);
            if (!Number.isNaN(d.getTime())) createdAt = d.toISOString();
          }
          out.push({
            id: sbxId,
            ...(itemRunId !== undefined ? { runId: itemRunId } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
            ...(typeof item.status === "string" ? { status: item.status } : {}),
            tags,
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
     * Sweeps orphaned Vercel Sandboxes matching optional `runId` and/or `maxAgeMs`.
     * Only targets sandboxes carrying `tags.runId` so unrelated project sandboxes are untouched.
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

      const secrets = new Set([credentials.token]);
      const SandboxClass = await getSandboxClass();
      if (typeof SandboxClass.delete !== "function" && typeof SandboxClass.get !== "function") {
        throw new SandboxDriverError("Vercel Sandbox.delete/get capability is unavailable", {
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
          const createdMs = item.createdAt ? Date.parse(item.createdAt) : NaN;
          if (!Number.isFinite(createdMs) || now - createdMs < maxAgeMs) return false;
        }
        return true;
      });

      /** @type {string[]} */
      const swept = [];
      /** @type {Array<{ id: string, code: string, message: string }>} */
      const failed = [];

      /** @type {Record<string, unknown>} */
      const authParams = {
        token: credentials.token,
        teamId: credentials.teamId,
        projectId: credentials.projectId,
      };
      if (credentials.baseUrl !== undefined) authParams.baseUrl = credentials.baseUrl;
      if (signal !== undefined) authParams.signal = signal;

      for (const target of targets) {
        throwIfAborted(signal, PROVIDER_ID, "sweepOrphans");
        try {
          if (typeof SandboxClass.delete === "function") {
            await SandboxClass.delete(target.id, authParams);
          } else {
            const inst = await SandboxClass.get({ name: target.id, ...authParams });
            if (typeof inst?.delete === "function") {
              await inst.delete({ deleteOrphanSnapshots: true });
            } else if (typeof inst?.stop === "function") {
              await inst.stop();
            } else {
              throw new SandboxDriverError("Vercel Sandbox instance lacks delete/stop capability", {
                code: "CAPABILITY_UNSUPPORTED",
                provider: PROVIDER_ID,
              });
            }
          }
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
