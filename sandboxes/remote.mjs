/**
 * Shared plumbing for the zero-dependency REST drivers (daytona, fly, modal).
 *
 * A provider supplies `allocate`, `exec`, `destroy` and `list`; this module turns
 * them into the full sandbox contract. Every guest operation is a fixed POSIX
 * `sh` script whose inputs arrive as positional parameters or stdin, so caller
 * data is never parsed as shell source. Guest images need `sh`, `base64`,
 * `find`, `mktemp`, `tail`, `tr` and `wc` (coreutils or busybox).
 */

import path from "node:path";
import {
  SandboxDriverError,
  assertBoundedInteger,
  assertHttpBaseUrl,
  assertOptionalSignal,
  createCloseController,
  extractStatusCode,
  isPlainObject,
  redactSecrets,
  resolveWorkspacePath,
  sanitizeError,
  throwIfAborted,
  truncateUtf8Tail,
  validateRunId,
  validateRunInput,
  validateWriteFiles,
} from "./common.mjs";

const SETUP_TIMEOUT_MS = 30_000;
const FILE_TIMEOUT_MS = 60_000;
/** Extra client-side wait, so the provider's own timeout normally fires first. */
const TIMEOUT_GRACE_MS = 15_000;
const WRITE_PIECE_BYTES = 128 * 1024;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// ---------------------------------------------------------------- validation

export function configError(message, provider) {
  return new SandboxDriverError(message, { code: "INVALID_CONFIG", provider });
}

/** `https:` anywhere, `http:` only to loopback: credentials travel on every request. */
export function assertSecureBaseUrl(value, name, provider) {
  const href = assertHttpBaseUrl(value, name, provider);
  const { protocol, hostname } = new URL(href);
  if (protocol !== "https:" && !LOOPBACK_HOSTS.has(hostname)) {
    throw new SandboxDriverError(`${name} must use https: (http: is allowed only for loopback hosts)`, {
      code: "INVALID_CREDENTIALS",
      provider,
    });
  }
  return href;
}

/** Image references end up in provider configs (and a Dockerfile), so keep them to one plain token. */
export function assertImage(value, provider) {
  if (typeof value !== "string" || value.length > 512 || !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(value)) {
    throw configError("image must be a container image reference", provider);
  }
  return value;
}

export function resolveFunction(value, fallback, name, provider) {
  const fn = value ?? fallback;
  if (typeof fn !== "function") throw configError(`${name} must be a function`, provider);
  return fn;
}

export const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function shellQuote(arg) {
  return "'" + String(arg).replaceAll("'", "'\\''") + "'";
}

export function policyError(message, provider) {
  return new SandboxDriverError(message, { code: "POLICY_NOT_ENFORCED", provider });
}

export function protocolError(message, provider) {
  return new SandboxDriverError(message, { code: "PROTOCOL_ERROR", provider });
}

/** Provider IDs are interpolated into URLs, so accept only plain tokens. */
export function assertProviderId(value, provider) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(value)) {
    throw protocolError(`${provider} response is missing a valid sandbox id`, provider);
  }
  return value;
}

// ---------------------------------------------------------------------- HTTP

