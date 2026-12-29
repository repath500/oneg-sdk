import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { exportUnifiedDiff } from "./host/git.mjs";
import { scanDisk } from "./host/sandbox-workspace.mjs";
import { digest, isSnapshotPath } from "./host/workspace.mjs";
import { oneg } from "./oneg.mjs";
import { isPlainObject } from "./sandboxes/common.mjs";
import { createSandboxDriver, parseSandboxShorthand } from "./sandboxes/index.mjs";

const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build"]);
const MAX_DIR_FILES = 500;
const MAX_DIR_TOTAL_BYTES = 4 * 1024 * 1024; // 4 MiB
const MAX_SINGLE_FILE_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_SESSION_TIMEOUT_MS = 600_000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const AUTO_SANDBOX_ORDER = ["boat", "vercel", "e2b", "daytona", "fly", "modal", "docker"];
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Structured error thrown by createSandboxSession and session methods.
 */
export class SandboxSessionError extends Error {
  /**
   * @param {string} message
   * @param {{
   *   code?: string,
   *   provider?: string,
   *   exitCode?: number,
   *   stdout?: string,
   *   stderr?: string,
   *   cause?: unknown
   * }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SandboxSessionError";
    this.code =
      typeof options.code === "string" && options.code.length > 0
        ? options.code
        : "SANDBOX_SESSION_ERROR";
    this.provider = options.provider;
    if (options.exitCode !== undefined) this.exitCode = options.exitCode;
    if (options.stdout !== undefined) this.stdout = options.stdout;
    if (options.stderr !== undefined) this.stderr = options.stderr;
  }
}

function assertSafeRelativePath(relPath, provider) {
  if (
    typeof relPath !== "string" ||
    relPath.length === 0 ||
    !relPath.isWellFormed() ||
    Buffer.byteLength(relPath, "utf8") > 1024 ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    relPath.includes("\\") ||
    CONTROL_CHARS.test(relPath)
  ) {
    throw new SandboxSessionError(`Invalid relative path: '${String(relPath)}'`, {
      code: "INVALID_PATH",
      provider,
    });
  }
  const parts = relPath.split("/");
  for (const part of parts) {
    if (part.length === 0 || part === "." || part === ".." || part.toLowerCase() === ".git") {
      throw new SandboxSessionError(`Unsafe relative path: '${relPath}'`, {
        code: "INVALID_PATH",
        provider,
      });
    }
  }
  return relPath;
}

function splitCommandString(input, provider) {
  if (typeof input !== "string" || !input.trim()) {
    throw new SandboxSessionError("Command string must be non-empty", {
      code: "INVALID_COMMAND",
      provider,
    });
  }
  const out = [];
  let cur = "";
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        cur += input[++i];
      } else {
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (ch === "\\" && i + 1 < input.length) {
      cur += input[++i];
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken || cur.length > 0) {
        out.push(cur);
        cur = "";
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }

  if (quote !== null) {
    throw new SandboxSessionError("Unclosed quote in command string", {
      code: "INVALID_COMMAND",
      provider,
    });
  }
  if (hasToken || cur.length > 0) {
    out.push(cur);
  }
  if (out.length === 0 || !out[0]) {
    throw new SandboxSessionError("Command string must specify an executable", {
      code: "INVALID_COMMAND",
      provider,
    });
  }
  return { cmd: out[0], args: out.slice(1) };
}

function normalizeCommand(command, provider) {
  if (typeof command === "string") {
    return splitCommandString(command, provider);
  }
  if (Array.isArray(command)) {
    if (command.length === 0 || typeof command[0] !== "string" || !command[0].trim()) {
      throw new SandboxSessionError("Command array must start with a non-empty executable string", {
        code: "INVALID_COMMAND",
        provider,
      });
    }
    const args = command.slice(1).map((a) => {
      if (typeof a !== "string") {
        throw new SandboxSessionError("Command arguments must be strings", {
          code: "INVALID_COMMAND",
          provider,
        });
      }
      return a;
    });
    return { cmd: command[0], args };
  }
  if (isPlainObject(command)) {
    if (typeof command.cmd !== "string" || !command.cmd.trim()) {
      throw new SandboxSessionError("Command object requires a non-empty cmd string", {
        code: "INVALID_COMMAND",
        provider,
      });
    }
    const rawArgs = command.args ?? [];
    if (!Array.isArray(rawArgs) || rawArgs.some((a) => typeof a !== "string")) {
      throw new SandboxSessionError("Command object args must be an array of strings", {
        code: "INVALID_COMMAND",
        provider,
      });
    }
    return { cmd: command.cmd, args: [...rawArgs] };
  }
  throw new SandboxSessionError("Command must be a string, string[], or { cmd, args? }", {
    code: "INVALID_COMMAND",
    provider,
  });
}

function readDirectoryFiles(dirPath) {
  const root = path.resolve(dirPath);
  const files = {};
  let count = 0;
  let totalBytes = 0;

  function walk(absDir, relPrefix) {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (count >= MAX_DIR_FILES) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(
          path.join(absDir, entry.name),
          relPrefix ? `${relPrefix}/${entry.name}` : entry.name
        );
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const abs = path.join(absDir, entry.name);
      const st = statSync(abs);
      if (st.size > MAX_SINGLE_FILE_BYTES || totalBytes + st.size > MAX_DIR_TOTAL_BYTES) continue;
      const buf = readFileSync(abs);
      if (buf.includes(0)) continue;
      let text;
      try {
        text = utf8Decoder.decode(buf);
      } catch {
        continue;
      }
      if (!text.isWellFormed()) continue;
      files[rel] = text;
      count += 1;
      totalBytes += st.size;
    }
  }

  walk(root, "");
  return files;
}

function defaultResolveSandbox(sandboxInput, { tier: tierInput, spec: specInput, env = process.env } = {}) {
  if (typeof sandboxInput?.create === "function") return sandboxInput;

  let parsed;
  if (sandboxInput === undefined || sandboxInput === null) {
    parsed = { id: "auto" };
  } else if (typeof sandboxInput === "string") {
    const trimmed = sandboxInput.trim();
    if (!trimmed || trimmed === "auto" || trimmed.startsWith("auto:")) {
      const [, rawTier] = trimmed.split(":");
      parsed = { id: "auto", ...(rawTier ? { tier: rawTier } : {}) };
    } else {
      const sh = parseSandboxShorthand(trimmed);
      parsed = { id: sh.id, ...(sh.tier ? { tier: sh.tier } : {}) };
    }
  } else if (isPlainObject(sandboxInput)) {
    parsed = { ...sandboxInput };
  } else {
    throw new SandboxSessionError("sandbox must be a SandboxDriver, shorthand string, or config object", {
      code: "INVALID_SANDBOX",
    });
  }

  let id = parsed.id;
  const tier = tierInput ?? parsed.tier;
  const spec = specInput ?? parsed.spec;

  if (!id || id === "auto") {
    id =
      AUTO_SANDBOX_ORDER.find((candidate) => {
        if (candidate === "boat") return Boolean(env?.BOAT_API_KEY?.trim());
        if (candidate === "vercel") {
          return Boolean((env?.VERCEL_TOKEN || env?.VERCEL_OIDC_TOKEN)?.trim() && env?.VERCEL_PROJECT_ID?.trim());
        }
        if (candidate === "e2b") return Boolean(env?.E2B_API_KEY?.trim());
        if (candidate === "daytona") return Boolean(env?.DAYTONA_API_KEY?.trim());
        if (candidate === "fly") return Boolean(env?.FLY_API_TOKEN?.trim() && env?.FLY_APP_NAME?.trim());
        if (candidate === "modal") {
          return Boolean(
            env?.MODAL_TOKEN_ID?.trim() &&
              env?.MODAL_TOKEN_SECRET?.trim() &&
              env?.MODAL_BASE_URL?.trim()
          );
        }
        if (candidate === "docker") return true;
        return false;
      }) ?? "docker";
  }

  const base = { ...parsed, id };
  if (!base.credentials) {
    if (id === "boat") {
      const apiKey = env?.BOAT_API_KEY?.trim();
      if (!apiKey) throw new SandboxSessionError("Missing BOAT_API_KEY in environment", { code: "MISSING_CREDENTIALS", provider: id });
      base.credentials = { apiKey, ...(env?.BOAT_BASE_URL ? { baseUrl: env.BOAT_BASE_URL.trim() } : {}) };
    } else if (id === "vercel") {
      const token = (env?.VERCEL_TOKEN || env?.VERCEL_OIDC_TOKEN)?.trim();
      const projectId = env?.VERCEL_PROJECT_ID?.trim();
      const teamId = env?.VERCEL_TEAM_ID?.trim();
      if (!token || !projectId) {
        throw new SandboxSessionError("Missing VERCEL_TOKEN/VERCEL_OIDC_TOKEN and VERCEL_PROJECT_ID in environment", {
          code: "MISSING_CREDENTIALS",
          provider: id,
        });
      }
      base.credentials = { token, projectId, ...(teamId ? { teamId } : {}) };
    } else if (id === "e2b") {
      const apiKey = env?.E2B_API_KEY?.trim();
      if (!apiKey) throw new SandboxSessionError("Missing E2B_API_KEY in environment", { code: "MISSING_CREDENTIALS", provider: id });
      base.credentials = { apiKey };
    } else if (id === "daytona") {
      const apiKey = env?.DAYTONA_API_KEY?.trim();
      if (!apiKey) throw new SandboxSessionError("Missing DAYTONA_API_KEY in environment", { code: "MISSING_CREDENTIALS", provider: id });
      base.credentials = { apiKey, ...(env?.DAYTONA_BASE_URL ? { baseUrl: env.DAYTONA_BASE_URL.trim() } : {}) };
    } else if (id === "fly") {
      const apiToken = env?.FLY_API_TOKEN?.trim();
      const appName = env?.FLY_APP_NAME?.trim();
      if (!apiToken || !appName) {
        throw new SandboxSessionError("Missing FLY_API_TOKEN and FLY_APP_NAME in environment", {
          code: "MISSING_CREDENTIALS",
          provider: id,
        });
      }
      base.credentials = { apiToken, appName, ...(env?.FLY_BASE_URL ? { baseUrl: env.FLY_BASE_URL.trim() } : {}) };
    } else if (id === "modal") {
      const tokenId = env?.MODAL_TOKEN_ID?.trim();
      const tokenSecret = env?.MODAL_TOKEN_SECRET?.trim();
      const baseUrl = env?.MODAL_BASE_URL?.trim();
      if (!tokenId || !tokenSecret || !baseUrl) {
        throw new SandboxSessionError("Missing MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, and MODAL_BASE_URL in environment", {
          code: "MISSING_CREDENTIALS",
          provider: id,
        });
      }
      base.credentials = { tokenId, tokenSecret, baseUrl };
    }
  }

  return createSandboxDriver({
    ...base,
    ...(tier !== undefined ? { tier } : {}),
    ...(spec !== undefined ? { spec } : {}),
  });
}

function splitLinesPreserveNewline(text) {
  if (!text) return [];
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/**
 * Losslessly applies a unified diff (as produced by `exportUnifiedDiff`) to a
 * UTF-8 file map, supporting edits, created files, deleted files, empty files,
 * and missing trailing newlines.
 */
function applyUnifiedDiff(baseFiles, patch) {
  const next = { ...baseFiles };
  if (typeof patch !== "string" || patch.length === 0) return next;

  const rawLines = patch.split("\n");
  // Drop single trailing empty element produced by final '\n'.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  let i = 0;
  while (i < rawLines.length) {
    let oldPath = null;
    let newPath = null;
    let isNew = false;
    let isDeleted = false;

    if (rawLines[i].startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(rawLines[i]);
      if (match) {
        oldPath = match[1];
        newPath = match[2];
      }
      i += 1;
    }

    // Consume metadata headers until hunk or next diff section.
    while (
      i < rawLines.length &&
      !rawLines[i].startsWith("@@ ") &&
      !rawLines[i].startsWith("diff --git ")
    ) {
      const line = rawLines[i];
      if (line.startsWith("new file mode ")) {
        isNew = true;
      } else if (line.startsWith("deleted file mode ")) {
        isDeleted = true;
      } else if (line.startsWith("--- ")) {
        const p = line.slice(4);
        if (p === "/dev/null") isNew = true;
        else if (p.startsWith("a/")) oldPath = p.slice(2);
        else oldPath = p;
      } else if (line.startsWith("+++ ")) {
        const p = line.slice(4);
        if (p === "/dev/null") isDeleted = true;
        else if (p.startsWith("b/")) newPath = p.slice(2);
        else newPath = p;
      }
      i += 1;
    }

    const filePath = isDeleted ? (oldPath ?? newPath) : (newPath ?? oldPath);

    // Collect hunks belonging to this file.
    const hunks = [];
    while (i < rawLines.length && rawLines[i].startsWith("@@ ")) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(rawLines[i]);
      if (!header) {
        i += 1;
        break;
      }
      const oldStart = Number(header[1]);
      const oldCount = header[2] !== undefined ? Number(header[2]) : 1;
      const newStart = Number(header[3]);
      const newCount = header[4] !== undefined ? Number(header[4]) : 1;
      i += 1;

      const ops = [];
      let remOld = oldCount;
      let remNew = newCount;
      while (i < rawLines.length && (remOld > 0 || remNew > 0)) {
        const line = rawLines[i];
        if (line.startsWith("diff --git ") || line.startsWith("@@ ")) break;
        const prefix = line[0];
        if (prefix === " " || prefix === "-" || prefix === "+") {
          let content = line.slice(1) + "\n";
          i += 1;
          if (i < rawLines.length && rawLines[i] === "\\ No newline at end of file") {
            content = content.slice(0, -1);
            i += 1;
          }
          ops.push({ type: prefix, content });
          if (prefix === " ") {
            remOld -= 1;
            remNew -= 1;
          } else if (prefix === "-") {
            remOld -= 1;
          } else {
            remNew -= 1;
          }
        } else if (line === "\\ No newline at end of file") {
          i += 1;
        } else {
          break;
        }
      }
      hunks.push({ oldStart, oldCount, newStart, newCount, ops });
    }

    if (!filePath) continue;

    if (isDeleted) {
      delete next[filePath];
      continue;
    }
    if (isNew && hunks.length === 0) {
      next[filePath] = "";
      continue;
    }

    const oldLines = isNew ? [] : splitLinesPreserveNewline(next[filePath] ?? "");
    const outLines = [];
    let oldIdx = 0;

    for (const hunk of hunks) {
      const targetOldIdx = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
      while (oldIdx < targetOldIdx && oldIdx < oldLines.length) {
        outLines.push(oldLines[oldIdx++]);
      }
      for (const op of hunk.ops) {
        if (op.type === " ") {
          outLines.push(op.content);
          oldIdx += 1;
        } else if (op.type === "-") {
          oldIdx += 1;
        } else if (op.type === "+") {
          outLines.push(op.content);
        }
      }
    }
    while (oldIdx < oldLines.length) {
      outLines.push(oldLines[oldIdx++]);
    }
    next[filePath] = outLines.join("");
  }

