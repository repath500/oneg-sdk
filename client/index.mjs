import { noRedirect } from "./redirect.mjs";
/**
 * Zero-dependency server-side SDK client for the Cloud Agent v1 HTTP API.
 *
 * @module @leemerlabs/cloud-agent-client
 */

const HEADER_CONTROL_CHARS = /[\r\n]/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Structured error thrown for API errors, protocol violations, event cursor
 * integrity failures, timeouts, and network failures.
 */
export class CloudAgentError extends Error {
  /**
   * @param {string} message
   * @param {{
   *   code?: string,
   *   status?: number | null,
   *   path?: string,
   *   retry?: unknown,
   *   retryAfterMs?: number,
   *   requestId?: string,
   *   details?: Record<string, unknown>,
   *   cause?: unknown
   * }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CloudAgentError";
    this.code =
      typeof options.code === "string" && options.code.length > 0
        ? options.code
        : "UNKNOWN_ERROR";
    this.status = typeof options.status === "number" ? options.status : null;
    this.path = options.path;
    this.retry = options.retry;
    this.retryAfterMs = options.retryAfterMs;
    this.requestId = options.requestId;
    this.details = options.details;
  }
}

/**
 * Type guard for {@link CloudAgentError}.
 *
 * @param {unknown} value
 * @returns {value is CloudAgentError}
 */
export function isCloudAgentError(value) {
  return value instanceof CloudAgentError;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string}
 */
function assertNonEmptyString(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string}
 */
function assertHeaderSafeString(value, name) {
  const str = assertNonEmptyString(value, name);
  if (HEADER_CONTROL_CHARS.test(str)) {
    throw new TypeError(`${name} must not contain newline characters`);
  }
  return str;
}

// A launch key has to survive both Fetch header normalization and a URL segment.
function launchKey(value) {
  const key = assertHeaderSafeString(value, "idempotencyKey");
  if (key !== key.trim() || key === "." || key === ".." || !/^[ -~]+$/.test(key)) {
    throw new TypeError("idempotencyKey must be printable ASCII without outer whitespace or dot segments");
  }
  return key;
}

/**
 * @param {unknown} signal
 * @param {string} [name]
 * @returns {AbortSignal | undefined}
 */
function assertOptionalSignal(signal, name = "signal") {
  if (signal === undefined) return undefined;
  if (signal === null || typeof signal !== "object" || typeof signal.aborted !== "boolean") {
    throw new TypeError(`${name} must be an AbortSignal`);
  }
  return /** @type {AbortSignal} */ (signal);
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {number} min
 * @returns {number}
 */
function assertSafeInteger(value, name, min) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer >= ${min}`);
  }
  return value;
}

/**
 * @param {unknown} baseUrl
 * @param {{ hasToken?: boolean, allowInsecureHttp?: boolean }} [opts]
 * @returns {string}
 */
function normalizeBaseUrl(baseUrl, { hasToken = false, allowInsecureHttp = false } = {}) {
  const raw = assertNonEmptyString(baseUrl, "baseUrl").trim();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (cause) {
    throw new TypeError(`baseUrl must be a valid URL: ${raw}`, { cause });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError(`baseUrl must use http: or https: protocol, got ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) throw new TypeError("baseUrl must not include credentials");
  if (parsed.search || parsed.hash || raw.includes("?") || raw.includes("#")) {
    throw new TypeError("baseUrl must not include query parameters or a hash fragment");
  }
  if (
    hasToken &&
    parsed.protocol === "http:" &&
    !allowInsecureHttp &&
    !LOOPBACK_HOSTS.has(parsed.hostname)
  ) {
    throw new TypeError(
      "baseUrl must use https: when token is configured (http: is allowed only for loopback hosts unless allowInsecureHttp: true is set)"
    );
  }
  return parsed.href.replace(/\/+$/, "");
}

/**
 * @param {AbortSignal | undefined} signal
 * @returns {unknown}
 */
function createAbortError(signal) {
  if (signal && signal.reason !== undefined) {
    return signal.reason;
  }
  if (typeof DOMException === "function") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isAbortError(err) {
  return (
    err !== null &&
    typeof err === "object" &&
    "name" in err &&
    err.name === "AbortError"
  );
}

/**
 * Reads a response header case-insensitively from standard Headers or plain mock objects.
 *
 * @param {unknown} headers
 * @param {string} name
 * @returns {string | undefined}
 */
function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  if (typeof (/** @type {{ get?: unknown }} */ (headers).get) === "function") {
    const value = /** @type {{ get: (k: string) => string | null | undefined }} */ (headers).get(name);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Parses an HTTP Retry-After header value (delta-seconds or HTTP-date) into milliseconds.
 *
 * @param {string | undefined} value
 * @param {number} [now]
 * @returns {number | undefined}
 */
function parseRetryAfterMs(value, now = Date.now()) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - now);
  }
  return undefined;
}

/**
 * Abort-aware sleep used by bounded polling helpers.
 *
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
function defaultSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Safely reads a Response body as text, falling back to `.json()` for minimal mock responses.
 *
 * @param {Response} response
 * @returns {Promise<{ hasBody: boolean, text?: string, json?: unknown, parseError?: unknown }>}
 */
async function readResponsePayload(response) {
  if (typeof response.text === "function") {
    const text = await response.text();
    if (text.trim().length === 0) {
      return { hasBody: false, text };
    }
    try {
      return { hasBody: true, text, json: JSON.parse(text) };
    } catch (parseError) {
      return { hasBody: true, text, parseError };
    }
  }
  if (typeof response.json === "function") {
    try {
      const json = await response.json();
      return { hasBody: json !== undefined, json };
    } catch (parseError) {
      return { hasBody: true, parseError };
    }
  }
  return { hasBody: false };
}

/**
 * Extracts structured details from an `{ error: { code, message, path?, retry?, ... } }` body.
 *
 * @param {unknown} payload
 * @param {number} status
 * @param {string} statusText
 * @param {string | undefined} rawText
 * @param {number | undefined} retryAfterMs
 * @param {string | undefined} headerRequestId
 * @returns {CloudAgentError}
 */
