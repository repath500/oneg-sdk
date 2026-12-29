import path from "node:path";

/**
 * Exact npm SDK versions whose published type declarations and runtime behavior
 * were verified for these drivers.
 */
export const SDK_VERSIONS = Object.freeze({
  e2b: Object.freeze({ package: "e2b", version: "2.68.0" }),
  vercel: Object.freeze({ package: "@vercel/sandbox", version: "5.4.1" }),
});

/**
 * Default resource, payload, output, and lifecycle bounds shared by all drivers.
 */
export const DEFAULT_LIMITS = Object.freeze({
  defaultTimeoutMs: 300_000, // 5 minutes
  maxTimeoutMs: 3_600_000, // 1 hour
  defaultCommandTimeoutMs: 60_000, // 60 seconds
  maxCommandTimeoutMs: 600_000, // 10 minutes
  maxOutputBytes: 256 * 1024, // 256 KiB per stream (stdout / stderr)
  maxFileBytes: 1024 * 1024, // 1 MiB per file
  maxWriteFiles: 512, // Above the 500 files a workspace may hold
  maxWriteTotalBytes: 8 * 1024 * 1024, // 8 MiB per writeFiles batch
  maxCommandArgs: 256,
  maxCommandArgBytes: 64 * 1024, // 64 KiB total argv bytes
  closeRetries: 3,
  closeRetryDelayMs: 100,
});

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const TRUNCATION_SUFFIX = "\n[output truncated]";
const TRUNCATION_SUFFIX_BYTES = Buffer.byteLength(TRUNCATION_SUFFIX, "utf8");

/**
 * Structured error thrown by sandbox drivers. Never embeds raw provider secrets.
 */
