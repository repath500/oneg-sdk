import { spawn } from "node:child_process";
import path from "node:path";
import {
  SandboxDriverError,
  assertBoundedInteger,
  assertNoInsecureOverrides,
  assertOptionalSignal,
  assertSafeWorkspacePath,
  createBoundedCollector,
  createCloseController,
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

const PROVIDER_ID = "docker";
const DEFAULT_IMAGE = "node:22-alpine";
const DEFAULT_MEMORY = "512m";
const DEFAULT_CPUS = "1";
const DEFAULT_PIDS_LIMIT = 128;
const DEFAULT_DOCKER_BIN = "docker";
const DEFAULT_WORKSPACE_BASE_DIR = "/tmp/cloud-agent-runs";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MEMORY_PATTERN = /^[1-9][0-9]*[bBkKmMgG]?$/;

/**
 * Validates a Docker image reference.
 *
 * @param {unknown} value
 * @returns {string}
 */
function validateDockerImage(value) {
  if (value === undefined) return DEFAULT_IMAGE;
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 256 ||
    value.startsWith("-") ||
    /[\u0000-\u001f\u007f\s]/.test(value)
  ) {
    throw new SandboxDriverError(
      "image must be a non-empty Docker image reference without whitespace, leading '-', or control chars",
      { code: "INVALID_CONFIG", provider: PROVIDER_ID }
    );
  }
  return value;
}

/**
 * Validates a Docker memory limit string (e.g. '512m', '1g').
 *
 * @param {unknown} value
 * @returns {string}
 */
function validateDockerMemory(value) {
  if (value === undefined) return DEFAULT_MEMORY;
  if (typeof value !== "string" || !MEMORY_PATTERN.test(value)) {
    throw new SandboxDriverError("memory must be a valid Docker memory limit (e.g. '512m', '1g')", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  return value;
}

/**
 * Validates a Docker CPU limit (positive number or numeric string up to 64).
 *
 * @param {unknown} value
 * @returns {string}
 */
function validateDockerCpus(value) {
  if (value === undefined) return DEFAULT_CPUS;
  const num = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(num) || num <= 0 || num > 64) {
    throw new SandboxDriverError("cpus must be a positive number <= 64", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  return String(num);
}

/**
 * Validates the Docker CLI binary path/name.
 *
 * @param {unknown} value
 * @returns {string}
 */
function validateDockerBin(value) {
  if (value === undefined) return DEFAULT_DOCKER_BIN;
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 512 ||
    value.startsWith("-") ||
    /[\u0000-\u001f\u007f\s]/.test(value)
  ) {
    throw new SandboxDriverError("dockerBin must be a valid executable name or path", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  return value;
}

/**
 * Default process runner built on `child_process.spawn` (shell-free) with
 * byte-bounded streaming stdout/stderr, stdin piping, timeout, and AbortSignal.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{
 *   input?: string | Buffer,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   maxOutputBytes?: number,
 *   ignoreStdout?: boolean,
 *   onStdout?: (chunk: string) => void,
 *   onStderr?: (chunk: string) => void
 * }} [opts]
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
function spawnDocker(bin, args, opts = {}) {
  const {
    input,
    timeoutMs,
    signal,
    maxOutputBytes,
    ignoreStdout = false,
    onStdout,
    onStderr,
  } = opts;

  if (signal?.aborted) {
    return Promise.reject(
      new SandboxDriverError("Docker command was aborted", {
        code: "ABORTED",
        provider: PROVIDER_ID,
      })
    );
  }

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: [input !== undefined ? "pipe" : "ignore", ignoreStdout ? "ignore" : "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutCollector =
      maxOutputBytes !== undefined ? createBoundedCollector(maxOutputBytes) : null;
    const stderrCollector =
      maxOutputBytes !== undefined ? createBoundedCollector(maxOutputBytes) : null;
    /** @type {Buffer[]} */
    const rawStdout = [];
    /** @type {Buffer[]} */
    const rawStderr = [];

    let settled = false;
    let timedOut = false;
    let aborted = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;

    function cleanupListeners() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    }

    function terminateChild() {
      try {
        child.kill("SIGKILL");
      } catch {}
    }

    function onAbort() {
      aborted = true;
      terminateChild();
    }

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutMs);
    }

    if (child.stdout) {
      child.stdout.on("data", (buf) => {
        const text = buf.toString("utf8");
        if (stdoutCollector) {
          stdoutCollector.push(text);
        } else {
          rawStdout.push(buf);
        }
        if (onStdout && text.length > 0) {
          try {
            onStdout(text);
          } catch {}
        }
      });
    }

    if (child.stderr) {
      child.stderr.on("data", (buf) => {
        const text = buf.toString("utf8");
        if (stderrCollector) {
          stderrCollector.push(text);
        } else {
          rawStderr.push(buf);
        }
        if (onStderr && text.length > 0) {
          try {
            onStderr(text);
          } catch {}
        }
      });
    }

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (aborted) {
        reject(
          new SandboxDriverError("Docker command was aborted", {
            code: "ABORTED",
            provider: PROVIDER_ID,
          })
        );
        return;
      }
      if (timedOut) {
        reject(
          new SandboxDriverError(`Docker command timed out after ${timeoutMs}ms`, {
            code: "TIMEOUT",
            provider: PROVIDER_ID,
            retryable: true,
          })
        );
        return;
      }
      const stdout = stdoutCollector
        ? stdoutCollector.toString()
        : Buffer.concat(rawStdout).toString("utf8");
      const stderr = stderrCollector
        ? stderrCollector.toString()
        : Buffer.concat(rawStderr).toString("utf8");
      resolve({
        exitCode: typeof code === "number" ? code : 1,
        stdout,
        stderr,
      });
    });

    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