function buildHttpError(payload, status, statusText, rawText, retryAfterMs, headerRequestId) {
  if (isPlainObject(payload) && isPlainObject(payload.error)) {
    const errObj = payload.error;
    const code =
      typeof errObj.code === "string" && errObj.code.length > 0 ? errObj.code : "HTTP_ERROR";
    const message =
      typeof errObj.message === "string" && errObj.message.length > 0
        ? errObj.message
        : `HTTP ${status}${statusText ? ` ${statusText}` : ""}`;
    const path = typeof errObj.path === "string" ? errObj.path : undefined;
    const retry = errObj.retry;
    const requestId =
      headerRequestId ??
      (typeof payload.requestId === "string" && payload.requestId.length > 0
        ? payload.requestId
        : undefined);

    /** @type {Record<string, unknown>} */
    const extraDetails = {};
    for (const [key, value] of Object.entries(errObj)) {
      if (key !== "code" && key !== "message" && key !== "path" && key !== "retry") {
        extraDetails[key] = value;
      }
    }
    for (const [key, value] of Object.entries(payload)) {
      if (key !== "error" && key !== "requestId") {
        extraDetails[key] = value;
      }
    }

    return new CloudAgentError(message, {
      code,
      status,
      path,
      retry,
      retryAfterMs,
      requestId,
      details: Object.keys(extraDetails).length > 0 ? extraDetails : undefined,
    });
  }

  const snippet =
    typeof rawText === "string" && rawText.trim().length > 0
      ? `: ${rawText.trim().slice(0, 200)}`
      : "";
  const message = `HTTP ${status}${statusText ? ` ${statusText}` : ""}${snippet}`;
  return new CloudAgentError(message, {
    code: "HTTP_ERROR",
    status,
    retryAfterMs,
    requestId: headerRequestId,
  });
}

/**
 * Validates a resolved plan payload from `POST /plans` or `GET /plans/{id}`.
 *
 * @param {unknown} data
 * @param {number} status
 * @param {string | undefined} requestId
 */