export class SandboxDriverError extends Error {
  /**
   * @param {string} message
   * @param {{
   *   code?: string,
   *   provider?: string,
   *   retryable?: boolean,
   *   statusCode?: number | null,
   *   details?: Record<string, unknown>
   * }} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = "SandboxDriverError";
    this.code =
      typeof options.code === "string" && options.code.length > 0
        ? options.code
        : "SANDBOX_ERROR";
    this.provider = options.provider;
    this.retryable = Boolean(options.retryable);
    this.statusCode = typeof options.statusCode === "number" ? options.statusCode : null;
    this.details = options.details;
  }
}

/**
 * @param {unknown} value
 * @returns {value is SandboxDriverError}
 */
export function isSandboxDriverError(value) {
  return value instanceof SandboxDriverError;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {string} [provider]
 * @returns {string}
 */
export function assertNonEmptySecretString(value, name, provider) {
  if (typeof value !== "string" || value.trim().length === 0 || CONTROL_CHARS.test(value)) {
    throw new SandboxDriverError(`${name} must be a non-empty string without control characters`, {
      code: "INVALID_CREDENTIALS",
      provider,
    });
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {string} [provider]
 * @returns {string}
 */
export function assertHostname(value, name, provider) {
  if (typeof value !== "string" || !DOMAIN_PATTERN.test(value)) {
    throw new SandboxDriverError(`${name} must be a valid DNS hostname`, {
      code: "INVALID_CREDENTIALS",
      provider,
    });
  }
  return value;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Validates an API base URL. Requires `https:` everywhere except loopback hosts,
 * because driver credentials travel on every request.
 *
 * @param {unknown} value
 * @param {string} name
 * @param {string} [provider]
 * @returns {string}
 */
export function assertSecureBaseUrl(value, name, provider) {
  if (typeof value !== "string" || value.trim().length === 0 || CONTROL_CHARS.test(value)) {
    throw new SandboxDriverError(`${name} must be a valid http(s) URL`, {
      code: "INVALID_CREDENTIALS",
      provider,
    });
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new SandboxDriverError(`${name} must be a valid http(s) URL`, {
      code: "INVALID_CREDENTIALS",
      provider,
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new SandboxDriverError(`${name} must use https: or http: protocol`, {
      code: "INVALID_CREDENTIALS",
      provider,
    });
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new SandboxDriverError(`${name} must not include credentials, query, or hash`, {
      code: "INVALID_CREDENTIALS",
      provider,
    });
  }
  if (parsed.protocol !== "https:" && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new SandboxDriverError(`${name} must use https: (http: is allowed only for loopback hosts)`, {
      code: "INVALID_CREDENTIALS",
      provider,
    });
  }
  return parsed.href.replace(/\/+$/, "");
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {string} [provider]
 * @returns {string}
 */
export function assertHttpBaseUrl(value, name, provider) {
  return assertSecureBaseUrl(value, name, provider);
}

/**
 * Validates optional AbortSignal.
 *
 * @param {unknown} signal
 * @param {string} [provider]
 * @returns {AbortSignal | undefined}
 */
export function assertOptionalSignal(signal, provider) {
  if (signal === undefined) return undefined;
  if (signal === null || typeof signal !== "object" || typeof signal.aborted !== "boolean") {
    throw new SandboxDriverError("signal must be an AbortSignal", {
      code: "INVALID_ARGUMENT",
      provider,
    });
  }
  return /** @type {AbortSignal} */ (signal);
}

/**
 * @param {AbortSignal | undefined} signal
 * @param {string} provider
 * @param {string} operation
 */
export function throwIfAborted(signal, provider, operation) {
  if (signal?.aborted) {
    throw new SandboxDriverError(`Operation '${operation}' was aborted`, {
      code: "ABORTED",
      provider,
    });
  }
}

/**
 * Validates a safe integer within [min, max].
 *
 * @param {unknown} value
 * @param {string} name
 * @param {number} min
 * @param {number} max
 * @param {string} [provider]
 * @returns {number}
 */
export function assertBoundedInteger(value, name, min, max, provider) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new SandboxDriverError(`${name} must be a safe integer between ${min} and ${max}`, {
      code: "INVALID_ARGUMENT",
      provider,
    });
  }
  return value;
}

/**
 * Merges and validates driver limit overrides against DEFAULT_LIMITS.
 *
 * @param {unknown} overrides
 * @param {string} provider
 */
export function resolveLimits(overrides, provider) {
  if (overrides !== undefined && !isPlainObject(overrides)) {
    throw new SandboxDriverError("limits must be a plain object", {
      code: "INVALID_CONFIG",
      provider,
    });
  }
  const src = /** @type {Record<string, unknown>} */ (overrides ?? {});
  const maxTimeoutMs =
    src.maxTimeoutMs !== undefined
      ? assertBoundedInteger(src.maxTimeoutMs, "limits.maxTimeoutMs", 1_000, 86_400_000, provider)
      : DEFAULT_LIMITS.maxTimeoutMs;
  const defaultTimeoutMs =
    src.defaultTimeoutMs !== undefined
      ? assertBoundedInteger(src.defaultTimeoutMs, "limits.defaultTimeoutMs", 1_000, maxTimeoutMs, provider)
      : Math.min(DEFAULT_LIMITS.defaultTimeoutMs, maxTimeoutMs);
  const maxCommandTimeoutMs =
    src.maxCommandTimeoutMs !== undefined
      ? assertBoundedInteger(src.maxCommandTimeoutMs, "limits.maxCommandTimeoutMs", 100, maxTimeoutMs, provider)
      : Math.min(DEFAULT_LIMITS.maxCommandTimeoutMs, maxTimeoutMs);
  const defaultCommandTimeoutMs =
    src.defaultCommandTimeoutMs !== undefined
      ? assertBoundedInteger(
          src.defaultCommandTimeoutMs,
          "limits.defaultCommandTimeoutMs",
          100,
          maxCommandTimeoutMs,
          provider
        )
      : Math.min(DEFAULT_LIMITS.defaultCommandTimeoutMs, maxCommandTimeoutMs);

  return Object.freeze({
    defaultTimeoutMs,
    maxTimeoutMs,
    defaultCommandTimeoutMs,
    maxCommandTimeoutMs,
    maxOutputBytes:
      src.maxOutputBytes !== undefined
        ? assertBoundedInteger(src.maxOutputBytes, "limits.maxOutputBytes", 1, 16 * 1024 * 1024, provider)
        : DEFAULT_LIMITS.maxOutputBytes,
    maxFileBytes:
      src.maxFileBytes !== undefined
        ? assertBoundedInteger(src.maxFileBytes, "limits.maxFileBytes", 1, 64 * 1024 * 1024, provider)
        : DEFAULT_LIMITS.maxFileBytes,
    maxWriteFiles:
      src.maxWriteFiles !== undefined
        ? assertBoundedInteger(src.maxWriteFiles, "limits.maxWriteFiles", 1, 4096, provider)
        : DEFAULT_LIMITS.maxWriteFiles,
    maxWriteTotalBytes:
      src.maxWriteTotalBytes !== undefined
        ? assertBoundedInteger(src.maxWriteTotalBytes, "limits.maxWriteTotalBytes", 1, 128 * 1024 * 1024, provider)
        : DEFAULT_LIMITS.maxWriteTotalBytes,
    maxCommandArgs:
      src.maxCommandArgs !== undefined
        ? assertBoundedInteger(src.maxCommandArgs, "limits.maxCommandArgs", 0, 4096, provider)
        : DEFAULT_LIMITS.maxCommandArgs,
    maxCommandArgBytes:
      src.maxCommandArgBytes !== undefined
        ? assertBoundedInteger(src.maxCommandArgBytes, "limits.maxCommandArgBytes", 1, 1024 * 1024, provider)
        : DEFAULT_LIMITS.maxCommandArgBytes,
    closeRetries:
      src.closeRetries !== undefined
        ? assertBoundedInteger(src.closeRetries, "limits.closeRetries", 0, 10, provider)
        : DEFAULT_LIMITS.closeRetries,
    closeRetryDelayMs:
      src.closeRetryDelayMs !== undefined
        ? assertBoundedInteger(src.closeRetryDelayMs, "limits.closeRetryDelayMs", 0, 30_000, provider)
        : DEFAULT_LIMITS.closeRetryDelayMs,
  });
}

/**
 * Rejects insecure option overrides eagerly so no caller can silently relax
 * mandatory isolation defaults.
 *
 * @param {Record<string, unknown>} options
 * @param {string} provider
 */
export function assertNoInsecureOverrides(options, provider) {
  if (options.allowInternetAccess === true) {
    throw new SandboxDriverError("Outbound internet access cannot be enabled", {
      code: "POLICY_VIOLATION",
      provider,
    });
  }
  if (options.allowPublicTraffic === true) {
    throw new SandboxDriverError("Public sandbox traffic cannot be enabled", {
      code: "POLICY_VIOLATION",
      provider,
    });
  }
  if (options.persistent === true) {
    throw new SandboxDriverError("Persistent sandboxes cannot be enabled for isolated runs", {
      code: "POLICY_VIOLATION",
      provider,
    });
  }
  if (options.networkPolicy !== undefined && options.networkPolicy !== "deny-all") {
    throw new SandboxDriverError("Only 'deny-all' networkPolicy is permitted", {
      code: "POLICY_VIOLATION",
      provider,
    });
  }
  if (options.ports !== undefined && (!Array.isArray(options.ports) || options.ports.length > 0)) {
    throw new SandboxDriverError("Exposing public sandbox ports is not permitted", {
      code: "POLICY_VIOLATION",
      provider,
    });
  }
  if (options.env !== undefined || options.envs !== undefined) {
    throw new SandboxDriverError("Passing guest environment variables via driver config is not permitted", {
      code: "POLICY_VIOLATION",
      provider,
    });
  }
}

/**
 * Validates an isolated run identifier used for workspace path scoping and labels.
 *
 * @param {unknown} runId
 * @param {string} provider
 * @returns {string}
 */
export function validateRunId(runId, provider) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId) || runId.includes("..")) {
    throw new SandboxDriverError(
      "runId must be 1-128 ASCII alphanumeric/._- characters starting with alphanumeric and without '..'",
      { code: "INVALID_ARGUMENT", provider }
    );
  }
  return runId;
}

/**
 * Validates an absolute POSIX base directory for per-run workspaces (never '/').
 *
 * @param {unknown} baseDir
 * @param {string} provider
 * @returns {string}
 */
export function validateWorkspaceBaseDir(baseDir, provider) {
  if (
    typeof baseDir !== "string" ||
    baseDir.length < 2 ||
    baseDir.length > 512 ||
    !baseDir.startsWith("/") ||
    baseDir.endsWith("/") ||
    baseDir.includes("\\") ||
    CONTROL_CHARS.test(baseDir)
  ) {
    throw new SandboxDriverError(
      "workspaceBaseDir must be a normalized absolute POSIX directory path (not '/')",
      { code: "INVALID_CONFIG", provider }
    );
  }
  const segments = baseDir.slice(1).split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === ".." || Buffer.byteLength(seg, "utf8") > 255) {
      throw new SandboxDriverError(
        "workspaceBaseDir must not contain empty, '.', or '..' path segments",
        { code: "INVALID_CONFIG", provider }
      );
    }
  }
  return baseDir;
}

/**
 * Validates a relative POSIX file path and resolves it strictly beneath `workspaceRoot`.
 * Rejects absolute paths, Windows separators, traversal segments, empty segments, and control chars.
 *
 * @param {unknown} relPath
 * @param {string} workspaceRoot
 * @param {string} provider
 * @returns {{ relPath: string, absPath: string, segments: string[] }}
 */
export function resolveWorkspacePath(relPath, workspaceRoot, provider) {
  if (
    typeof relPath !== "string" ||
    relPath.length === 0 ||
    relPath.length > 1024 ||
    relPath.startsWith("/") ||
    relPath.startsWith("~") ||
    relPath.endsWith("/") ||
    relPath.includes("\\") ||
    CONTROL_CHARS.test(relPath) ||
    /^[A-Za-z]:/.test(relPath)
  ) {
    throw new SandboxDriverError("File path must be a safe relative POSIX file path", {
      code: "INVALID_PATH",
      provider,
    });
  }

  const segments = relPath.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === ".." || Buffer.byteLength(seg, "utf8") > 255) {
      throw new SandboxDriverError(
        "File path must not contain empty, '.', or '..' path segments",
        { code: "INVALID_PATH", provider }
      );
    }
  }

  const absPath = path.posix.resolve(workspaceRoot, relPath);
  const requiredPrefix = `${workspaceRoot}/`;
  if (!absPath.startsWith(requiredPrefix) || absPath === workspaceRoot) {
    throw new SandboxDriverError("File path escapes workspace root", {
      code: "PATH_ESCAPE",
      provider,
    });
  }

  return { relPath, absPath, segments };
}