  return next;
}

function resolveSafeApplyPath(realRoot, relPath, provider) {
  assertSafeRelativePath(relPath, provider);
  const absTarget = path.resolve(realRoot, relPath);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (!absTarget.startsWith(rootPrefix)) {
    throw new SandboxSessionError(`Path traversal rejected: '${relPath}'`, {
      code: "PATH_TRAVERSAL",
      provider,
    });
  }

  // Inspect every existing segment along the path to block symlink escapes.
  const segments = relPath.split("/");
  let current = realRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    let st;
    try {
      st = lstatSync(current);
    } catch (err) {
      if (err?.code === "ENOENT") break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new SandboxSessionError(`Refusing to follow symbolic link at '${relPath}'`, {
        code: "SYMLINK_ESCAPE",
        provider,
      });
    }
  }

  return absTarget;
}

/**
 * Boots ONE persistent cloud sandbox, runs optional setup once, lets developers
 * execute commands and file operations directly, and runs multiple ONeg coding
 * agent tasks against that warm VM with 0 ms VM boot and zero repeated installs.
 *
 * @param {{
 *   sandbox?: any,
 *   tier?: string,
 *   spec?: string | Record<string, unknown>,
 *   env?: Record<string, string | undefined>,
 *   resolveSandbox?: (sandbox: any, ctx: { tier?: string, spec?: any, env?: any }) => any,
 *   files?: Record<string, string>,
 *   dir?: string,
 *   setup?: string | string[] | { cmd: string, args?: string[] },
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   runId?: string,
 *   runAgentFn?: typeof oneg
 * }} [options]
 */