/**
 * Normalizes a string or Buffer output value to UTF-8 text.
 *
 * @param {unknown} value
 * @returns {string}
 */
function asText(value) {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8");
  }
  return "";
}

/**
 * Checks whether a Docker error indicates the container is already gone.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isContainerAlreadyGone(err) {
  const msg =
    err && typeof err === "object" && typeof /** @type {any} */ (err).message === "string"
      ? /** @type {any} */ (err).message
      : String(err ?? "");
  return /no such container/i.test(msg);
}

/**
 * Parses `stat -c %F:%s -- <absPath>` output into a normalized inspection entry.
 *
 * @param {string} output
 * @returns {{ type: 'file' | 'dir' | 'symlink' | 'other', size?: number }}
 */
function parseStatOutput(output) {
  const trimmed = output.trim();
  const sep = trimmed.lastIndexOf(":");
  const kind = (sep >= 0 ? trimmed.slice(0, sep) : trimmed).trim().toLowerCase();
  const sizeRaw = sep >= 0 ? Number(trimmed.slice(sep + 1).trim()) : NaN;
  const size = Number.isSafeInteger(sizeRaw) && sizeRaw >= 0 ? sizeRaw : undefined;

  if (kind.includes("symbolic link") || kind === "symlink") return { type: "symlink", size };
  if (kind.includes("directory") || kind === "dir") return { type: "dir", size };
  if (kind.includes("regular") || kind === "file") return { type: "file", size };
  return { type: "other", size };
}

/**
 * Creates a local/self-hosted Docker sandbox driver implementing the same isolated
 * Sandbox contract as E2B and Vercel drivers.
 *
 * @param {{
 *   image?: string,
 *   memory?: string,
 *   cpus?: number | string,
 *   pidsLimit?: number,
 *   dockerBin?: string,
 *   workspaceBaseDir?: string,
 *   limits?: Record<string, number>,
 *   sleep?: (ms: number) => Promise<void>,
 *   execFile?: (bin: string, args: string[], opts?: Record<string, unknown>) => Promise<{ stdout?: string | Buffer, stderr?: string | Buffer, exitCode?: number }>
 * }} [options]
 */