function validatePlanPayload(data, status, requestId) {
  if (!isPlainObject(data) || typeof data.ready !== "boolean") {
    throw new CloudAgentError("Invalid plan response: expected object with boolean 'ready'", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (data.ready) {
    if (typeof data.id !== "string" || data.id.length === 0) {
      throw new CloudAgentError("Invalid ready plan response: missing 'id'", {
        code: "PROTOCOL_ERROR",
        status,
        requestId,
      });
    }
    if (typeof data.digest !== "string" || data.digest.length === 0) {
      throw new CloudAgentError("Invalid ready plan response: missing 'digest'", {
        code: "PROTOCOL_ERROR",
        status,
        requestId,
      });
    }
  } else if (!Array.isArray(data.issues)) {
    throw new CloudAgentError("Invalid rejected plan response: expected 'issues' array", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  return data;
}

/**
 * Validates an event record returned by `GET /runs/{id}/events`.
 *
 * @param {unknown} event
 * @param {string} expectedRunId
 * @param {number} status
 * @param {string | undefined} requestId
 */
function validateEventRecord(event, expectedRunId, status, requestId) {
  if (!isPlainObject(event)) {
    throw new CloudAgentError("Invalid event record: expected object", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (typeof event.version !== "number" || !Number.isSafeInteger(event.version) || event.version < 1) {
    throw new CloudAgentError("Invalid event record: 'version' must be a positive integer", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (typeof event.id !== "string" || event.id.length === 0) {
    throw new CloudAgentError("Invalid event record: 'id' must be a non-empty string", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (typeof event.runId !== "string" || event.runId.length === 0) {
    throw new CloudAgentError("Invalid event record: 'runId' must be a non-empty string", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (event.runId !== expectedRunId) {
    throw new CloudAgentError(
      `Event runId mismatch: expected '${expectedRunId}', got '${event.runId}'`,
      {
        code: "PROTOCOL_ERROR",
        status,
        requestId,
        details: {
          expectedRunId,
          actualRunId: event.runId,
          eventId: event.id,
        },
      }
    );
  }
  if (
    event.attemptId !== undefined &&
    event.attemptId !== null &&
    typeof event.attemptId !== "string"
  ) {
    throw new CloudAgentError("Invalid event record: 'attemptId' must be a string, null, or omitted", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (
    typeof event.sequence !== "number" ||
    !Number.isSafeInteger(event.sequence) ||
    event.sequence < 1
  ) {
    throw new CloudAgentError("Invalid event record: 'sequence' must be a positive integer", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (typeof event.kind !== "string" || event.kind.length === 0) {
    throw new CloudAgentError("Invalid event record: 'kind' must be a non-empty string", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (typeof event.recordedAt !== "string" || event.recordedAt.length === 0) {
    throw new CloudAgentError("Invalid event record: 'recordedAt' must be a non-empty string", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (!Object.prototype.hasOwnProperty.call(event, "data") || event.data === undefined) {
    throw new CloudAgentError("Invalid event record: missing 'data' field", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
}

/**
 * Sets a header while removing any case-insensitive duplicate key.
 *
 * @param {Record<string, string>} target
 * @param {string} name
 * @param {string} value
 */
function setHeaderCaseInsensitive(target, name, value) {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(target)) {
    if (existingKey.toLowerCase() === lower && existingKey !== name) {
      delete target[existingKey];
    }
  }
  target[name] = value;
}

/**
 * Parses a stream of UTF-8 SSE bytes into `{ id?, event?, data }` frames.
 * Handles arbitrary chunk boundaries, multi-byte UTF-8 splits, `\r\n`/`\r`/`\n`
 * line endings, `: comment` keepalives, and multi-line `data:` fields.
 *
 * @param {ReadableStream<Uint8Array>} body
 * @param {AbortSignal | undefined} signal
 */
async function* parseSseStream(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let eventId;
  let eventName;
  /** @type {string[]} */
  let dataLines = [];

  function flushFrame() {
    if (dataLines.length === 0) {
      eventId = undefined;
      eventName = undefined;
      return null;
    }
    const frame = {
      id: eventId,
      event: eventName,
      data: dataLines.join("\n"),
    };
    eventId = undefined;
    eventName = undefined;
    dataLines = [];
    return frame;
  }

  function processLine(line) {
    if (line.length === 0) {
      return flushFrame();
    }
    if (line.startsWith(":")) {
      return null;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "data") {
      dataLines.push(value);
    } else if (field === "event") {
      eventName = value;
    } else if (field === "id" && !value.includes("\0")) {
      eventId = value;
    }
    return null;
  }

  try {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let pos = 0;
      while (pos < buffer.length) {
        const cr = buffer.indexOf("\r", pos);
        const lf = buffer.indexOf("\n", pos);
        let nl = -1;
        let step = 1;
        if (cr !== -1 && (lf === -1 || cr < lf)) {
          if (cr === buffer.length - 1) {
            break; // Wait for next chunk in case \r is followed by \n
          }
          nl = cr;
          step = buffer[cr + 1] === "\n" ? 2 : 1;
        } else if (lf !== -1) {
          nl = lf;
        } else {
          break;
        }
        const line = buffer.slice(pos, nl);
        pos = nl + step;
        const frame = processLine(line);
        if (frame !== null) {
          yield frame;
        }
      }
      if (pos > 0) {
        buffer = buffer.slice(pos);
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      const normalized = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      for (const line of normalized.split("\n")) {
        const frame = processLine(line);
        if (frame !== null) {
          yield frame;
        }
      }
    }
    const trailing = flushFrame();
    if (trailing !== null) {
      yield trailing;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * Validates a run summary entry inside `GET /runs`.
 *
 * @param {unknown} item
 * @param {number} status
 * @param {string | undefined} requestId
 */
function validateRunSummary(item, status, requestId) {
  if (!isPlainObject(item)) {
    throw new CloudAgentError("Invalid run summary in list response: expected object", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (typeof item.id !== "string" || item.id.length === 0) {
    throw new CloudAgentError("Invalid run summary in list response: missing 'id'", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (typeof item.sessionId !== "string" || item.sessionId.length === 0) {
    throw new CloudAgentError("Invalid run summary in list response: missing 'sessionId'", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  if (typeof item.phase !== "string" || item.phase.length === 0) {
    throw new CloudAgentError("Invalid run summary in list response: missing 'phase'", {
      code: "PROTOCOL_ERROR",
      status,
      requestId,
    });
  }
  return Object.freeze({ ...item });
}

/**
 * Creates a standalone server-side Cloud Agent SDK client.
 *
 * @param {{
 *   baseUrl: string,
 *   token?: string,
 *   allowInsecureHttp?: boolean,
 *   fetch?: typeof globalThis.fetch,
 *   headers?: Record<string, string>,
 *   timeoutMs?: number
 * }} options
 */
export function createClient(options) {
  if (!isPlainObject(options)) {
    throw new TypeError("createClient(options) requires an options object");
  }

  if (options.allowInsecureHttp !== undefined && typeof options.allowInsecureHttp !== "boolean") {
    throw new TypeError("allowInsecureHttp must be a boolean");
  }
  const allowInsecureHttp = options.allowInsecureHttp === true;
  const token =
    options.token !== undefined ? assertHeaderSafeString(options.token, "token") : undefined;
  const baseUrl = normalizeBaseUrl(options.baseUrl, {
    hasToken: token !== undefined || Object.keys(options.headers ?? {}).some((key) => /^(authorization|cookie|x-api-key|cf-access-client-secret)$/i.test(key)),
    allowInsecureHttp,
  });

  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new TypeError("A fetch implementation must be provided when globalThis.fetch is unavailable");
  }

  /** @type {Record<string, string>} */
  const defaultHeaders = {};
  if (options.headers !== undefined) {
    if (!isPlainObject(options.headers)) {
      throw new TypeError("headers must be a plain object of string key/value pairs");
    }
    for (const [key, value] of Object.entries(options.headers)) {
      assertHeaderSafeString(key, "headers key");
      assertHeaderSafeString(value, `headers[${key}]`);
      defaultHeaders[key] = value;
    }
  }

  const timeoutMs =
    options.timeoutMs !== undefined
      ? assertSafeInteger(options.timeoutMs, "timeoutMs", 1)
      : undefined;

  /**
   * Builds normalized request headers for JSON or streaming requests.
   *
   * @param {string} accept
   * @param {boolean} hasJsonBody
   * @param {Record<string, string> | undefined} extraHeaders
   */
  function buildHeaders(accept, hasJsonBody, extraHeaders) {
    /** @type {Record<string, string>} */
    const headers = { ...defaultHeaders };
    setHeaderCaseInsensitive(headers, "Accept", accept);
    if (hasJsonBody) {
      setHeaderCaseInsensitive(headers, "Content-Type", "application/json");
    }
    if (token !== undefined) {
      setHeaderCaseInsensitive(headers, "Authorization", `Bearer ${token}`);
    }
    if (extraHeaders) {
      for (const [key, value] of Object.entries(extraHeaders)) {
        setHeaderCaseInsensitive(headers, key, value);
      }
    }
    return headers;
  }

  /**
   * Executes an HTTP JSON request against `baseUrl + path`.
   *
   * @param {{
   *   method: string,
   *   path: string,
   *   body?: unknown,
   *   headers?: Record<string, string>,
   *   signal?: AbortSignal,
   *   allowEmpty?: boolean
   * }} req
   */
  async function requestJson(req) {
    const userSignal = assertOptionalSignal(req.signal);
    if (userSignal?.aborted) {
      throw createAbortError(userSignal);
    }

    let effectiveSignal = userSignal;
    let timedOut = false;
    let timeoutTimer;
    let cleanupAbortListener;

    if (timeoutMs !== undefined) {
      const controller = new AbortController();
      effectiveSignal = controller.signal;

      if (userSignal) {
        const onUserAbort = () => {
          controller.abort(createAbortError(userSignal));
        };
        userSignal.addEventListener("abort", onUserAbort, { once: true });
        cleanupAbortListener = () => {
          userSignal.removeEventListener("abort", onUserAbort);
        };
      }

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(
          new CloudAgentError(
            `Request timed out after ${timeoutMs}ms (${req.method} ${req.path})`,
            {
              code: "TIMEOUT_ERROR",
              status: null,
            }
          )
        );
      }, timeoutMs);
    }

    const headers = buildHeaders("application/json", req.body !== undefined, req.headers);

    const url = `${baseUrl}${req.path}`;
    try {
      let response;
      try {
        response = await fetchImpl(url, {
          method: req.method,
          headers,
          body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
          redirect: noRedirect(),
          signal: effectiveSignal,
        });
      } catch (err) {
        if (userSignal?.aborted) {
          throw createAbortError(userSignal);
        }
        if (timedOut) {
          if (err instanceof CloudAgentError && err.code === "TIMEOUT_ERROR") {
            throw err;
          }
          throw new CloudAgentError(
            `Request timed out after ${timeoutMs}ms (${req.method} ${req.path})`,
            {
              code: "TIMEOUT_ERROR",
              status: null,
              cause: err,
            }
          );
        }
        if (isAbortError(err)) {
          throw err;
        }
        throw new CloudAgentError(
          `Network error calling ${req.method} ${req.path}: ${err instanceof Error ? err.message : String(err)}`,
          {
            code: "NETWORK_ERROR",
            status: null,
            cause: err,
          }
        );
      }

      const requestId =
        getHeader(response.headers, "x-request-id") ??
        getHeader(response.headers, "request-id");
      const retryAfterMs = parseRetryAfterMs(getHeader(response.headers, "retry-after"));

      let payload;
      try {
        payload = await readResponsePayload(response);
      } catch (err) {
        if (userSignal?.aborted) {
          throw createAbortError(userSignal);
        }
        if (timedOut) {
          if (err instanceof CloudAgentError && err.code === "TIMEOUT_ERROR") {
            throw err;
          }
          throw new CloudAgentError(
            `Request timed out after ${timeoutMs}ms (${req.method} ${req.path})`,
            {
              code: "TIMEOUT_ERROR",
              status: null,
              cause: err,
            }
          );
        }
        if (isAbortError(err)) {
          throw err;
        }
        throw new CloudAgentError(
          `Failed to read response body from ${req.method} ${req.path}`,
          {
            code: "NETWORK_ERROR",
            status: response.status,
            requestId,
            cause: err,
          }
        );
      }

      if (!response.ok) {
        throw buildHttpError(
          payload.parseError ? undefined : payload.json,
          response.status,
          response.statusText ?? "",
          payload.text,
          retryAfterMs,
          requestId
        );
      }

      if (!payload.hasBody) {
        if (req.allowEmpty) {
          return {
            status: response.status,
            data: undefined,
            headers: response.headers,
            requestId,
            retryAfterMs,
          };
        }
        throw new CloudAgentError(
          `Expected JSON response body from ${req.method} ${req.path}`,
          {
            code: "PROTOCOL_ERROR",
            status: response.status,
            requestId,
          }
        );
      }

      if (payload.parseError !== undefined) {
        throw new CloudAgentError(
          `Invalid JSON response from ${req.method} ${req.path}`,
          {
            code: "PROTOCOL_ERROR",
            status: response.status,
            requestId,
            cause: payload.parseError,
          }
        );
      }

      return {
        status: response.status,
        data: payload.json,
        headers: response.headers,
        requestId,
        retryAfterMs,
      };
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
      if (cleanupAbortListener !== undefined) {
        cleanupAbortListener();
      }
    }
  }

  /**
   * Builds an immutable run handle from a `{ id, sessionId, phase, ... }` payload.
   *
   * @param {unknown} data
   * @param {number} status
   * @param {string | undefined} requestId
   * @param {string} [expectedId]
   */
  function createRunHandle(data, status, requestId, expectedId) {
    if (!isPlainObject(data)) {
      throw new CloudAgentError("Invalid run response: expected JSON object", {
        code: "PROTOCOL_ERROR",
        status,
        requestId,
      });
    }
    if (typeof data.id !== "string" || data.id.length === 0) {
      throw new CloudAgentError("Invalid run response: missing 'id'", {
        code: "PROTOCOL_ERROR",
        status,
        requestId,
      });
    }
    if (expectedId !== undefined && data.id !== expectedId) {
      throw new CloudAgentError(
        `Run ID mismatch: expected '${expectedId}', got '${data.id}'`,
        {
          code: "PROTOCOL_ERROR",
          status,
          requestId,
          details: { expectedId, actualId: data.id },
        }
      );
    }
    if (typeof data.sessionId !== "string" || data.sessionId.length === 0) {
      throw new CloudAgentError("Invalid run response: missing 'sessionId'", {
        code: "PROTOCOL_ERROR",
        status,
        requestId,
      });
    }
    if (typeof data.phase !== "string" || data.phase.length === 0) {
      throw new CloudAgentError("Invalid run response: missing 'phase'", {
        code: "PROTOCOL_ERROR",
        status,
        requestId,
      });
    }

    const runId = data.id;
    const encodedId = encodeURIComponent(runId);
    const snapshot = Object.freeze({ ...data });

    /**
     * Streams paginated run events starting strictly after `after`, enforcing
     * monotonic ordering, gap detection, deduplication, and stopping after the
     * last page (`hasMore: false`).
     *
     * @param {{
     *   after?: number,
     *   signal?: AbortSignal,
     *   limit?: number,
     *   maxPages?: number
     * }} [eventOptions]
     */
    function events(eventOptions = {}) {
      if (!isPlainObject(eventOptions)) {
        throw new TypeError("run.events(options) expects an options object");
      }
      const after =
        eventOptions.after !== undefined
          ? assertSafeInteger(eventOptions.after, "after", 0)
          : 0;
      const signal = assertOptionalSignal(eventOptions.signal);
      const limit =
        eventOptions.limit !== undefined
          ? assertSafeInteger(eventOptions.limit, "limit", 1)
          : undefined;
      const maxPages =
        eventOptions.maxPages !== undefined
          ? assertSafeInteger(eventOptions.maxPages, "maxPages", 1)
          : undefined;

      async function* iterateEvents() {
        let cursor = after;
        let pagesFetched = 0;
        /** @type {Map<number, string>} */
        const seenIdBySequence = new Map();
        /** @type {Map<string, number>} */
        const seenSequenceById = new Map();

        while (true) {
          if (signal?.aborted) {
            throw createAbortError(signal);
          }
          if (maxPages !== undefined && pagesFetched >= maxPages) {
            throw new CloudAgentError(
              `Event stream exceeded maxPages limit (${maxPages}) for run '${runId}'`,
              {
                code: "MAX_PAGES_EXCEEDED",
                status: null,
                details: { runId, cursor, maxPages },
              }
            );
          }

          const query =
            limit !== undefined ? `after=${cursor}&limit=${limit}` : `after=${cursor}`;
          const { status: pageStatus, data: page, requestId: pageRequestId } =
            await requestJson({
              method: "GET",
              path: `/runs/${encodedId}/events?${query}`,
              signal,
            });
          pagesFetched += 1;

          if (
            !isPlainObject(page) ||
            !Array.isArray(page.events) ||
            typeof page.hasMore !== "boolean"
          ) {
            throw new CloudAgentError(
              "Invalid events page response: expected { events: [...], hasMore: boolean }",
              {
                code: "PROTOCOL_ERROR",
                status: pageStatus,
                requestId: pageRequestId,
              }
            );
          }

          const cursorBeforePage = cursor;
          let prevPageSequence = -1;

          for (const event of page.events) {
            if (signal?.aborted) {
              throw createAbortError(signal);
            }

            validateEventRecord(event, runId, pageStatus, pageRequestId);

            if (event.sequence < prevPageSequence) {
              throw new CloudAgentError(
                `Out-of-order event sequence ${event.sequence} after ${prevPageSequence} for run '${runId}'`,
                {
                  code: "EVENT_ORDER_ERROR",
                  status: pageStatus,
                  requestId: pageRequestId,
                  details: {
                    runId,
                    previousSequence: prevPageSequence,
                    actualSequence: event.sequence,
                    eventId: event.id,
                  },
                }
              );
            }
            prevPageSequence = event.sequence;

            if (event.sequence <= cursor) {
              const knownId = seenIdBySequence.get(event.sequence);
              if (knownId !== undefined && knownId !== event.id) {
                throw new CloudAgentError(
                  `Conflicting duplicate event at sequence ${event.sequence} for run '${runId}': expected '${knownId}', got '${event.id}'`,
                  {
                    code: "EVENT_ORDER_ERROR",
                    status: pageStatus,
                    requestId: pageRequestId,
                    details: {
                      runId,
                      sequence: event.sequence,
                      expectedEventId: knownId,
                      actualEventId: event.id,
                    },
                  }
                );
              }
              const knownSequence = seenSequenceById.get(event.id);
              if (knownSequence !== undefined && knownSequence !== event.sequence) {
                throw new CloudAgentError(
                  `Event ID '${event.id}' appeared at sequence ${event.sequence} after sequence ${knownSequence} for run '${runId}'`,
                  {
                    code: "EVENT_ORDER_ERROR",
                    status: pageStatus,
                    requestId: pageRequestId,
                    details: {
                      runId,
                      eventId: event.id,
                      expectedSequence: knownSequence,
                      actualSequence: event.sequence,
                    },
                  }
                );
              }
              seenIdBySequence.set(event.sequence, event.id);
              seenSequenceById.set(event.id, event.sequence);
              continue;
            }

            if (event.sequence > cursor + 1) {
              throw new CloudAgentError(
                `Event sequence gap for run '${runId}': expected ${cursor + 1}, got ${event.sequence}`,
                {
                  code: "EVENT_GAP",
                  status: pageStatus,
                  requestId: pageRequestId,
                  details: {
                    runId,
                    expectedSequence: cursor + 1,
                    actualSequence: event.sequence,
                    eventId: event.id,
                  },
                }
              );
            }

            // event.sequence === cursor + 1
            const knownSequence = seenSequenceById.get(event.id);
            if (knownSequence !== undefined) {
              throw new CloudAgentError(
                `Duplicate event ID '${event.id}' at sequence ${event.sequence} (previously seen at sequence ${knownSequence}) for run '${runId}'`,
                {
                  code: "EVENT_ORDER_ERROR",
                  status: pageStatus,
                  requestId: pageRequestId,
                  details: {
                    runId,
                    eventId: event.id,
                    expectedSequence: knownSequence,
                    actualSequence: event.sequence,
                  },
                }
              );
            }

            cursor = event.sequence;
            seenIdBySequence.set(event.sequence, event.id);
            seenSequenceById.set(event.id, event.sequence);
            yield event;
          }

          if (!page.hasMore) {
            return;
          }

          if (cursor === cursorBeforePage) {
            throw new CloudAgentError(
              `Event pagination stalled for run '${runId}': hasMore is true but cursor did not advance past ${cursor}`,
              {
                code: "CURSOR_STALLED",
                status: pageStatus,
                requestId: pageRequestId,
                details: { runId, cursor },
              }
            );
          }
        }
      }

      return iterateEvents();
    }

    /**
     * Fetches the run result in a single bounded request (`GET /runs/{id}/result`).
     * Returns `{ pending: true, status: "pending", ... }` on HTTP 202 and
     * `{ pending: false, status: "finished", runId, outcome, verification, patch, ... }` on HTTP 200.
     *
     * @param {{ signal?: AbortSignal }} [resultOptions]
     */
    async function result(resultOptions = {}) {
      if (!isPlainObject(resultOptions)) {
        throw new TypeError("run.result(options) expects an options object");
      }
      const {
        status: resStatus,
        data: resData,
        requestId: resRequestId,
        retryAfterMs: headerRetryAfterMs,
      } = await requestJson({
        method: "GET",
        path: `/runs/${encodedId}/result`,
        signal: resultOptions.signal,
        allowEmpty: true,
      });

      if (resStatus === 202) {
        if (resData !== undefined && !isPlainObject(resData)) {
          throw new CloudAgentError("Invalid pending result response: expected JSON object or empty body", {
            code: "PROTOCOL_ERROR",
            status: resStatus,
            requestId: resRequestId,
          });
        }
        const body = resData ?? {};
        const bodyRunId =
          typeof body.runId === "string" && body.runId.length > 0 ? body.runId : runId;
        if (bodyRunId !== runId) {
          throw new CloudAgentError(
            `Result runId mismatch: expected '${runId}', got '${bodyRunId}'`,
            {
              code: "PROTOCOL_ERROR",
              status: resStatus,
              requestId: resRequestId,
              details: { expectedRunId: runId, actualRunId: bodyRunId },
            }
          );
        }

        let retryAfterMs;
        if (
          typeof body.retryAfterMs === "number" &&
          Number.isFinite(body.retryAfterMs) &&
          body.retryAfterMs >= 0
        ) {
          retryAfterMs = body.retryAfterMs;
        } else if (headerRetryAfterMs !== undefined) {
          retryAfterMs = headerRetryAfterMs;
        } else if (
          typeof body.retryAfterSeconds === "number" &&
          Number.isFinite(body.retryAfterSeconds) &&
          body.retryAfterSeconds >= 0
        ) {
          retryAfterMs = body.retryAfterSeconds * 1000;
        }

        return {
          ...body,
          runId: bodyRunId,
          status: "pending",
          pending: true,
          retryAfterMs,
        };
      }

      if (resStatus === 200) {
        if (!isPlainObject(resData)) {
          throw new CloudAgentError("Invalid finished result response: expected JSON object", {
            code: "PROTOCOL_ERROR",
            status: resStatus,
            requestId: resRequestId,
          });
        }
        if (typeof resData.runId !== "string" || resData.runId.length === 0) {
          throw new CloudAgentError("Invalid finished result response: missing 'runId'", {
            code: "PROTOCOL_ERROR",
            status: resStatus,
            requestId: resRequestId,
          });
        }
        if (resData.runId !== runId) {
          throw new CloudAgentError(
            `Result runId mismatch: expected '${runId}', got '${resData.runId}'`,
            {
              code: "PROTOCOL_ERROR",
              status: resStatus,
              requestId: resRequestId,
              details: { expectedRunId: runId, actualRunId: resData.runId },
            }
          );
        }
        if (typeof resData.outcome !== "string" || resData.outcome.length === 0) {
          throw new CloudAgentError("Invalid finished result response: missing 'outcome'", {
            code: "PROTOCOL_ERROR",
            status: resStatus,
            requestId: resRequestId,
          });
        }
        return {
          ...resData,
          status: "finished",
          pending: false,
        };
      }

      throw new CloudAgentError(
        `Unexpected HTTP ${resStatus} from GET /runs/${runId}/result (expected 200 or 202)`,
        {
          code: "PROTOCOL_ERROR",
          status: resStatus,
          requestId: resRequestId,
        }
      );
    }

    /**
     * Explicitly bounded polling convenience over `run.result()`.
     * Never loops unboundedly: stops as soon as the run finishes or either
     * `maxAttempts` or `maxWaitMs` is reached, returning the latest result.
     *
     * @param {{
     *   maxAttempts?: number,
     *   maxWaitMs?: number,
     *   pollIntervalMs?: number,
     *   signal?: AbortSignal,
     *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
     * }} [pollOptions]
     */
    async function pollResult(pollOptions = {}) {
      if (!isPlainObject(pollOptions)) {
        throw new TypeError("run.pollResult(options) expects an options object");
      }
      const maxAttempts =
        pollOptions.maxAttempts !== undefined
          ? assertSafeInteger(pollOptions.maxAttempts, "maxAttempts", 1)
          : 5;
      const maxWaitMs =
        pollOptions.maxWaitMs !== undefined
          ? assertSafeInteger(pollOptions.maxWaitMs, "maxWaitMs", 0)
          : 5000;
      const pollIntervalMs =
        pollOptions.pollIntervalMs !== undefined
          ? assertSafeInteger(pollOptions.pollIntervalMs, "pollIntervalMs", 0)
          : 200;
      const signal = assertOptionalSignal(pollOptions.signal);
      const sleepImpl = pollOptions.sleep ?? defaultSleep;
      if (typeof sleepImpl !== "function") {
        throw new TypeError("sleep must be a function");
      }

      const deadline = Date.now() + maxWaitMs;
      let latest;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        latest = await result({ signal });
        if (!latest.pending) {
          return latest;
        }
        if (attempt >= maxAttempts) {
          return latest;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          return latest;
        }
        const desiredDelay =
          typeof latest.retryAfterMs === "number" ? latest.retryAfterMs : pollIntervalMs;
        const delayMs = Math.min(desiredDelay, remainingMs);
        await sleepImpl(delayMs, signal);
      }

      return latest;
    }

    /**
     * Sends a durable stop request (`POST /runs/{id}/cancel`).
     *
     * @param {{
     *   reason?: string,
     *   idempotencyKey?: string,
     *   signal?: AbortSignal
     * }} [cancelOptions]
     */
    async function cancel(cancelOptions = {}) {
      if (!isPlainObject(cancelOptions)) {
        throw new TypeError("run.cancel(options) expects an options object");
      }
      /** @type {Record<string, unknown>} */
      const body = {};
      if (cancelOptions.reason !== undefined) {
        body.reason = assertNonEmptyString(cancelOptions.reason, "reason");
      }
      /** @type {Record<string, string> | undefined} */
      let headers;
      if (cancelOptions.idempotencyKey !== undefined) {
        headers = {
          "Idempotency-Key": assertHeaderSafeString(
            cancelOptions.idempotencyKey,
            "idempotencyKey"
          ),
        };
      }

      const { status: cancelStatus, data: cancelData, requestId: cancelRequestId } =
        await requestJson({
          method: "POST",
          path: `/runs/${encodedId}/cancel`,
          body,
          headers,
          signal: cancelOptions.signal,
          allowEmpty: true,
        });

      if (cancelData === undefined) {
        return { id: runId, sessionId: data.sessionId, phase: "cancelling" };
      }
      if (!isPlainObject(cancelData)) {
        throw new CloudAgentError("Invalid cancel response: expected JSON object", {
          code: "PROTOCOL_ERROR",
          status: cancelStatus,
          requestId: cancelRequestId,
        });
      }
      return cancelData;
    }

    /**
     * Streams live events over SSE (`GET /runs/{id}/stream?after=<cursor>`).
     * Yields parsed event objects (durable RunEvent records and provisional
     * `{ kind: "text.delta", data: { text } }` events). Terminates cleanly
     * on EOF or after yielding `run.finished`.
     *
     * @param {{ after?: number, signal?: AbortSignal }} [streamOptions]
     */
    function stream(streamOptions = {}) {
      if (!isPlainObject(streamOptions)) {
        throw new TypeError("run.stream(options) expects an options object");
      }
      const after =
        streamOptions.after !== undefined
          ? assertSafeInteger(streamOptions.after, "after", 0)
          : 0;
      const signal = assertOptionalSignal(streamOptions.signal);

      async function* iterateStream() {
        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        /** @type {Record<string, string> | undefined} */
        const extraHeaders = after > 0 ? { "Last-Event-ID": String(after) } : undefined;
        const headers = buildHeaders("text/event-stream", false, extraHeaders);
        const path = `/runs/${encodedId}/stream?after=${after}`;
        const url = `${baseUrl}${path}`;

        let response;
        try {
          response = await fetchImpl(url, {
            method: "GET",
            headers,
            redirect: noRedirect(),
            signal,
          });
        } catch (err) {
          if (signal?.aborted) {
            throw createAbortError(signal);
          }
          if (isAbortError(err)) {
            throw err;
          }
          throw new CloudAgentError(
            `Network error calling GET ${path}: ${err instanceof Error ? err.message : String(err)}`,
            { code: "NETWORK_ERROR", status: null, cause: err }
          );
        }

        const responseRequestId =
          getHeader(response.headers, "x-request-id") ??
          getHeader(response.headers, "request-id");
        const retryAfterMs = parseRetryAfterMs(getHeader(response.headers, "retry-after"));

        if (!response.ok) {
          let payload;
          try {
            payload = await readResponsePayload(response);
          } catch {
            payload = { hasBody: false };
          }
          throw buildHttpError(
            payload.parseError ? undefined : payload.json,
            response.status,
            response.statusText ?? "",
            payload.text,
            retryAfterMs,
            responseRequestId
          );
        }

        if (!response.body || typeof response.body.getReader !== "function") {
          throw new CloudAgentError(`Expected readable SSE body from GET ${path}`, {
            code: "PROTOCOL_ERROR",
            status: response.status,
            requestId: responseRequestId,
          });
        }

        try {
          for await (const frame of parseSseStream(response.body, signal)) {
            if (signal?.aborted) {
              throw createAbortError(signal);
            }
            let parsed;
            try {
              parsed = JSON.parse(frame.data);
            } catch (parseError) {
              throw new CloudAgentError(`Invalid JSON in SSE frame from GET ${path}`, {
                code: "PROTOCOL_ERROR",
                status: response.status,
                requestId: responseRequestId,
                cause: parseError,
              });
            }
            const record =
              isPlainObject(parsed) &&
              typeof parsed.kind !== "string" &&
              typeof frame.event === "string" &&
              frame.event.length > 0 &&
              frame.event !== "message"
                ? { ...parsed, kind: frame.event }
                : parsed;
            yield record;
            if (isPlainObject(record) && record.kind === "run.finished") {
              return;
            }
          }
        } catch (err) {
          if (signal?.aborted) {
            throw createAbortError(signal);
          }
          throw err;
        }
      }

      return iterateStream();
    }

    /**
     * Waits for the run to finish using `stream()` when available (with automatic
     * fallback to bounded `pollResult()` on 404/405/501).
     *
     * @param {{
     *   maxWaitMs?: number,
     *   pollIntervalMs?: number,
     *   useStream?: boolean,
     *   signal?: AbortSignal,
     *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
     * }} [waitOptions]
     */
    async function wait(waitOptions = {}) {
      if (!isPlainObject(waitOptions)) {
        throw new TypeError("run.wait(options) expects an options object");
      }
      const maxWaitMs =
        waitOptions.maxWaitMs !== undefined
          ? assertSafeInteger(waitOptions.maxWaitMs, "maxWaitMs", 0)
          : 300_000;
      const pollIntervalMs =
        waitOptions.pollIntervalMs !== undefined
          ? assertSafeInteger(waitOptions.pollIntervalMs, "pollIntervalMs", 0)
          : 500;
      const useStream = waitOptions.useStream !== false;
      const signal = assertOptionalSignal(waitOptions.signal);
      const sleepImpl = waitOptions.sleep ?? defaultSleep;
      if (typeof sleepImpl !== "function") {
        throw new TypeError("sleep must be a function");
      }

      const deadline = Date.now() + maxWaitMs;
      const initial = await result({ signal });
      if (!initial.pending) {
        return initial;
      }

      const remainingPoll = async () => {
        const remainingMs = Math.max(0, deadline - Date.now());
        if (remainingMs <= 0) {
          return result({ signal });
        }
        const maxAttempts = Math.max(
          1,
          Math.ceil(remainingMs / Math.max(1, pollIntervalMs)) + 1
        );
        return pollResult({
          maxAttempts,
          maxWaitMs: remainingMs,
          pollIntervalMs,
          signal,
          sleep: sleepImpl,
        });
      };

      if (!useStream) {
        return remainingPoll();
      }

      const remainingMs = Math.max(0, deadline - Date.now());
      if (remainingMs <= 0) {
        return initial;
      }

      const streamController = new AbortController();
      let timedOut = false;
      const onUserAbort = () => {
        streamController.abort(createAbortError(signal));
      };
      signal?.addEventListener("abort", onUserAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        streamController.abort(new DOMException("Wait timeout elapsed.", "AbortError"));
      }, remainingMs);

      let fallbackToPoll = false;
      let sawFinished = false;
      try {
        for await (const event of stream({ after: 0, signal: streamController.signal })) {
          if (isPlainObject(event) && event.kind === "run.finished") {
            sawFinished = true;
            break;
          }
        }
      } catch (err) {
        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        if (timedOut) {
          return result({ signal });
        }
        if (
          isCloudAgentError(err) &&
          (err.status === 404 || err.status === 405 || err.status === 501)
        ) {
          fallbackToPoll = true;
        } else {
          throw err;
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onUserAbort);
      }

      if (fallbackToPoll) {
        return remainingPoll();
      }

      const current = await result({ signal });
      if (!current.pending || sawFinished) {
        return current;
      }
      return remainingPoll();
    }

    /**
     * Continues this run with a follow-up spec (`POST /runs/{id}/handoff`).
     *
     * @param {Record<string, unknown>} spec
     * @param {{ idempotencyKey: string, signal?: AbortSignal }} handoffOptions
     */
    async function handoff(spec, handoffOptions) {
      if (!isPlainObject(spec)) {
        throw new TypeError("run.handoff(spec, { idempotencyKey }) requires a plain object spec");
      }
      if (!isPlainObject(handoffOptions)) {
        throw new TypeError("run.handoff requires options with { idempotencyKey }");
      }
      const idempotencyKey = launchKey(handoffOptions.idempotencyKey);

      const { status: handoffStatus, data: handoffData, requestId: handoffRequestId } =
        await requestJson({
          method: "POST",
          path: `/runs/${encodedId}/handoff`,
          body: { spec },
          headers: {
            "Idempotency-Key": idempotencyKey,
          },
          signal: handoffOptions.signal,
        });
      return createRunHandle(handoffData, handoffStatus, handoffRequestId);
    }

    /**
     * Interrupts an in-flight operation (`POST /runs/{id}/interrupt`).
     *
     * @param {string} operationId
     * @param {{ signal?: AbortSignal }} [interruptOptions]
     */
    async function interrupt(operationId, interruptOptions = {}) {
      const opId = assertNonEmptyString(operationId, "operationId");
      if (!isPlainObject(interruptOptions)) {
        throw new TypeError("run.interrupt(operationId, options) expects an options object");
      }
      const { status: intStatus, data: intData, requestId: intRequestId } =
        await requestJson({
          method: "POST",
          path: `/runs/${encodedId}/interrupt`,
          body: { operationId: opId },
          signal: interruptOptions.signal,
          allowEmpty: true,
        });
      if (intData === undefined) {
        return { id: runId, sessionId: data.sessionId, operationId: opId, interrupted: true };
      }
      if (!isPlainObject(intData)) {
        throw new CloudAgentError("Invalid interrupt response: expected JSON object", {
          code: "PROTOCOL_ERROR",
          status: intStatus,
          requestId: intRequestId,
        });
      }
      return intData;
    }

    /**
     * Fetches the latest run state (`GET /runs/{id}`) and returns a fresh handle.
     *
     * @param {{ signal?: AbortSignal }} [refreshOptions]
     */
    async function refresh(refreshOptions = {}) {
      return runs.get(runId, refreshOptions);
    }

    return Object.freeze({
      id: data.id,
      sessionId: data.sessionId,
      phase: data.phase,
      snapshot,
      events,
      stream,
      result,
      pollResult,
      wait,
      handoff,
      interrupt,
      cancel,
      refresh,
    });
  }

  const plans = Object.freeze({
    /**
     * Resolves a nested RunSpec without allocating compute (`POST /plans`).
     * Both ready (`ready: true`) and rejected (`ready: false`) plans are returned.
     *
     * @param {Record<string, unknown>} spec
     * @param {{ signal?: AbortSignal }} [callOptions]
     */
    async resolve(spec, callOptions = {}) {
      if (!isPlainObject(spec)) {
        throw new TypeError("plans.resolve(spec) requires a plain object spec");
      }
      if (!isPlainObject(callOptions)) {
        throw new TypeError("plans.resolve(spec, options) expects an options object");
      }
      const { status, data, requestId } = await requestJson({
        method: "POST",
        path: "/plans",
        body: spec,
        signal: callOptions.signal,
      });
      return validatePlanPayload(data, status, requestId);
    },

    /**
     * Retrieves an existing plan by ID (`GET /plans/{id}`).
     *
     * @param {string} id
     * @param {{ signal?: AbortSignal }} [callOptions]
     */
    async get(id, callOptions = {}) {
      const planId = assertNonEmptyString(id, "id");
      if (!isPlainObject(callOptions)) {
        throw new TypeError("plans.get(id, options) expects an options object");
      }
      const { status, data, requestId } = await requestJson({
        method: "GET",
        path: `/plans/${encodeURIComponent(planId)}`,
        signal: callOptions.signal,
      });
      return validatePlanPayload(data, status, requestId);
    },
  });

  const runs = Object.freeze({
    /**
     * Lists run summaries (`GET /runs`), optionally filtered by `phase` and `limit`.
     *
     * @param {{ phase?: string, limit?: number, signal?: AbortSignal }} [listOptions]
     */
    async list(listOptions = {}) {
      if (!isPlainObject(listOptions)) {
        throw new TypeError("runs.list(options) expects an options object");
      }
      const params = new URLSearchParams();
      if (listOptions.phase !== undefined) {
        params.set("phase", assertNonEmptyString(listOptions.phase, "phase"));
      }
      if (listOptions.limit !== undefined) {
        params.set("limit", String(assertSafeInteger(listOptions.limit, "limit", 1)));
      }
      const qs = params.toString();
      const path = qs.length > 0 ? `/runs?${qs}` : "/runs";
      const { status, data, requestId } = await requestJson({
        method: "GET",
        path,
        signal: listOptions.signal,
      });
      if (!isPlainObject(data) || !Array.isArray(data.runs)) {
        throw new CloudAgentError("Invalid runs list response: expected { runs: [...] }", {
          code: "PROTOCOL_ERROR",
          status,
          requestId,
        });
      }
      return Object.freeze(data.runs.map((item) => validateRunSummary(item, status, requestId)));
    },

    /**
     * Starts a run from a ready plan (`POST /runs` with `Idempotency-Key` header).
     *
     * @param {{ planId: string, digest: string }} input
     * @param {{ idempotencyKey: string, signal?: AbortSignal }} startOptions
     */
    async start(input, startOptions) {
      if (!isPlainObject(input)) {
        throw new TypeError("runs.start({ planId, digest }, { idempotencyKey }) requires an input object");
      }
      const planId = assertNonEmptyString(input.planId, "planId");
      const digest = assertNonEmptyString(input.digest, "digest");

      if (!isPlainObject(startOptions)) {
        throw new TypeError("runs.start requires options with { idempotencyKey }");
      }
      const idempotencyKey = launchKey(startOptions.idempotencyKey);

      const { status, data, requestId } = await requestJson({
        method: "POST",
        path: "/runs",
        body: { planId, digest },
        headers: {
          "Idempotency-Key": idempotencyKey,
        },
        signal: startOptions.signal,
      });
      return createRunHandle(data, status, requestId);
    },

    /**
     * Fetches a run handle by ID (`GET /runs/{id}`).
     *
     * @param {string} id
     * @param {{ signal?: AbortSignal }} [callOptions]
     */
    async get(id, callOptions = {}) {
      const runId = assertNonEmptyString(id, "id");
      if (!isPlainObject(callOptions)) {
        throw new TypeError("runs.get(id, options) expects an options object");
      }
      const { status, data, requestId } = await requestJson({
        method: "GET",
        path: `/runs/${encodeURIComponent(runId)}`,
        signal: callOptions.signal,
      });
      return createRunHandle(data, status, requestId, runId);
    },

    /**
     * Recovers a run handle by its original launch idempotency key (`GET /runs/by-key/{key}`).
     *
     * @param {string} idempotencyKey
     * @param {{ signal?: AbortSignal }} [callOptions]
     */
    async getByKey(idempotencyKey, callOptions = {}) {
      const key = launchKey(idempotencyKey);
      if (!isPlainObject(callOptions)) {
        throw new TypeError("runs.getByKey(key, options) expects an options object");
      }
      const { status, data, requestId } = await requestJson({
        method: "GET",
        path: `/runs/by-key/${encodeURIComponent(key)}`,
        signal: callOptions.signal,
      });
      return createRunHandle(data, status, requestId);
    },
  });

  /**
   * Resolves a plan and starts the run in two calls. Throws a {@link CloudAgentError}
   * with `code: "PLAN_REJECTED"` (and `details.plan`) if `plan.ready` is false or
   * `code: "CONSENT_REQUIRED"` if `plan.requiredConsents` is non-empty.
   *
   * @param {Record<string, unknown>} spec
   * @param {{ idempotencyKey: string, signal?: AbortSignal }} runOptions
   */
  async function run(spec, runOptions) {
    if (!isPlainObject(runOptions)) {
      throw new TypeError("client.run(spec, { idempotencyKey }) requires options with idempotencyKey");
    }
    const idempotencyKey = launchKey(runOptions.idempotencyKey);
    const signal = assertOptionalSignal(runOptions.signal);

    const plan = await plans.resolve(spec, { signal });
    if (!plan.ready) {
      throw new CloudAgentError("Plan was rejected during resolution", {
        code: "PLAN_REJECTED",
        status: null,
        details: { plan },
      });
    }
    if (Array.isArray(plan.requiredConsents) && plan.requiredConsents.length > 0) {
      throw new CloudAgentError("Plan requires explicit consent before launch", {
        code: "CONSENT_REQUIRED",
        status: null,
        details: { plan, requiredConsents: plan.requiredConsents },
      });
    }
    return runs.start(
      { planId: plan.id, digest: plan.digest },
      { idempotencyKey, signal }
    );
  }

  return Object.freeze({
    plans,
    runs,
    run,
  });
}