export async function createSandboxSession(options = {}) {
  if (!isPlainObject(options)) {
    throw new SandboxSessionError("createSandboxSession(options) requires a plain options object", {
      code: "INVALID_CONFIG",
    });
  }

  const {
    sandbox: rawSandbox,
    tier,
    spec,
    env = process.env,
    resolveSandbox = defaultResolveSandbox,
    files: rawFiles,
    dir,
    setup,
    timeoutMs = DEFAULT_SESSION_TIMEOUT_MS,
    signal,
    runId: rawRunId,
    runAgentFn = oneg,
  } = options;

  if (typeof resolveSandbox !== "function") {
    throw new SandboxSessionError("resolveSandbox must be a function", { code: "INVALID_CONFIG" });
  }
  if (typeof runAgentFn !== "function") {
    throw new SandboxSessionError("runAgentFn must be a function", { code: "INVALID_CONFIG" });
  }
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000) {
    throw new SandboxSessionError("timeoutMs must be a safe integer >= 1000", { code: "INVALID_CONFIG" });
  }

  const driver =
    typeof rawSandbox?.create === "function"
      ? rawSandbox
      : resolveSandbox(rawSandbox, { tier, spec, env });

  if (!driver || typeof driver.create !== "function" || typeof driver.id !== "string" || !driver.id.trim()) {
    throw new SandboxSessionError("Resolved sandbox driver must provide { id, create }", {
      code: "INVALID_SANDBOX",
    });
  }

  const provider = driver.id;
  const runId = rawRunId ?? `session-${randomUUID().slice(0, 8)}`;

  // Load initial files from optional `dir` and/or `files`.
  const initialFiles = {};
  if (dir !== undefined) {
    if (typeof dir !== "string" || !dir.trim()) {
      throw new SandboxSessionError("dir must be a non-empty path string", {
        code: "INVALID_CONFIG",
        provider,
      });
    }
    Object.assign(initialFiles, readDirectoryFiles(dir));
  }
  if (rawFiles !== undefined) {
    if (!isPlainObject(rawFiles)) {
      throw new SandboxSessionError("files must be a plain object mapping paths to UTF-8 strings", {
        code: "INVALID_CONFIG",
        provider,
      });
    }
    for (const [relPath, content] of Object.entries(rawFiles)) {
      assertSafeRelativePath(relPath, provider);
      if (typeof content !== "string") {
        throw new SandboxSessionError(`File content for '${relPath}' must be a string`, {
          code: "INVALID_FILES",
          provider,
        });
      }
      initialFiles[relPath] = content;
    }
  }

  // Validate setup command eagerly before booting a cloud VM.
  const setupCommand = setup !== undefined ? normalizeCommand(setup, provider) : null;

  const baseFiles = Object.freeze({ ...initialFiles });
  const currentFiles = { ...initialFiles };

  const vm = await driver.create({
    runId,
    timeoutMs,
    ...(signal ? { signal } : {}),
  });

  let closed = false;
  let closePromise = null;

  async function destroyVm() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = Promise.resolve()
      .then(() => vm.close())
      .catch(() => {});
    return closePromise;
  }

  function assertOpen() {
    if (closed) {
      throw new SandboxSessionError("Sandbox session is closed", {
        code: "SESSION_CLOSED",
        provider,
      });
    }
  }

  async function runCommand(parsedCmd, opts = {}) {
    assertOpen();
    const { timeoutMs: cmdTimeoutMs, signal: cmdSignal, onStdout, onStderr } = opts;
    if (onStdout !== undefined && typeof onStdout !== "function") {
      throw new SandboxSessionError("onStdout must be a function", { code: "INVALID_ARGUMENT", provider });
    }
    if (onStderr !== undefined && typeof onStderr !== "function") {
      throw new SandboxSessionError("onStderr must be a function", { code: "INVALID_ARGUMENT", provider });
    }

    let stdoutNotified = false;
    let stderrNotified = false;
    const wrappedStdout = onStdout
      ? (chunk) => {
          stdoutNotified = true;
          onStdout(chunk);
        }
      : undefined;
    const wrappedStderr = onStderr
      ? (chunk) => {
          stderrNotified = true;
          onStderr(chunk);
        }
      : undefined;

    const startedAt = performance.now();
    const res = await vm.run({
      cmd: parsedCmd.cmd,
      args: parsedCmd.args,
      ...(cmdTimeoutMs !== undefined ? { timeoutMs: cmdTimeoutMs } : {}),
      ...(cmdSignal ? { signal: cmdSignal } : {}),
      ...(wrappedStdout ? { onStdout: wrappedStdout } : {}),
      ...(wrappedStderr ? { onStderr: wrappedStderr } : {}),
    });
    const durationMs = Math.round(performance.now() - startedAt);
    const stdout = String(res?.stdout ?? "");
    const stderr = String(res?.stderr ?? "");

    if (onStdout && !stdoutNotified && stdout.length > 0) {
      onStdout(stdout);
    }
    if (onStderr && !stderrNotified && stderr.length > 0) {
      onStderr(stderr);
    }

    return {
      exitCode: res.exitCode,
      stdout,
      stderr,
      durationMs,
    };
  }

  // Upload initial files and run optional one-time setup; clean up VM if anything fails.
  let setupResult = null;
  // Set once a command has run, because it may have changed files on the disk.
  let diskChanged = setupCommand !== null;
  try {
    if (Object.keys(currentFiles).length > 0) {
      await vm.writeFiles({ ...currentFiles });
    }
    if (setupCommand) {
      setupResult = await runCommand(setupCommand, { signal });
      if (setupResult.exitCode !== 0) {
        throw new SandboxSessionError(
          `Session setup command '${setupCommand.cmd}' failed with exit code ${setupResult.exitCode}`,
          {
            code: "SETUP_FAILED",
            provider,
            exitCode: setupResult.exitCode,
            stdout: setupResult.stdout,
            stderr: setupResult.stderr,
          }
        );
      }
    }
  } catch (err) {
    await destroyVm();
    throw err;
  }

  // Borrowed VM proxy whose .close() is a no-op so agent runs reuse this live
  // sandbox without ever terminating it.
  const borrowedVm = Object.freeze({
    get id() {
      return vm.id;
    },
    writeFiles(map) {
      assertOpen();
      return vm.writeFiles(map);
    },
    readFile(relPath) {
      assertOpen();
      return vm.readFile(relPath);
    },
    ...(typeof vm.deleteFile === "function"
      ? {
          deleteFile(relPath) {
            assertOpen();
            return vm.deleteFile(relPath);
          },
        }
      : {}),
    ...(typeof vm.listFiles === "function"
      ? {
          listFiles() {
            assertOpen();
            return vm.listFiles();
          },
        }
      : {}),
    run(input) {
      assertOpen();
      return vm.run(input);
    },
    async close() {
      // Intentional no-op: the session retains ownership until session.close().
    },
  });

  const borrowedDriver = Object.freeze({
    get id() {
      return provider;
    },
    async create(params = {}) {
      assertOpen();
      if (params?.signal?.aborted) {
        throw new SandboxSessionError("Operation 'create' was aborted", {
          code: "ABORTED",
          provider,
        });
      }
      params?.onAllocated?.(vm.id);
      return borrowedVm;
    },
    ...(typeof driver.listActive === "function"
      ? { listActive: (...args) => driver.listActive(...args) }
      : {}),
    ...(typeof driver.sweepOrphans === "function"
      ? { sweepOrphans: (...args) => driver.sweepOrphans(...args) }
      : {}),
  });

  async function syncTrackedAndLiveFiles(nextFiles) {
    const toWrite = {};
    const toDelete = [];

    for (const [relPath, content] of Object.entries(nextFiles)) {
      if (!Object.hasOwn(currentFiles, relPath) || currentFiles[relPath] !== content) {
        assertSafeRelativePath(relPath, provider);
        toWrite[relPath] = content;
      }
    }
    for (const relPath of Object.keys(currentFiles)) {
      if (!Object.hasOwn(nextFiles, relPath)) {
        toDelete.push(relPath);
      }
    }

    for (const relPath of toDelete) {
      delete currentFiles[relPath];
    }
    Object.assign(currentFiles, toWrite);

    if (!closed) {
      if (Object.keys(toWrite).length > 0) {
        await vm.writeFiles(toWrite);
      }
      if (toDelete.length > 0 && typeof vm.deleteFile === "function") {
        await Promise.all(toDelete.map((relPath) => vm.deleteFile(relPath)));
      }
    }
  }

  // Brings the text files that commands created, changed or deleted into the session.
  async function syncFromDisk({ signal: syncSignal } = {}) {
    const known = Object.fromEntries(Object.entries(currentFiles).map(([relPath, text]) => [relPath, digest(text)]));
    const { files: found, deleted, truncated } = await scanDisk(vm, known, { signal: syncSignal });
    if (truncated) {
      throw new SandboxSessionError("Too many changed files on the sandbox disk to sync (500 files or 4 MiB)", {
        code: "SYNC_TOO_LARGE",
        provider,
      });
    }
    // An agent run cannot hold paths such as .cache/x, so new ones stay on the disk.
    const changed = Object.keys(found).filter((relPath) => Object.hasOwn(known, relPath) || isSnapshotPath(relPath));
    for (const relPath of changed) currentFiles[relPath] = found[relPath];
    const gone = deleted.filter((relPath) => Object.hasOwn(currentFiles, relPath));
    for (const relPath of gone) delete currentFiles[relPath];
    diskChanged = false;
    return { changed, deleted: gone };
  }

  return Object.freeze({
    get id() {
      return vm.id;
    },

    get provider() {
      return provider;
    },

    get files() {
      return { ...currentFiles };
    },

    get setupResult() {
      return setupResult;
    },

    async exec(command, execOptions = {}) {
      assertOpen();
      const parsed = normalizeCommand(command, provider);
      const { sync = false, ...commandOptions } = execOptions;
      diskChanged = true;
      const result = await runCommand(parsed, commandOptions);
      return sync ? { ...result, synced: await syncFromDisk(commandOptions) } : result;
    },

    async sync(syncOptions = {}) {
      assertOpen();
      return syncFromDisk(syncOptions);
    },

    async writeFiles(map) {
      assertOpen();
      if (!isPlainObject(map)) {
        throw new SandboxSessionError("writeFiles(map) requires a plain object", {
          code: "INVALID_ARGUMENT",
          provider,
        });
      }
      const validated = {};
      for (const [relPath, content] of Object.entries(map)) {
        assertSafeRelativePath(relPath, provider);
        if (typeof content !== "string") {
          throw new SandboxSessionError(`File content for '${relPath}' must be a string`, {
            code: "INVALID_ARGUMENT",
            provider,
          });
        }
        validated[relPath] = content;
      }
      if (Object.keys(validated).length === 0) return;
      await vm.writeFiles({ ...validated });
      Object.assign(currentFiles, validated);
    },

    async readFile(relPath) {
      assertOpen();
      assertSafeRelativePath(relPath, provider);
      return vm.readFile(relPath);
    },

    async deleteFile(relPath) {
      assertOpen();
      assertSafeRelativePath(relPath, provider);
      if (typeof vm.deleteFile === "function") {
        await vm.deleteFile(relPath);
      }
      delete currentFiles[relPath];
    },

    async listFiles() {
      assertOpen();
      if (typeof vm.listFiles === "function") {
        return vm.listFiles();
      }
      return Object.keys(currentFiles).sort();
    },

    diff() {
      return exportUnifiedDiff(baseFiles, currentFiles);
    },

    async apply(targetDir = dir) {
      if (typeof targetDir !== "string" || !targetDir.trim()) {
        throw new SandboxSessionError("apply(targetDir) requires a target directory path", {
          code: "INVALID_TARGET_DIR",
          provider,
        });
      }
      const resolvedDir = path.resolve(targetDir);
      mkdirSync(resolvedDir, { recursive: true });
      const realRoot = realpathSync(resolvedDir);

      const writes = [];
      const deletes = [];

      for (const [relPath, content] of Object.entries(currentFiles)) {
        if (!Object.hasOwn(baseFiles, relPath) || baseFiles[relPath] !== content) {
          const absTarget = resolveSafeApplyPath(realRoot, relPath, provider);
          writes.push({ relPath, absTarget, content });
        }
      }
      for (const relPath of Object.keys(baseFiles)) {
        if (!Object.hasOwn(currentFiles, relPath)) {
          const absTarget = resolveSafeApplyPath(realRoot, relPath, provider);
          deletes.push({ relPath, absTarget });
        }
      }

      for (const { absTarget, content } of writes) {
        mkdirSync(path.dirname(absTarget), { recursive: true });
        writeFileSync(absTarget, content, "utf8");
      }
      for (const { absTarget } of deletes) {
        rmSync(absTarget, { force: true });
      }

      return {
        targetDir: realRoot,
        written: writes.map((w) => w.relPath).sort(),
        deleted: deletes.map((d) => d.relPath).sort(),
      };
    },

    async run(task, agentOptions = {}) {
      assertOpen();
      if (typeof task !== "string" || !task.trim()) {
        throw new SandboxSessionError("session.run(task, options) requires a non-empty task string", {
          code: "INVALID_ARGUMENT",
          provider,
        });
      }
      if (!isPlainObject(agentOptions)) {
        throw new SandboxSessionError("session.run options must be a plain object", {
          code: "INVALID_ARGUMENT",
          provider,
        });
      }

      const { runAgentFn: overrideRunner, ...restOptions } = agentOptions;
      const runner = overrideRunner ?? runAgentFn;
      if (typeof runner !== "function") {
        throw new SandboxSessionError("runAgentFn must be a function", {
          code: "INVALID_ARGUMENT",
          provider,
        });
      }

      // The agent should start from what the commands left on the disk. A sandbox
      // without Node cannot report that, and then the session's own files are used.
      if (diskChanged) {
        try {
          await syncFromDisk({ signal: restOptions.signal });
        } catch (err) {
          if (err?.code !== "RUNNER_FAILED") throw err;
        }
      }

      const verifyMode =
        restOptions.verifyMode ??
        (restOptions.test || restOptions.verify ? "reuse" : "none");

      const result = await runner(task, {
        ...restOptions,
        files: { ...currentFiles },
        sandbox: borrowedDriver,
        verifyMode,
      });

      const returnedFiles =
        isPlainObject(result?.files)
          ? result.files
          : isPlainObject(result?.raw?.files)
            ? result.raw.files
            : null;

      if (returnedFiles) {
        await syncTrackedAndLiveFiles(returnedFiles);
      } else if (typeof result?.patch === "string" && result.patch.length > 0) {
        const patchedFiles = applyUnifiedDiff(currentFiles, result.patch);
        await syncTrackedAndLiveFiles(patchedFiles);
      }

      return result;
    },

    close: destroyVm,
    [Symbol.asyncDispose]: destroyVm,
  });
}