export function createDockerSandboxDriver(options = {}) {
  if (!isPlainObject(options)) {
    throw new SandboxDriverError("createDockerSandboxDriver requires an options object", {
      code: "INVALID_CONFIG",
      provider: PROVIDER_ID,
    });
  }
  assertNoInsecureOverrides(options, PROVIDER_ID);

  const image = validateDockerImage(options.image);
  const memory = validateDockerMemory(options.memory);
  const cpus = validateDockerCpus(options.cpus);
  const pidsLimit =
    options.pidsLimit !== undefined
      ? assertBoundedInteger(options.pidsLimit, "pidsLimit", 16, 4096, PROVIDER_ID)
      : DEFAULT_PIDS_LIMIT;
  const dockerBin = validateDockerBin(options.dockerBin);
  const workspaceBaseDir =
    options.workspaceBaseDir !== undefined
      ? validateWorkspaceBaseDir(options.workspaceBaseDir, PROVIDER_ID)
      : DEFAULT_WORKSPACE_BASE_DIR;
  const limits = resolveLimits(options.limits, PROVIDER_ID);

  const injectedExecFile = options.execFile;
  if (injectedExecFile !== undefined && typeof injectedExecFile !== "function") {
    throw new SandboxDriverError("execFile must be a function", {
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

  const secrets = new Set();

  /**
   * Executes a Docker CLI invocation via either the injected `execFile` mock
   * or the built-in shell-free `spawnDocker` runner.
   *
   * @param {string[]} args
   * @param {{
   *   input?: string | Buffer,
   *   timeoutMs?: number,
   *   signal?: AbortSignal,
   *   maxOutputBytes?: number,
   *   ignoreStdout?: boolean,
   *   onStdout?: (chunk: string) => void,
   *   onStderr?: (chunk: string) => void
   * }} [opts]
   * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
   */
  async function execDocker(args, opts = {}) {
    throwIfAborted(opts.signal, PROVIDER_ID, "exec");
    if (!injectedExecFile) {
      return spawnDocker(dockerBin, args, opts);
    }

    try {
      const res = await injectedExecFile(dockerBin, args, opts);
      const exitCode = typeof res?.exitCode === "number" ? res.exitCode : 0;
      const rawStdout = asText(res?.stdout);
      const rawStderr = asText(res?.stderr);
      if (opts.onStdout && rawStdout.length > 0) {
        try {
          opts.onStdout(rawStdout);
        } catch {}
      }
      if (opts.onStderr && rawStderr.length > 0) {
        try {
          opts.onStderr(rawStderr);
        } catch {}
      }
      return {
        exitCode,
        stdout:
          opts.maxOutputBytes !== undefined
            ? truncateUtf8(rawStdout, opts.maxOutputBytes)
            : rawStdout,
        stderr:
          opts.maxOutputBytes !== undefined
            ? truncateUtf8(rawStderr, opts.maxOutputBytes)
            : rawStderr,
      };
    } catch (err) {
      // Normalize child_process.execFile-style non-zero exit errors.
      if (
        err &&
        typeof err === "object" &&
        typeof /** @type {any} */ (err).code === "number" &&
        !/** @type {any} */ (err).killed &&
        !opts.signal?.aborted
      ) {
        const rawStdout = asText(/** @type {any} */ (err).stdout);
        const rawStderr = asText(/** @type {any} */ (err).stderr);
        if (opts.onStdout && rawStdout.length > 0) {
          try {
            opts.onStdout(rawStdout);
          } catch {}
        }
        if (opts.onStderr && rawStderr.length > 0) {
          try {
            opts.onStderr(rawStderr);
          } catch {}
        }
        return {
          exitCode: /** @type {any} */ (err).code,
          stdout:
            opts.maxOutputBytes !== undefined
              ? truncateUtf8(rawStdout, opts.maxOutputBytes)
              : rawStdout,
          stderr:
            opts.maxOutputBytes !== undefined
              ? truncateUtf8(rawStderr, opts.maxOutputBytes)
              : rawStderr,
        };
      }
      if (err && typeof err === "object" && /** @type {any} */ (err).killed) {
        throw new SandboxDriverError(
          `Docker command timed out after ${opts.timeoutMs ?? limits.defaultCommandTimeoutMs}ms`,
          { code: "TIMEOUT", provider: PROVIDER_ID, retryable: true }
        );
      }
      throw err;
    }
  }

  /**
   * Inspects a single path inside a running container without following symlinks.
   *
   * @param {string} containerId
   * @param {string} absPath
   * @returns {Promise<{ type: 'file' | 'dir' | 'symlink' | 'other', size?: number } | null>}
   */
  async function inspectDockerPath(containerId, absPath) {
    const res = await execDocker(["exec", containerId, "stat", "-c", "%F:%s", "--", absPath], {
      timeoutMs: Math.min(10_000, limits.defaultCommandTimeoutMs),
    });
    if (res.exitCode !== 0) {
      if (/\b(?:no such file|cannot stat|not found)\b/i.test(res.stderr) || res.stderr.trim() === "") {
        return null;
      }
      throw new SandboxDriverError(`docker stat failed: ${res.stderr.trim()}`, {
        code: "INSPECT_FAILED",
        provider: PROVIDER_ID,
      });
    }
    return parseStatOutput(res.stdout);
  }

  return Object.freeze({
    id: PROVIDER_ID,

    /**
     * Spawns an isolated, network-disabled, unprivileged Docker container with
     * finite sleep TTL and a dedicated per-run workspace directory.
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

      const sleepSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
      const runArgs = [
        "run",
        "-d",
        "--network=none",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        `--memory=${memory}`,
        `--cpus=${cpus}`,
        `--pids-limit=${pidsLimit}`,
        "--label",
        "cloud-agent.managed=true",
        "--label",
        `cloud-agent.runId=${runId}`,
        "--label",
        `cloud-agent.createdAt=${String(Date.now())}`,
        image,
        "sleep",
        String(sleepSeconds),
      ];

      let containerId;
      try {
        const created = await execDocker(runArgs, {
          timeoutMs: Math.min(30_000, timeoutMs),
          signal,
        });
        if (created.exitCode !== 0) {
          throw new SandboxDriverError(
            `docker run failed (exit ${created.exitCode}): ${created.stderr.trim() || "unknown error"}`,
            { code: "CREATE_FAILED", provider: PROVIDER_ID }
          );
        }
        containerId = created.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
        if (!containerId || CONTROL_CHARS.test(containerId) || /\s/.test(containerId)) {
          throw new SandboxDriverError("docker run did not return a valid container ID", {
            code: "PROTOCOL_ERROR",
            provider: PROVIDER_ID,
          });
        }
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
          const res = await execDocker(["rm", "-f", containerId], {
            timeoutMs: 15_000,
          });
          if (res.exitCode !== 0 && !isContainerAlreadyGone(res.stderr)) {
            throw new Error(res.stderr.trim() || `docker rm exited with ${res.exitCode}`);
          }
        },
      });

      const workspaceRoot = path.posix.join(workspaceBaseDir, runId);

      try {
        params.onAllocated?.(containerId);
        throwIfAborted(signal, PROVIDER_ID, "create");

        const baseEntry = await inspectDockerPath(containerId, workspaceBaseDir);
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

        const mk = await execDocker(["exec", containerId, "mkdir", "-p", "--", workspaceRoot], {
          timeoutMs: Math.min(10_000, timeoutMs),
          signal,
        });
        if (mk.exitCode !== 0) {
          throw new SandboxDriverError(
            `Failed to create workspace root: ${mk.stderr.trim() || `exit ${mk.exitCode}`}`,
            { code: "SETUP_FAILED", provider: PROVIDER_ID }
          );
        }

        const rootEntry = await inspectDockerPath(containerId, workspaceRoot);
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

      const inspect = (absPath) => inspectDockerPath(containerId, absPath);

      return Object.freeze({
        id: containerId,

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

            const parentDirs = new Set();
            for (const entry of entries) {
              const parent = path.posix.dirname(entry.absPath);
              if (parent !== workspaceRoot) parentDirs.add(parent);
            }
            if (parentDirs.size > 0) {
              const mk = await execDocker(
                ["exec", containerId, "mkdir", "-p", "--", ...parentDirs],
                { timeoutMs: limits.defaultCommandTimeoutMs }
              );
              if (mk.exitCode !== 0) {
                throw new SandboxDriverError(
                  `Failed to create parent directories: ${mk.stderr.trim() || `exit ${mk.exitCode}`}`,
                  { code: "WRITE_FAILED", provider: PROVIDER_ID }
                );
              }
            }

            await Promise.all(
              entries.map(async (entry) => {
                const res = await execDocker(
                  ["exec", "-i", containerId, "tee", "--", entry.absPath],
                  {
                    input: entry.content,
                    ignoreStdout: true,
                    timeoutMs: limits.defaultCommandTimeoutMs,
                  }
                );
                if (res.exitCode !== 0) {
                  throw new SandboxDriverError(
                    `Failed to write '${entry.relPath}': ${res.stderr.trim() || `exit ${res.exitCode}`}`,
                    { code: "WRITE_FAILED", provider: PROVIDER_ID }
                  );
                }
              })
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

            const res = await execDocker(["exec", containerId, "cat", "--", absPath], {
              timeoutMs: limits.defaultCommandTimeoutMs,
            });
            if (res.exitCode !== 0) {
              if (/\b(?:no such file|not found)\b/i.test(res.stderr)) {
                throw new SandboxDriverError(`File not found: '${relPath}'`, {
                  code: "FILE_NOT_FOUND",
                  provider: PROVIDER_ID,
                });
              }
              throw new SandboxDriverError(
                `Failed to read '${relPath}': ${res.stderr.trim() || `exit ${res.exitCode}`}`,
                { code: "READ_FAILED", provider: PROVIDER_ID }
              );
            }
            if (Buffer.byteLength(res.stdout, "utf8") > limits.maxFileBytes) {
              throw new SandboxDriverError(
                `File '${relPath}' exceeds maxFileBytes limit (${limits.maxFileBytes})`,
                { code: "FILE_TOO_LARGE", provider: PROVIDER_ID }
              );
            }
            return res.stdout;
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
            const res = await execDocker(["exec", containerId, "rm", "-f", "--", absPath], {
              timeoutMs: limits.defaultCommandTimeoutMs,
            });
            if (res.exitCode !== 0) {
              throw new SandboxDriverError(
                `Failed to delete '${relPath}': ${res.stderr.trim() || `exit ${res.exitCode}`}`,
                { code: "DELETE_FAILED", provider: PROVIDER_ID }
              );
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
         * Uses `find -type f` (never follows symlinks).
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
            const res = await execDocker(
              ["exec", containerId, "find", workspaceRoot, "-type", "f", "-print0"],
              { timeoutMs: limits.defaultCommandTimeoutMs }
            );
            if (res.exitCode !== 0) {
              throw new SandboxDriverError(
                `Failed to list workspace files: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
                { code: "LIST_FAILED", provider: PROVIDER_ID }
              );
            }
            const prefix = `${workspaceRoot}/`;
            const files = [];
            for (const entry of res.stdout.split("\0")) {
              if (!entry || !entry.startsWith(prefix)) continue;
              const rel = entry.slice(prefix.length);
              if (!rel || rel.split("/").some((s) => !s || s === "." || s === "..")) continue;
              files.push(rel);
            }
            return files.sort();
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
         * Executes a host-controlled executable + argument vector directly inside the container
         * workspace via shell-free `docker exec`, with bounded stdout/stderr, timeout, signal,
         * and optional live streaming callbacks.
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

          try {
            const res = await execDocker(
              ["exec", "-w", workspaceRoot, containerId, cmd, ...args],
              {
                timeoutMs: cmdTimeoutMs,
                signal: cmdSignal,
                maxOutputBytes: limits.maxOutputBytes,
                onStdout,
                onStderr,
              }
            );
            return {
              exitCode: res.exitCode,
              stdout: truncateUtf8(res.stdout, limits.maxOutputBytes),
              stderr: truncateUtf8(res.stderr, limits.maxOutputBytes),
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
         * Force-removes the container (`docker rm -f`) with bounded retries. Idempotent once closed.
         */
        async close() {
          return closeController.close();
        },
      });
    },

    /**
     * Lists active cloud-agent-managed Docker containers, optionally filtered by `runId`.
     *
     * @param {{ runId?: string, signal?: AbortSignal }} [params]
     * @returns {Promise<Array<{ id: string, runId?: string, createdAt?: string, state?: string }>>}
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

      const args = ["ps", "--no-trunc", "--filter", "label=cloud-agent.managed=true"];
      if (runId !== undefined) args.push("--filter", `label=cloud-agent.runId=${runId}`);
      args.push(
        "--format",
        '{{.ID}}\t{{.Label "cloud-agent.runId"}}\t{{.Label "cloud-agent.createdAt"}}\t{{.State}}'
      );

      try {
        const res = await execDocker(args, { timeoutMs: 15_000, signal });
        if (res.exitCode !== 0) {
          throw new SandboxDriverError(
            `docker ps failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
            { code: "LIST_FAILED", provider: PROVIDER_ID }
          );
        }
        const out = [];
        for (const line of res.stdout.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const [cid, itemRunId, createdAtRaw, state] = line.split("\t");
          if (!cid) continue;
          if (runId !== undefined && itemRunId !== runId) continue;
          let createdAt;
          if (createdAtRaw) {
            const ms = Number(createdAtRaw);
            const d = Number.isFinite(ms) ? new Date(ms) : new Date(createdAtRaw);
            if (!Number.isNaN(d.getTime())) createdAt = d.toISOString();
          }
          out.push({
            id: cid,
            ...(itemRunId ? { runId: itemRunId } : {}),
            ...(createdAt ? { createdAt } : {}),
            ...(state ? { state } : {}),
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
     * Sweeps orphaned cloud-agent-managed Docker containers matching optional `runId` / `maxAgeMs`.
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

      const swept = [];
      const failed = [];
      for (const target of targets) {
        throwIfAborted(signal, PROVIDER_ID, "sweepOrphans");
        try {
          const res = await execDocker(["rm", "-f", target.id], { timeoutMs: 15_000, signal });
          if (res.exitCode !== 0 && !isContainerAlreadyGone(res.stderr)) {
            throw new Error(res.stderr.trim() || `docker rm exited with ${res.exitCode}`);
          }
          swept.push(target.id);
        } catch (err) {
          if (isContainerAlreadyGone(err)) {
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
