import { noRedirect } from "../client/redirect.mjs";
/**
 * Bounded, redirect-free, single-attempt HTTP JSON transport for model providers.
 * Never logs or propagates secrets, raw upstream errors, or response body text.
 */

export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
// A stream repeats its JSON framing for every token, roughly 450 bytes for one
// reasoning token, and only the merged reply is kept.
export const MAX_STREAM_BYTES = 32 * 1024 * 1024;
export const MAX_STREAM_MS = 10 * 60_000;

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Structured error thrown by provider adapters.
 * Guarantees that neither API keys nor raw upstream response text are embedded.
 */
export class ProviderError extends Error {
  /**
   * @param {string} message
   * @param {{
   *   code: string,
   *   status?: number | null,
   *   provider?: string,
   *   requestId?: string,
   *   retryAfterMs?: number
   * }} options
   */
  constructor(message, options) {
    super(message);
    this.name = "ProviderError";
    this.code = options.code;
    this.status = typeof options.status === "number" ? options.status : null;
    this.provider = options.provider;
    if (options.requestId !== undefined) {
      this.requestId = options.requestId;
    }
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

/**
 * @param {unknown} value
 * @returns {value is ProviderError}
 */
export function isProviderError(value) {
  return value instanceof ProviderError;
}

/**
 * Case-insensitive header lookup supporting both standard Headers and plain objects.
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
 * Extracts a safe request ID header if it matches a strict ASCII token pattern
 * and does not overlap with the API key.
 *
 * @param {unknown} headers
 * @param {string} apiKey
 * @returns {string | undefined}
 */
function extractSafeRequestId(headers, apiKey) {
  const candidate =
    getHeader(headers, "x-request-id") ?? getHeader(headers, "request-id");
  if (candidate === undefined) return undefined;
  const trimmed = candidate.trim();
  if (!SAFE_REQUEST_ID.test(trimmed)) return undefined;
  if (apiKey && (trimmed.includes(apiKey) || apiKey.includes(trimmed))) return undefined;
  return trimmed;
}

/**
 * Best-effort cancellation of an unread response stream to release sockets.
 *
 * @param {unknown} response
 */
function discardBody(response) {
  try {
    const body = /** @type {{ body?: { cancel?: () => unknown } } | null} */ (response)?.body;
    if (body && typeof body.cancel === "function") {
      Promise.resolve(body.cancel()).catch(() => {});
    }
  } catch {
    // Ignore cleanup errors.
  }
}

/**
 * Races an async operation against an AbortSignal so slow mocks or stalled streams
 * cannot outlive a timeout or caller cancellation.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @param {() => ProviderError} makeAbortError
 * @returns {Promise<T>}
 */
function raceWithAbort(promise, signal, makeAbortError) {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(makeAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Checks whether a fetch rejection originated from a rejected redirect.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isRedirectRejection(err) {
  let current = err;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const msg = /** @type {{ message?: unknown }} */ (current).message;
    if (typeof msg === "string" && /redirect/i.test(msg)) {
      return true;
    }
    current = /** @type {{ cause?: unknown }} */ (current).cause;
  }
  return false;
}

/**
 * Reads a response body as UTF-8 text while strictly enforcing `maxBytes`.
 *
 * @param {Response} response
 * @param {{
 *   maxBytes: number,
 *   signal: AbortSignal,
 *   makeAbortError: () => ProviderError,
 *   providerId: string,
 *   requestId?: string
 * }} opts
 * @returns {Promise<string>}
 */
async function readBoundedText(response, { stream, onChunk, maxBytes, signal, makeAbortError, providerId, requestId }) {
  const status = response.status;
  const contentLengthHeader = getHeader(response.headers, "content-length");
  if (contentLengthHeader !== undefined) {
    const trimmed = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmed)) {
      const declaredBytes = Number(trimmed);
      if (!Number.isSafeInteger(declaredBytes) || declaredBytes > maxBytes) {
        discardBody(response);
        throw new ProviderError(`Provider '${providerId}' response exceeded maximum size`, {
          code: "RESPONSE_TOO_LARGE",
          status,
          provider: providerId,
          requestId,
        });
      }
    }
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await raceWithAbort(reader.read(), signal, makeAbortError);
        if (done) break;
        if (value === undefined || value === null) continue;
        const chunk =
          value instanceof Uint8Array
            ? value
            : typeof value === "string"
              ? Buffer.from(value, "utf8")
              : new Uint8Array(value);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          throw new ProviderError(`Provider '${providerId}' response exceeded maximum size`, {
            code: "RESPONSE_TOO_LARGE",
            status,
            provider: providerId,
            requestId,
          });
        }
        onChunk?.();
        if (stream) stream.write(chunk);
        else chunks.push(chunk);
      }
    } catch (err) {
      try {
        Promise.resolve(reader.cancel()).catch(() => {});
      } catch {
        // Ignore cancel failure.
      }
      if (isProviderError(err)) throw err;
      if (signal.aborted) throw makeAbortError();
      throw new ProviderError(`Failed to read response from provider '${providerId}'`, {
        code: "NETWORK_ERROR",
        status,
        provider: providerId,
        requestId,
      });
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release failure.
      }
    }

    if (stream) {
      try { return stream.end() } catch {
        throw new ProviderError("Incomplete inference stream", { code: "INVALID_RESPONSE", provider: providerId })
      }
    }
    const merged = Buffer.concat(chunks, totalBytes);
    try {
      return decoder.decode(merged);
    } catch {
      throw new ProviderError(`Provider '${providerId}' returned invalid UTF-8 response`, {
        code: "INVALID_RESPONSE",
        status,
        provider: providerId,
        requestId,
      });
    }
  }

  if (typeof response.arrayBuffer === "function") {
    let buffer;
    try {
      buffer = await raceWithAbort(response.arrayBuffer(), signal, makeAbortError);
    } catch (err) {
      if (isProviderError(err)) throw err;
      if (signal.aborted) throw makeAbortError();
      throw new ProviderError(`Failed to read response from provider '${providerId}'`, {
        code: "NETWORK_ERROR",
        status,
        provider: providerId,
        requestId,
      });
    }
    if (buffer.byteLength > maxBytes) {
      throw new ProviderError(`Provider '${providerId}' response exceeded maximum size`, {
        code: "RESPONSE_TOO_LARGE",
        status,
        provider: providerId,
        requestId,
      });
    }
    try {
      return decoder.decode(new Uint8Array(buffer));
    } catch {
      throw new ProviderError(`Provider '${providerId}' returned invalid UTF-8 response`, {
        code: "INVALID_RESPONSE",
        status,
        provider: providerId,
        requestId,
      });
    }
  }

  if (typeof response.text === "function") {
    let text;
    try {
      text = await raceWithAbort(response.text(), signal, makeAbortError);
    } catch (err) {
      if (isProviderError(err)) throw err;
      if (signal.aborted) throw makeAbortError();
      throw new ProviderError(`Failed to read response from provider '${providerId}'`, {
        code: "NETWORK_ERROR",
        status,
        provider: providerId,
        requestId,
      });
    }
    if (typeof text !== "string") {
      throw new ProviderError(`Provider '${providerId}' returned non-text response`, {
        code: "INVALID_RESPONSE",
        status,
        provider: providerId,
        requestId,
      });
    }
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ProviderError(`Provider '${providerId}' response exceeded maximum size`, {
        code: "RESPONSE_TOO_LARGE",
        status,
        provider: providerId,
        requestId,
      });
    }
    return text;
  }

  if (typeof response.json === "function") {
    let parsed;
    try {
      parsed = await raceWithAbort(response.json(), signal, makeAbortError);
    } catch (err) {
      if (isProviderError(err)) throw err;
      if (signal.aborted) throw makeAbortError();
      throw new ProviderError(`Provider '${providerId}' returned malformed JSON`, {
        code: "INVALID_RESPONSE",
        status,
        provider: providerId,
        requestId,
      });
    }
    const serialized = JSON.stringify(parsed);
    if (typeof serialized !== "string") {
      throw new ProviderError(`Provider '${providerId}' returned malformed JSON`, {
        code: "INVALID_RESPONSE",
        status,
        provider: providerId,
        requestId,
      });
    }
    if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
      throw new ProviderError(`Provider '${providerId}' response exceeded maximum size`, {
        code: "RESPONSE_TOO_LARGE",
        status,
        provider: providerId,
        requestId,
      });
    }
    return serialized;
  }

  throw new ProviderError(`Provider '${providerId}' returned an unreadable response`, {
    code: "INVALID_RESPONSE",
    status,
    provider: providerId,
    requestId,
  });
}