async function readBounded(response, maxBytes, provider) {
  if (!response.body) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  // Leaving the loop early cancels the stream.
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new SandboxDriverError(`${provider} response exceeds ${maxBytes} bytes`, {
        code: "RESPONSE_TOO_LARGE",
        provider,
      });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * @param {{ provider: string, fetch: typeof globalThis.fetch, headers: Record<string, string>, secrets: Iterable<string>, maxResponseBytes: number }} config
 */
export function createHttpClient({ provider, fetch: fetchImpl, headers, secrets, maxResponseBytes }) {
  /** Resolves to parsed JSON, or to a Buffer with `as: "buffer"`. Rejects on any non-2xx status. */
  return async function request(
    method,
    url,
    { body, rawBody, signal, timeoutMs = 30_000, as = "json", maxBytes = maxResponseBytes } = {}
  ) {
    const operation = `${method} ${new URL(url).pathname}`;
    throwIfAborted(signal, provider, operation);
    const controller = new AbortController();
    let timer;
    let onAbort;
    // Raced as well as signalled, so a transport that ignores the signal still cannot hang us.
    const interrupted = new Promise((_, reject) => {
      const stop = (code, message) => {
        reject(new SandboxDriverError(message, { code, provider, retryable: code === "TIMEOUT" }));
        controller.abort();
      };
      timer = setTimeout(() => stop("TIMEOUT", `${operation} timed out after ${timeoutMs}ms`), timeoutMs);
      onAbort = () => stop("ABORTED", `Operation '${operation}' was aborted`);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    const exchange = async () => {
      const response = await fetchImpl(url, {
        method,
        headers: {
          Accept: as === "json" ? "application/json" : "application/octet-stream",
          ...(rawBody !== undefined ? { "Content-Type": "application/octet-stream" } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
        redirect: "error",
        signal: controller.signal,
      });
      const raw = await readBounded(response, response.ok ? maxBytes : maxResponseBytes, provider);
      if (response.ok && as === "buffer") return raw;

      const text = raw.toString("utf8").trim();
      let json = null;
      let malformed = false;
      try {
        if (text) json = JSON.parse(text);
      } catch {
        malformed = true;
      }
      if (!response.ok) {
        const reason = [json?.status, json?.error, json?.message, json?.code].filter((v) => typeof v === "string");
        // Redact before slicing: a cut-off secret would no longer match.
        const detail = redactSecrets(reason.join(": "), secrets).slice(0, 300);
        const err = new Error(`${operation} returned HTTP ${response.status}${detail ? ` (${detail})` : ""}`);
        err.status = response.status;
        err.apiStatus = typeof json?.status === "string" ? json.status : undefined;
        throw err;
      }
      if (malformed) throw protocolError(`${operation} did not return JSON`, provider);
      return json;
    };

    try {
      return await Promise.race([exchange(), interrupted]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
}

// ------------------------------------------------------------- guest scripts

const EXIT = Object.freeze({
  91: ["WORKSPACE_MISSING", "Isolated workspace root is missing or is not a plain directory"],
  92: ["SYMLINK_ESCAPE", "Refusing to follow a symlink inside the workspace"],
  93: ["INVALID_PATH", "A parent of the path is not a directory"],
  94: ["FILE_NOT_FOUND", "File not found"],
  95: ["NOT_A_FILE", "Expected a regular file"],
  96: ["FILE_TOO_LARGE", "File exceeds the maxFileBytes limit"],
});

/** Sets `p` to the absolute path of `rel`, refusing symlinks in every component. */
const GUARD = `
exec 2>/dev/null
root=$1
guard() {
  [ -d "$root" ] && [ ! -L "$root" ] || exit 91
  p=$root
  rest=$rel
  while [ -n "$rest" ]; do
    seg=\${rest%%/*}
    case $rest in */*) rest=\${rest#*/} ;; *) rest= ;; esac
    p=$p/$seg
    if [ -L "$p" ]; then exit 92; fi
    if [ -n "$rest" ] && [ -e "$p" ] && [ ! -d "$p" ]; then exit 93; fi
  done
}
writable() {
  guard
  if [ -e "$p" ] && [ ! -f "$p" ]; then exit 95; fi
  mkdir -p "\${p%/*}" || exit 97
}
`;

const PREPARE_SCRIPT = `mkdir -p "$1" && [ -d "$1" ] && [ ! -L "$1" ]`;

/** $1 root, $2.. relative paths. */
const PREPARE_WRITE_SCRIPT = `${GUARD}
shift
for rel do writable; done
exit 0`;

/** $1 root; stdin holds line pairs: "c <path>" (create) or "a <path>" (append), then base64. */
const WRITE_SCRIPT = `${GUARD}
while IFS= read -r head; do
  IFS= read -r data || exit 97
  rel=\${head#? }
  writable
  case $head in
    c*) printf %s "$data" | base64 -d >"$p" || exit 97 ;;
    *) printf %s "$data" | base64 -d >>"$p" || exit 97 ;;
  esac
done
exit 0`;

/** $1 root, $2 relative path, $3 byte limit. */
const CHECK_READ_SCRIPT = `${GUARD}
rel=$2
guard
[ -e "$p" ] || exit 94
[ -f "$p" ] || exit 95
size=$(($(wc -c <"$p")))
[ "$size" -le "$3" ] || exit 96
`;

const READ_SCRIPT = `${CHECK_READ_SCRIPT}
echo "$size"
base64 <"$p" | tr -d '\\n'
exit 0`;

const DELETE_SCRIPT = `${GUARD}
rel=$2
guard
if [ -d "$p" ]; then exit 95; fi
rm -f -- "$p"`;

const LIST_SCRIPT = `${GUARD}
rel=
guard
cd "$root" && find . -type f`;

/**
 * $1 per-stream byte cap, $2 working directory, $3.. argv.
 *
 * Streams go to files first: output stays bounded on the wire, stdout and
 * stderr stay separate on providers that merge them, and a daemon that keeps
 * the streams open cannot hang the call. `exec` skips shell builtins.
 */
const RUN_SCRIPT = `
cap=$1
cd "$2" || exit 125
shift 2
d=$(mktemp -d) || exit 125
(exec "$@") >"$d/o" 2>"$d/e" </dev/null
c=$?
echo "ONEG1 $c $(($(wc -c <"$d/o"))) $(($(wc -c <"$d/e")))"
tail -c "$cap" "$d/o" | base64 | tr -d '\\n'
echo
tail -c "$cap" "$d/e" | base64 | tr -d '\\n'
echo
rm -rf "$d"
exit 0`;

const RUN_FRAME = /(?:^|\n)ONEG1 (\d+) (\d+) (\d+)\n([A-Za-z0-9+/=]*)(?:\n([A-Za-z0-9+/=]*))?\s*$/;

const script = (source, ...args) => ["/bin/sh", "-c", source, "oneg", ...args.map(String)];

/**
 * Decodes the tail the guest kept of a `total`-byte stream. The guest already
 * dropped the start, so the truncation header has to count from `total`.
 */
function decodeStream(encoded, total, maxBytes) {
  const kept = Buffer.from(encoded ?? "", "base64");
  if (total <= kept.length) return truncateUtf8Tail(kept.toString("utf8"), maxBytes);
  const header = (dropped) => `[...truncated ${dropped} bytes]\n`;
  const budget = maxBytes - header(total).length;
  let start = Math.max(0, kept.length - (budget > 0 ? budget : maxBytes));
  while (start < kept.length && (kept[start] & 0xc0) === 0x80) start += 1;
  const text = (budget > 0 ? header(total - (kept.length - start)) : "") + kept.subarray(start).toString("utf8");
  // Bytes that are not UTF-8 grow when replaced, so re-check the bound.
  return Buffer.byteLength(text) <= maxBytes ? text : truncateUtf8Tail(text, maxBytes);
}

/** Splits files into base64 stdin payloads of bounded size. */
function* writePayloads(entries) {
  let lines = [];
  let size = 0;
  for (const { relPath, content } of entries) {
    const bytes = Buffer.from(content, "utf8");
    let offset = 0;
    do {
      const piece = bytes.subarray(offset, offset + WRITE_PIECE_BYTES);
      if (size > 0 && size + piece.length > WRITE_PIECE_BYTES) {
        yield lines.join("");
        lines = [];
        size = 0;
      }
      lines.push(`${offset === 0 ? "c" : "a"} ${relPath}\n${piece.toString("base64")}\n`);
      size += piece.length + relPath.length;
      offset += WRITE_PIECE_BYTES;
    } while (offset < bytes.length);
  }
  if (lines.length > 0) yield lines.join("");
}

/** Splits paths so that no single guest command line gets near the kernel's 128 KiB argument limit. */
function* pathBatches(entries, maxBytes = 48 * 1024) {
  let batch = [];
  let size = 0;
  for (const { relPath } of entries) {
    const bytes = Buffer.byteLength(relPath);
    if (batch.length > 0 && size + bytes > maxBytes) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(relPath);
    size += bytes;
  }
  if (batch.length > 0) yield batch;
}

async function forEachLimited(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  const results = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

/** Largest response any bounded guest operation can legitimately produce. */
export function maxResponseBytes(limits) {
  return Math.ceil((Math.max(2 * limits.maxOutputBytes, limits.maxFileBytes) * 4) / 3) + 256 * 1024;
}

// -------------------------------------------------------------------- driver

/**
 * @param {{
 *   provider: string,
 *   limits: ReturnType<import("./common.mjs").resolveLimits>,
 *   secrets: Set<string>,
 *   sleep: (ms: number) => Promise<void>,
 *   workspaceBaseDir: string,
 *   allocate(input: { runId: string, timeoutMs: number, signal?: AbortSignal }): Promise<{ id: string, [key: string]: any }>,
 *   waitUntilReady?(sandbox: any, signal?: AbortSignal): Promise<void>,
 *   exec(sandbox: any, argv: string[], options: { stdin?: string, timeoutMs: number, clientTimeoutMs: number, signal?: AbortSignal }): Promise<{ exitCode: unknown, stdout: unknown }>,
 *   destroy(id: string): Promise<void>,
 *   list(filter: { runId?: string }): Promise<Array<{ id: string, runId?: string, state?: string, createdAt?: string }>>,
 *   upload?(sandbox: any, absPath: string, content: Buffer): Promise<void>,
 *   download?(sandbox: any, absPath: string, maxBytes: number): Promise<Buffer>
 * }} provider
 */
export function createRemoteDriver(provider) {
  const { provider: id, limits, secrets, sleep, workspaceBaseDir } = provider;

  /** Runs `fn`, turning anything it throws into a redacted SandboxDriverError. */
  async function guarded(operation, defaultCode, fn) {
    try {
      return await fn();
    } catch (err) {
      throw sanitizeError(err, { provider: id, operation, secrets, defaultCode });
    }
  }

  async function exec(sandbox, argv, { timeoutMs = FILE_TIMEOUT_MS, stdin, signal } = {}) {
    const res = await provider.exec(sandbox, argv, {
      stdin,
      timeoutMs,
      clientTimeoutMs: timeoutMs + TIMEOUT_GRACE_MS,
      signal,
    });
    if (!Number.isInteger(res?.exitCode)) throw protocolError("Command response is missing an integer exit code", id);
    return { exitCode: res.exitCode, stdout: typeof res.stdout === "string" ? res.stdout : "" };
  }

  async function execFile(sandbox, argv, failure, options) {
    const res = await exec(sandbox, argv, options);
    if (res.exitCode === 0) return res.stdout;
    const [code, message] = EXIT[res.exitCode] ?? [failure, `Guest file command exited with ${res.exitCode}`];
    throw new SandboxDriverError(message, { code, provider: id });
  }

  function createInstance(sandbox, workspaceRoot, closer) {
    return Object.freeze({
      id: sandbox.id,

      async writeFiles(files) {
        closer.assertOpen();
        const entries = validateWriteFiles(files, workspaceRoot, limits, id);
        await guarded("writeFiles", "WRITE_FAILED", async () => {
          if (!provider.upload) {
            for (const stdin of writePayloads(entries)) {
              await execFile(sandbox, script(WRITE_SCRIPT, workspaceRoot), "WRITE_FAILED", { stdin });
            }
            return;
          }
          for (const batch of pathBatches(entries)) {
            await execFile(sandbox, script(PREPARE_WRITE_SCRIPT, workspaceRoot, ...batch), "WRITE_FAILED");
          }
          await forEachLimited(entries, 8, (entry) =>
            provider.upload(sandbox, entry.absPath, Buffer.from(entry.content, "utf8"))
          );
        });
      },

      async readFile(relPath) {
        closer.assertOpen();
        const { absPath } = resolveWorkspacePath(relPath, workspaceRoot, id);
        return guarded("readFile", "READ_FAILED", async () => {
          const args = [workspaceRoot, relPath, limits.maxFileBytes];
          if (provider.download) {
            await execFile(sandbox, script(`${CHECK_READ_SCRIPT}exit 0`, ...args), "READ_FAILED");
            return (await provider.download(sandbox, absPath, limits.maxFileBytes)).toString("utf8");
          }
          const out = await execFile(sandbox, script(READ_SCRIPT, ...args), "READ_FAILED");
          const split = out.indexOf("\n");
          const content = Buffer.from(out.slice(split + 1), "base64");
          if (split < 1 || content.length !== Number(out.slice(0, split))) {
            throw protocolError("readFile returned incomplete content", id);
          }
          return content.toString("utf8");
        });
      },

      async deleteFile(relPath) {
        closer.assertOpen();
        resolveWorkspacePath(relPath, workspaceRoot, id);
        await guarded("deleteFile", "DELETE_FAILED", () =>
          execFile(sandbox, script(DELETE_SCRIPT, workspaceRoot, relPath), "DELETE_FAILED")
        );
      },

      async listFiles() {
        closer.assertOpen();
        return guarded("listFiles", "LIST_FAILED", async () => {
          const out = await execFile(sandbox, script(LIST_SCRIPT, workspaceRoot), "LIST_FAILED");
          return out
            .split("\n")
            .filter((line) => line.startsWith("./"))
            .map((line) => line.slice(2))
            .sort();
        });
      },

      async run(input) {
        closer.assertOpen();
        const { cmd, args, timeoutMs, signal, onStdout, onStderr } = validateRunInput(input, limits, id);
        throwIfAborted(signal, id, "run");
        return guarded("run", "RUN_FAILED", async () => {
          const startedAt = Date.now();
          // Never retried: a command that may have run must not run twice.
          const res = await exec(
            sandbox,
            script(RUN_SCRIPT, limits.maxOutputBytes, workspaceRoot, cmd, ...args),
            { timeoutMs, signal }
          );
          const frame = RUN_FRAME.exec(res.stdout);
          if (!frame) {
            if (Date.now() - startedAt >= timeoutMs) {
              throw new SandboxDriverError(`Command timed out after ${timeoutMs}ms`, { code: "TIMEOUT", provider: id });
            }
            throw new SandboxDriverError(
              `Command could not be run in the guest (exit ${res.exitCode}); the image needs sh and coreutils`,
              { code: "RUN_FAILED", provider: id }
            );
          }
          const stdout = decodeStream(frame[4], Number(frame[2]), limits.maxOutputBytes);
          const stderr = decodeStream(frame[5], Number(frame[3]), limits.maxOutputBytes);
          if (stdout && onStdout) try { onStdout(stdout); } catch {}
          if (stderr && onStderr) try { onStderr(stderr); } catch {}
          return { exitCode: Number(frame[1]), stdout, stderr };
        });
      },

      async close() {
        return closer.close();
      },
    });
  }

  async function destroyIfPresent(sandboxId) {
    try {
      await provider.destroy(sandboxId);
    } catch (err) {
      const status = extractStatusCode(err);
      if (status !== 404 && status !== 410) throw err;
    }
  }

  async function listActive(filter = {}) {
    const runId = filter?.runId === undefined ? undefined : validateRunId(filter.runId, id);
    const rows = await guarded("listActive", "LIST_FAILED", () => provider.list({ runId }));
    return rows.filter((row) => runId === undefined || row.runId === runId);
  }

  return Object.freeze({
    id,

    async create(params) {
      if (!isPlainObject(params)) {
        throw new SandboxDriverError("create() requires { runId, timeoutMs?, signal? }", {
          code: "INVALID_ARGUMENT",
          provider: id,
        });
      }
      const runId = validateRunId(params.runId, id);
      const timeoutMs =
        params.timeoutMs !== undefined
          ? assertBoundedInteger(params.timeoutMs, "timeoutMs", 1_000, limits.maxTimeoutMs, id)
          : limits.defaultTimeoutMs;
      const signal = assertOptionalSignal(params.signal, id);
      throwIfAborted(signal, id, "create");

      const sandbox = await guarded("create", "CREATE_FAILED", () => provider.allocate({ runId, timeoutMs, signal }));
      const closer = createCloseController({
        provider: id,
        secrets,
        retries: limits.closeRetries,
        retryDelayMs: limits.closeRetryDelayMs,
        sleep,
        destroy: () => provider.destroy(sandbox.id),
      });
      const workspaceRoot = path.posix.join(workspaceBaseDir, runId);

      try {
        params.onAllocated?.(sandbox.id);
        // Checked only now, so that a sandbox violating the policy is destroyed below.
        sandbox.verify?.();
        await provider.waitUntilReady?.(sandbox, signal);
        const prepared = await exec(sandbox, script(PREPARE_SCRIPT, workspaceRoot), {
          timeoutMs: SETUP_TIMEOUT_MS,
          signal,
        });
        if (prepared.exitCode !== 0) {
          throw new SandboxDriverError("Failed to prepare the isolated workspace directory", {
            code: "INVALID_WORKSPACE",
            provider: id,
          });
        }
      } catch (err) {
        let cleanupFailed = false;
        try {
          await closer.close();
        } catch {
          cleanupFailed = true;
        }
        throw sanitizeError(err, {
          provider: id,
          operation: "setup",
          secrets,
          defaultCode: "SETUP_FAILED",
          details: { cleanupFailed, sandboxId: sandbox.id },
        });
      }
      return createInstance(sandbox, workspaceRoot, closer);
    },

    listActive,

    /** Destroys sandboxes that carry a run ID and are older than `maxAgeMs` (0 = any age). */
    async sweepOrphans({ maxAgeMs = 3_600_000, runId } = {}) {
      assertBoundedInteger(maxAgeMs, "maxAgeMs", 0, Number.MAX_SAFE_INTEGER, id);
      const cutoff = Date.now() - maxAgeMs;
      const deleted = [];
      const failed = [];
      for (const row of await listActive({ runId })) {
        if (!row.runId) continue;
        // An unknown age compares false, so such a sandbox is kept unless every age is wanted.
        if (maxAgeMs > 0 && !(Date.parse(row.createdAt ?? "") <= cutoff)) continue;
        try {
          await destroyIfPresent(row.id);
          deleted.push(row.id);
        } catch {
          failed.push(row.id);
        }
      }
      return { deleted, failed };
    },
  });
}

/** Polls `getState` until it returns true; `getState` throws on a terminal state. */
export async function pollUntil(getState, { provider, signal, sleep, timeoutMs, intervalMs }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    throwIfAborted(signal, provider, "create");
    if (await getState()) return;
    if (Date.now() >= deadline) {
      throw new SandboxDriverError(`Sandbox did not become ready within ${timeoutMs}ms`, {
        code: "TIMEOUT",
        provider,
        retryable: true,
      });
    }
    await sleep(intervalMs);
  }
}