/**
 * Validates a `Record<string, string>` batch for `writeFiles` atomically before any RPC.
 *
 * @param {unknown} files
 * @param {string} workspaceRoot
 * @param {ReturnType<typeof resolveLimits>} limits
 * @param {string} provider
 * @returns {Array<{ relPath: string, absPath: string, segments: string[], content: string, bytes: number }>}
 */
export function validateWriteFiles(files, workspaceRoot, limits, provider) {
  if (!isPlainObject(files)) {
    throw new SandboxDriverError("files must be a plain Record<string, string> object", {
      code: "INVALID_ARGUMENT",
      provider,
    });
  }

  const keys = Object.keys(files);
  if (keys.length > limits.maxWriteFiles) {
    throw new SandboxDriverError(
      `writeFiles exceeds maxWriteFiles limit (${limits.maxWriteFiles})`,
      { code: "LIMIT_EXCEEDED", provider }
    );
  }

  const entries = [];
  let totalBytes = 0;
  const relSet = new Set();

  for (const key of keys) {
    const resolved = resolveWorkspacePath(key, workspaceRoot, provider);
    const content = files[key];
    if (typeof content !== "string") {
      throw new SandboxDriverError(`File content for '${resolved.relPath}' must be a string`, {
        code: "INVALID_ARGUMENT",
        provider,
      });
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > limits.maxFileBytes) {
      throw new SandboxDriverError(
        `File '${resolved.relPath}' exceeds maxFileBytes limit (${limits.maxFileBytes})`,
        { code: "FILE_TOO_LARGE", provider }
      );
    }
    totalBytes += bytes;
    if (totalBytes > limits.maxWriteTotalBytes) {
      throw new SandboxDriverError(
        `writeFiles batch exceeds maxWriteTotalBytes limit (${limits.maxWriteTotalBytes})`,
        { code: "LIMIT_EXCEEDED", provider }
      );
    }
    relSet.add(resolved.relPath);
    entries.push({ ...resolved, content, bytes });
  }

  // Reject conflicting file vs parent-directory entries in the same batch.
  for (const entry of entries) {
    let prefix = "";
    for (let i = 0; i < entry.segments.length - 1; i += 1) {
      prefix = i === 0 ? entry.segments[i] : `${prefix}/${entry.segments[i]}`;
      if (relSet.has(prefix)) {
        throw new SandboxDriverError(
          `Conflicting file and directory paths in writeFiles batch: '${prefix}' and '${entry.relPath}'`,
          { code: "INVALID_PATH", provider }
        );
      }
    }
  }

  return entries;
}