/**
 * Maps a non-200 HTTP status to a structured ProviderError code.
 *
 * @param {number} status
 * @returns {string}
 */
function classifyHttpStatus(status) {
  if (status === 401 || status === 403) return "AUTH_ERROR";
  if (status === 429) return "RATE_LIMITED";
  if (status >= 500 && status <= 599) return "UPSTREAM_ERROR";
  return "HTTP_ERROR";
}

/**
 * Executes a single bounded, redirect-free JSON POST request.
 * No retries are performed on any failure.
 *
 * With `stream`, `timeoutMs` limits each silence rather than the whole reply,
 * which may run for up to MAX_STREAM_MS (or `timeoutMs`, if that is longer).
 *
 * @param {{
 *   url: string,
 *   providerId: string,
 *   apiKey?: string,
 *   body: Record<string, unknown>,
 *   fetchImpl: typeof globalThis.fetch,
 *   timeoutMs: number,
 *   signal?: AbortSignal,
 *   headers?: Record<string, string>,
 *   stream?: { write(chunk: Uint8Array): void, end(): unknown },
 *   maxRequestBytes?: number,
 *   maxResponseBytes?: number
 * }} params
 * @returns {Promise<{ data: unknown, requestId?: string }>}
 */
export async function postJson({
  url,
  providerId,
  apiKey,
  body,
  fetchImpl,
  timeoutMs,
  signal: userSignal,
  headers = apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` },
  stream,
  maxRequestBytes = MAX_REQUEST_BYTES,
  maxResponseBytes = stream ? MAX_STREAM_BYTES : MAX_RESPONSE_BYTES,
}) {
  if (userSignal?.aborted) {
    throw new ProviderError(`Request to provider '${providerId}' was aborted`, {
      code: "ABORTED",
      provider: providerId,
    });
  }

  const serializedBody = JSON.stringify(body);
  if (Buffer.byteLength(serializedBody, "utf8") > maxRequestBytes) {
    throw new ProviderError(`Request payload for provider '${providerId}' exceeded maximum size`, {
      code: "REQUEST_TOO_LARGE",
      provider: providerId,
    });
  }

  const controller = new AbortController();
  let timedOut = false;
  let userAborted = false;
  let expiredAfter = timeoutMs;

  const makeAbortError = () => {
    if (userAborted || userSignal?.aborted) {
      return new ProviderError(`Request to provider '${providerId}' was aborted`, {
        code: "ABORTED",
        provider: providerId,
      });
    }
    return new ProviderError(`Request to provider '${providerId}' timed out after ${expiredAfter}ms`, {
      code: "TIMEOUT",
      provider: providerId,
    });
  };

  /** @type {(() => void) | undefined} */
  let cleanupUserListener;
  if (userSignal) {
    const onUserAbort = () => {
      userAborted = true;
      controller.abort();
    };
    userSignal.addEventListener("abort", onUserAbort, { once: true });
    cleanupUserListener = () => {
      userSignal.removeEventListener("abort", onUserAbort);
    };
  }

  const expireAfter = (ms) => setTimeout(() => {
    timedOut = true;
    expiredAfter = ms;
    controller.abort();
  }, ms);
  let timer = expireAfter(timeoutMs);
  const ceiling = stream ? expireAfter(Math.max(timeoutMs, MAX_STREAM_MS)) : undefined;
  const onChunk = stream && (() => {
    clearTimeout(timer);
    timer = expireAfter(timeoutMs);
  });

  try {
    let response;
    try {
      const fetchPromise = Promise.resolve().then(() =>
        fetchImpl(url, {
          method: "POST",
          headers: {
            Accept: stream ? "text/event-stream" : "application/json",
            "Content-Type": "application/json",
            ...headers,
          },
          body: serializedBody,
          redirect: noRedirect(),
          signal: controller.signal,
        })
      );
      response = await raceWithAbort(fetchPromise, controller.signal, makeAbortError);
    } catch (err) {
      if (isProviderError(err)) throw err;
      if (userAborted || userSignal?.aborted || timedOut) {
        throw makeAbortError();
      }
      if (isRedirectRejection(err)) {
        throw new ProviderError(`Redirects are not allowed for provider '${providerId}'`, {
          code: "REDIRECT_NOT_ALLOWED",
          provider: providerId,
        });
      }
      throw new ProviderError(`Network request to provider '${providerId}' failed`, {
        code: "NETWORK_ERROR",
        provider: providerId,
      });
    }

    if (!response || typeof response !== "object" || typeof response.status !== "number") {
      throw new ProviderError(`Provider '${providerId}' returned an invalid response object`, {
        code: "INVALID_RESPONSE",
        provider: providerId,
      });
    }

    const requestId = extractSafeRequestId(response.headers, apiKey);

    if (
      response.redirected === true ||
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      discardBody(response);
      throw new ProviderError(`Redirects are not allowed for provider '${providerId}'`, {
        code: "REDIRECT_NOT_ALLOWED",
        status: response.status,
        provider: providerId,
        requestId,
      });
    }

    if (response.status !== 200) {
      discardBody(response);
      const wait = getHeader(response.headers, "retry-after");
      throw new ProviderError(
        `Provider '${providerId}' returned HTTP ${response.status}`,
        {
          code: classifyHttpStatus(response.status),
          status: response.status,
          provider: providerId,
          requestId,
          // Only the delay-seconds form. A date would depend on clock agreement.
          ...(wait && /^\d{1,5}$/.test(wait) ? { retryAfterMs: Number(wait) * 1000 } : {}),
        }
      );
    }

    if (stream && !response.body?.getReader) {
      throw new ProviderError("Expected streaming body", { code: "INVALID_RESPONSE", provider: providerId })
    }
    const rawText = await readBoundedText(response, {
      stream,
      onChunk: onChunk || undefined,
      maxBytes: maxResponseBytes,
      signal: controller.signal,
      makeAbortError,
      providerId,
      requestId,
    });

    if (stream) return { data: rawText, requestId };
    if (rawText.trim().length === 0) {
      throw new ProviderError(`Provider '${providerId}' returned an empty response body`, {
        code: "INVALID_RESPONSE",
        status: 200,
        provider: providerId,
        requestId,
      });
    }

    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      // Never propagate SyntaxError message or cause, which may quote response text.
      throw new ProviderError(`Provider '${providerId}' returned malformed JSON`, {
        code: "INVALID_RESPONSE",
        status: 200,
        provider: providerId,
        requestId,
      });
    }

    return { data, requestId };
  } finally {
    clearTimeout(timer);
    clearTimeout(ceiling);
    if (cleanupUserListener) {
      cleanupUserListener();
    }
  }
}