/**
 * Validates host-controlled executable + argument vector for `run()`.
 * Prohibits arbitrary shell command strings and control characters.
 *
 * @param {unknown} input
 * @param {ReturnType<typeof resolveLimits>} limits
 * @param {string} provider
 * @returns {{ cmd: string, args: string[], timeoutMs: number, signal: AbortSignal | undefined }}
 */
export function validateRunInput(input, limits, provider) {
  if (!isPlainObject(input)) {
    throw new SandboxDriverError("run() requires an options object { cmd, args?, timeoutMs? }", {
      code: "INVALID_ARGUMENT",
      provider,
    });
  }

  const { cmd } = input;
  if (
    typeof cmd !== "string" ||
    cmd.length === 0 ||
    cmd.length > 512 ||
    CONTROL_CHARS.test(cmd) ||
    /\s/.test(cmd) ||
    cmd.startsWith("-") ||
    cmd.includes("=") ||
    cmd.includes("\\")
  ) {
    throw new SandboxDriverError(
      "cmd must be a single executable name or POSIX path without whitespace, '=', leading '-', or control characters",
      { code: "INVALID_COMMAND", provider }
    );
  }
  if (cmd.includes("/")) {
    const segs = cmd.split("/");
    if (segs.includes("..")) {
      throw new SandboxDriverError("cmd path must not contain '..' traversal segments", {
        code: "INVALID_COMMAND",
        provider,
      });
    }
  }

  const rawArgs = input.args === undefined ? [] : input.args;
  if (!Array.isArray(rawArgs)) {
    throw new SandboxDriverError("args must be an array of strings", {
      code: "INVALID_ARGUMENT",
      provider,
    });
  }
  if (rawArgs.length > limits.maxCommandArgs) {
    throw new SandboxDriverError(`args exceeds maxCommandArgs limit (${limits.maxCommandArgs})`, {
      code: "LIMIT_EXCEEDED",
      provider,
    });
  }

  const args = [];
  let totalArgBytes = Buffer.byteLength(cmd, "utf8");
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new SandboxDriverError(`args[${i}] must be a string without NUL bytes`, {
        code: "INVALID_ARGUMENT",
        provider,
      });
    }
    totalArgBytes += Buffer.byteLength(arg, "utf8");
    if (totalArgBytes > limits.maxCommandArgBytes) {
      throw new SandboxDriverError(
        `Command arguments exceed maxCommandArgBytes limit (${limits.maxCommandArgBytes})`,
        { code: "LIMIT_EXCEEDED", provider }
      );
    }
    args.push(arg);
  }

  const timeoutMs =
    input.timeoutMs !== undefined
      ? assertBoundedInteger(input.timeoutMs, "timeoutMs", 100, limits.maxCommandTimeoutMs, provider)
      : limits.defaultCommandTimeoutMs;
  const signal = assertOptionalSignal(input.signal, provider);
  const onStdout = input.onStdout;
  if (onStdout !== undefined && typeof onStdout !== "function") {
    throw new SandboxDriverError("onStdout must be a function", {
      code: "INVALID_ARGUMENT",
      provider,
    });
  }
  const onStderr = input.onStderr;
  if (onStderr !== undefined && typeof onStderr !== "function") {
    throw new SandboxDriverError("onStderr must be a function", {
      code: "INVALID_ARGUMENT",
      provider,
    });
  }

  return { cmd, args, timeoutMs, signal, onStdout, onStderr };
}

/**
 * Slices a UTF-8 Buffer to at most `maxBytes` without splitting a multi-byte character.
 *
 * @param {Buffer} buf
 * @param {number} maxBytes
 * @returns {string}
 */
function decodeUtf8Prefix(buf, maxBytes) {
  if (maxBytes <= 0) return "";
  if (buf.length <= maxBytes) return buf.toString("utf8");

  let end = maxBytes;
  // Walk back while pointing at UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  // Check whether the byte at `end` starts a multi-byte sequence truncated by `maxBytes`.
  if (end < maxBytes) {
    const lead = buf[end];
    let seqLen = 1;
    if ((lead & 0xe0) === 0xc0) seqLen = 2;
    else if ((lead & 0xf0) === 0xe0) seqLen = 3;
    else if ((lead & 0xf8) === 0xf0) seqLen = 4;
    if (end + seqLen <= maxBytes) {
      end += seqLen;
    }
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without breaking codepoints.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
export function truncateUtf8(text, maxBytes) {
  const str = typeof text === "string" ? text : "";
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  if (maxBytes <= TRUNCATION_SUFFIX_BYTES) {
    return decodeUtf8Prefix(buf, maxBytes);
  }
  return decodeUtf8Prefix(buf, maxBytes - TRUNCATION_SUFFIX_BYTES) + TRUNCATION_SUFFIX;
}

/**
 * Slices the trailing at most `maxBytes` of a UTF-8 Buffer without splitting a multi-byte character.
 *
 * @param {Buffer} buf
 * @param {number} maxBytes
 * @returns {{ text: string, droppedBytes: number }}
 */
function decodeUtf8Suffix(buf, maxBytes) {
  if (maxBytes <= 0) return { text: "", droppedBytes: buf.length };
  if (buf.length <= maxBytes) return { text: buf.toString("utf8"), droppedBytes: 0 };

  let start = buf.length - maxBytes;
  // Advance past any UTF-8 continuation bytes (10xxxxxx) so decoding begins on a lead byte.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return {
    text: buf.subarray(start).toString("utf8"),
    droppedBytes: start,
  };
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes while preserving the **end**
 * of the output (where test errors and stack traces appear) with a
 * `[...truncated N bytes]\n` header when truncated, without splitting UTF-8 codepoints.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
export function truncateUtf8Tail(text, maxBytes) {
  const str = typeof text === "string" ? text : "";
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;

  let header = `[...truncated ${buf.length} bytes]\n`;
  for (let i = 0; i < 4; i += 1) {
    const headerBytes = Buffer.byteLength(header, "utf8");
    if (headerBytes >= maxBytes) {
      return decodeUtf8Suffix(buf, maxBytes).text;
    }
    const { text: tail, droppedBytes } = decodeUtf8Suffix(buf, maxBytes - headerBytes);
    const nextHeader = `[...truncated ${droppedBytes} bytes]\n`;
    const nextHeaderBytes = Buffer.byteLength(nextHeader, "utf8");
    if (nextHeader === header && nextHeaderBytes + Buffer.byteLength(tail, "utf8") <= maxBytes) {
      return nextHeader + tail;
    }
    header = nextHeader;
  }

  const headerBytes = Buffer.byteLength(header, "utf8");
  if (headerBytes >= maxBytes) {
    return decodeUtf8Suffix(buf, maxBytes).text;
  }
  const { text: tail, droppedBytes } = decodeUtf8Suffix(buf, maxBytes - headerBytes);
  const finalHeader = `[...truncated ${droppedBytes} bytes]\n`;
  if (Buffer.byteLength(finalHeader, "utf8") + Buffer.byteLength(tail, "utf8") <= maxBytes) {
    return finalHeader + tail;
  }
  return header + tail;
}

/**
 * Byte-bounded streaming text collector for command stdout/stderr callbacks.
 * Drops excess chunks once `maxBytes` is exceeded so host memory stays bounded.
 *
 * @param {number} maxBytes
 */
export function createBoundedCollector(maxBytes) {
  /** @type {Buffer[]} */
  const chunks = [];
  let keptBytes = 0;
  let truncated = false;
  let received = false;
  const keepBudget = maxBytes > TRUNCATION_SUFFIX_BYTES ? maxBytes - TRUNCATION_SUFFIX_BYTES : maxBytes;

  return {
    /** @param {string} chunk */
    push(chunk) {
      if (typeof chunk !== "string" || chunk.length === 0) return;
      received = true;
      if (truncated) return;
      const buf = Buffer.from(chunk, "utf8");
      if (keptBytes + buf.length <= maxBytes) {
        chunks.push(buf);
        keptBytes += buf.length;
        return;
      }
      // First chunk that overflows maxBytes: keep up to keepBudget bytes and mark truncated.
      const remaining = Math.max(0, keepBudget - keptBytes);
      if (remaining > 0) {
        chunks.push(buf.subarray(0, remaining));
        keptBytes += remaining;
      }
      truncated = true;
    },
    hasData() {
      return received;
    },
    toString() {
      const combined = Buffer.concat(chunks, keptBytes);
      if (!truncated) return combined.toString("utf8");
      if (maxBytes <= TRUNCATION_SUFFIX_BYTES) {
        return decodeUtf8Prefix(combined, maxBytes);
      }
      return decodeUtf8Prefix(combined, keepBudget) + TRUNCATION_SUFFIX;
    },
  };
}

/**
 * Redacts all known provider secrets and common credential token patterns from a string.
 *
 * @param {string} text
 * @param {Iterable<string>} secrets
 * @returns {string}
 */
export function redactSecrets(text, secrets) {
  let out = typeof text === "string" ? text : String(text ?? "");
  const literals = [];
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      literals.push(secret);
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) literals.push(encoded);
    }
  }
  // Replace longest literals first to prevent partial replacements.
  literals.sort((a, b) => b.length - a.length);
  for (const literal of literals) {
    if (out.includes(literal)) {
      out = out.split(literal).join("[REDACTED]");
    }
  }
  out = out
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;'"`]+/gi, "$1[REDACTED]")
    .replace(/(x-api-key\s*[:=]\s*)[^\s,;'"`]+/gi, "$1[REDACTED]")
    .replace(/(api[_-]?key\s*[:=]\s*)[^\s,;'"`]+/gi, "$1[REDACTED]")
    .replace(/\b(?:e2b|vcp)_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  return out;
}

/**
 * Extracts a numeric HTTP status code from a provider SDK error if present.
 *
 * @param {unknown} err
 * @returns {number | null}
 */
export function extractStatusCode(err) {
  if (!err || typeof err !== "object") return null;
  const e = /** @type {Record<string, unknown>} */ (err);
  if (typeof e.statusCode === "number") return e.statusCode;
  if (typeof e.status === "number") return e.status;
  if (e.response && typeof e.response === "object") {
    const status = /** @type {Record<string, unknown>} */ (e.response).status;
    if (typeof status === "number") return status;
  }
  return null;
}

/**
 * Returns true if an error represents a missing file / directory (ENOENT / 404).
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isNotFoundError(err) {
  if (!err || typeof err !== "object") return false;
  const e = /** @type {Record<string, unknown>} */ (err);
  const status = extractStatusCode(err);
  if (status === 404) return true;
  if (e.code === "ENOENT" || e.code === "not_found") return true;
  if (
    e.name === "NotFoundError" ||
    e.name === "FileNotFoundError" ||
    e.name === "SandboxNotFoundError"
  ) {
    return true;
  }
  if (typeof e.message === "string" && /\b(?:enoent|not found|no such file or directory)\b/i.test(e.message)) {
    return true;
  }
  return false;
}

/**
 * Returns true if an error indicates the sandbox is already terminated/deleted.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isAlreadyClosedError(err) {
  const status = extractStatusCode(err);
  // A file or credential lookup failing is not a deletion receipt.
  return status === 404 || status === 410 || err?.name === "SandboxNotFoundError";
}

/**
 * Wraps any upstream SDK or runtime error in a secret-redacted `SandboxDriverError`.
 * Never attaches the raw upstream error as `cause` so raw headers/stacks cannot leak secrets.
 *
 * @param {unknown} err
 * @param {{
 *   provider: string,
 *   operation: string,
 *   secrets: Iterable<string>,
 *   defaultCode?: string,
 *   retryable?: boolean,
 *   details?: Record<string, unknown>
 * }} ctx
 * @returns {SandboxDriverError}
 */
export function sanitizeError(err, ctx) {
  if (isSandboxDriverError(err)) {
    const cleanMessage = redactSecrets(err.message, ctx.secrets);
    if (cleanMessage === err.message && !ctx.details) return err;
    return new SandboxDriverError(cleanMessage, {
      code: err.code,
      provider: err.provider ?? ctx.provider,
      retryable: err.retryable,
      statusCode: err.statusCode,
      details: ctx.details ? { ...(err.details ?? {}), ...ctx.details } : err.details,
    });
  }

  const statusCode = extractStatusCode(err);
  const rawName =
    err && typeof err === "object" && typeof /** @type {Record<string, unknown>} */ (err).name === "string"
      ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (err).name)
      : undefined;
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "Unknown sandbox provider error";

  let code = ctx.defaultCode ?? "PROVIDER_ERROR";
  let retryable = Boolean(ctx.retryable);

  if (rawName === "AbortError") {
    code = "ABORTED";
    retryable = false;
  } else if (rawName === "TimeoutError" || statusCode === 408 || statusCode === 504) {
    code = "TIMEOUT";
    retryable = true;
  } else if (rawName === "AuthenticationError" || statusCode === 401 || statusCode === 403) {
    code = "AUTH_ERROR";
    retryable = false;
  } else if (rawName === "RateLimitError" || statusCode === 429) {
    code = "RATE_LIMITED";
    retryable = true;
  } else if (statusCode !== null && statusCode >= 500) {
    retryable = true;
  }

  const redacted = redactSecrets(rawMessage, ctx.secrets);
  const message = `${ctx.provider} ${ctx.operation} failed: ${redacted}`;

  /** @type {Record<string, unknown>} */
  const details = { operation: ctx.operation };
  if (rawName) details.upstreamError = redactSecrets(rawName, ctx.secrets);
  if (ctx.details) Object.assign(details, ctx.details);

  return new SandboxDriverError(message, {
    code,
    provider: ctx.provider,
    retryable,
    statusCode,
    details,
  });
}

/**
 * Verifies that `workspaceRoot` and every relative path component in `segments`
 * contain no symlinks and have expected entry types.
 *
 * `inspect(absPath)` must return:
 *   `null` when path does not exist, or
 *   `{ type: 'file' | 'dir' | 'symlink' | 'other', size?: number }`.
 *
 * @param {{
 *   workspaceRoot: string,
 *   segments: string[],
 *   mode: 'read' | 'write',
 *   inspect: (absPath: string) => Promise<{ type: 'file' | 'dir' | 'symlink' | 'other', size?: number } | null>,
 *   cache?: Map<string, { type: 'file' | 'dir' | 'symlink' | 'other', size?: number } | null>,
 *   maxFileBytes?: number,
 *   provider: string
 * }} params
 */
export async function assertSafeWorkspacePath(params) {
  const { workspaceRoot, segments, mode, inspect, cache, maxFileBytes, provider } = params;

  /** @param {string} absPath */
  async function getEntry(absPath) {
    if (cache && cache.has(absPath)) return cache.get(absPath) ?? null;
    const entry = await inspect(absPath);
    if (cache) cache.set(absPath, entry);
    return entry;
  }

  // 1. Ensure workspace root itself still exists, is a directory, and is not a symlink.
  const rootEntry = await getEntry(workspaceRoot);
  if (!rootEntry) {
    throw new SandboxDriverError("Isolated workspace root does not exist", {
      code: "WORKSPACE_MISSING",
      provider,
    });
  }
  if (rootEntry.type === "symlink") {
    throw new SandboxDriverError("Workspace root must not be a symlink", {
      code: "SYMLINK_ESCAPE",
      provider,
    });
  }
  if (rootEntry.type !== "dir") {
    throw new SandboxDriverError("Workspace root must be a directory", {
      code: "INVALID_WORKSPACE",
      provider,
    });
  }

  // 2. Walk every segment strictly from workspaceRoot downward.
  let current = workspaceRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = `${current}/${segments[i]}`;
    const isLeaf = i === segments.length - 1;
    const entry = await getEntry(current);

    if (!entry) {
      if (mode === "read") {
        throw new SandboxDriverError(`File not found: '${segments.join("/")}'`, {
          code: "FILE_NOT_FOUND",
          provider,
        });
      }
      // For writes, once an ancestor directory does not exist, no deeper component can be a symlink.
      return;
    }

    if (entry.type === "symlink") {
      throw new SandboxDriverError(
        `Refusing symlink at '${segments.slice(0, i + 1).join("/")}'`,
        { code: "SYMLINK_ESCAPE", provider }
      );
    }

    if (!isLeaf) {
      if (entry.type !== "dir") {
        throw new SandboxDriverError(
          `Expected directory at '${segments.slice(0, i + 1).join("/")}'`,
          { code: "INVALID_PATH", provider }
        );
      }
      continue;
    }

    if (entry.type !== "file") {
      throw new SandboxDriverError(
        `Expected regular file at '${segments.join("/")}'`,
        { code: "NOT_A_FILE", provider }
      );
    }

    if (
      mode === "read" &&
      maxFileBytes !== undefined &&
      typeof entry.size === "number" &&
      entry.size > maxFileBytes
    ) {
      throw new SandboxDriverError(
        `File '${segments.join("/")}' exceeds maxFileBytes limit (${maxFileBytes})`,
        { code: "FILE_TOO_LARGE", provider }
      );
    }
  }
}

/**
 * Default sleep helper for bounded close retries.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Creates a safe, idempotent, retryable `close()` controller for a sandbox instance.
 *
 * - Coalesces concurrent `close()` calls onto one in-flight attempt.
 * - Retries transient teardown failures up to `retries` times with exponential backoff.
 * - Treats already-deleted / already-stopped (404/410) responses as closed.
 * - Leaves `closed = false` if all attempts fail so the caller can safely retry `close()`.
 *
 * @param {{
 *   provider: string,
 *   destroy: () => Promise<void>,
 *   secrets: Iterable<string>,
 *   retries: number,
 *   retryDelayMs: number,
 *   sleep?: (ms: number) => Promise<void>
 * }} opts
 */
export function createCloseController(opts) {
  const sleep = opts.sleep ?? defaultSleep;
  let closeRequested = false;
  let closed = false;
  /** @type {Promise<void> | null} */
  let inFlight = null;

  async function runClose() {
    let lastError;
    for (let attempt = 0; attempt <= opts.retries; attempt += 1) {
      try {
        await opts.destroy();
        closed = true;
        return;
      } catch (err) {
        if (isAlreadyClosedError(err)) {
          closed = true;
          return;
        }
        lastError = err;
        if (attempt < opts.retries) {
          const delay = opts.retryDelayMs * 2 ** attempt;
          await sleep(delay);
        }
      }
    }
    throw sanitizeError(lastError, {
      provider: opts.provider,
      operation: "close",
      secrets: opts.secrets,
      defaultCode: "CLOSE_FAILED",
      retryable: true,
      details: { attempts: opts.retries + 1 },
    });
  }

  return {
    isClosed() {
      return closed;
    },
    assertOpen() {
      if (closed || closeRequested || inFlight !== null) {
        throw new SandboxDriverError("Sandbox instance is closed", {
          code: "SANDBOX_CLOSED",
          provider: opts.provider,
        });
      }
    },
    async close() {
      closeRequested = true;
      if (closed) return;
      if (inFlight !== null) return inFlight;
      const promise = runClose();
      inFlight = promise;
      try {
        await promise;
      } finally {
        if (inFlight === promise) {
          inFlight = null;
        }
      }
    },
  };
}
