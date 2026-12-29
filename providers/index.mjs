/**
 * Dependency-free Node 22 ESM tool-calling adapters for the built-in Blood
 * harness. Chat Completions is the shared shape. Providers with another wire
 * format translate to and from it, so validation lives in one place.
 */

export {
  createProviderRouter,
  ROUTER_STRATEGIES,
  DEFAULT_RETRY_STATUSES,
  DEFAULT_RETRY_CODES,
} from "./router.mjs";
import { PROVIDER_PRESETS } from "./presets.mjs";
export { PROVIDER_PRESETS, SUPPORTED_PROVIDERS, parseModelSpec } from "./presets.mjs";
import { anthropic } from "./anthropic.mjs";
import { google } from "./google.mjs";
import { responses } from "./responses.mjs";
import { completionStream } from "./stream.mjs";
import {
  HARNESS_TOOLS,
  MAX_TOOL_CALLS,
  buildMessages,
  buildTools,
  isPlainObject,
  parseCompletionResponse,
} from "./schema.mjs";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  ProviderError,
  isProviderError,
  postJson,
} from "./transport.mjs";

export {
  DEFAULT_TIMEOUT_MS,
  HARNESS_TOOLS,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  ProviderError,
  isProviderError,
};

const ENDPOINTS = Object.freeze({
  "openai-direct": "https://api.openai.com/v1/chat/completions",
  "vercel-gateway": "https://ai-gateway.vercel.sh/v1/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
});

/** Providers whose wire format is not Chat Completions. */
const TRANSLATORS = Object.freeze({ anthropic, google, "openai-responses": responses });

const FLAGS = Object.freeze([
  "parallelReads", "finalOnly", "preserveReasoning", "writeFile", "deleteFile", "glob",
  "lineReads", "optionalPatchDigest", "multiTool", "recoverableErrors",
]);
// A turn that will be rejected must still be read to the end to learn its usage.
const MAX_REJECTED_TOOL_CALLS = 64;

// Printable ASCII without control chars for headers.
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
// OpenRouter provider slug, optionally with variant/region segments (e.g. "openai", "google-vertex/us-east5").
const UPSTREAM_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/**
 * Validates an API key without echoing its value in error messages.
 *
 * @param {unknown} apiKey
 * @returns {string}
 */
function validateApiKey(apiKey) {
  if (
    typeof apiKey !== "string" ||
    apiKey.trim().length === 0 ||
    apiKey !== apiKey.trim() ||
    CONTROL_CHARS.test(apiKey)
  ) {
    throw new TypeError("apiKey must be a non-empty single-line string without control characters or outer whitespace");
  }
  return apiKey;
}

/**
 * Validates an OpenRouter pinned upstream provider slug.
 *
 * @param {unknown} upstream
 * @returns {string}
 */
function validateUpstream(upstream) {
  if (
    typeof upstream !== "string" ||
    upstream.length === 0 ||
    upstream.length > 128 ||
    upstream !== upstream.trim() ||
    !UPSTREAM_SLUG.test(upstream) ||
    upstream.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new TypeError(
      "upstream must be a valid non-empty OpenRouter provider slug (e.g. 'openai' or 'google-vertex/us-east5')"
    );
  }
  return upstream;
}

/**
 * Validates the API root of an OpenAI-compatible server, such as
 * `http://localhost:11434/v1`, and returns it without a trailing slash.
 *
 * @param {unknown} baseUrl
 * @returns {string}
 */
export function validateBaseUrl(baseUrl) {
  const url = typeof baseUrl === "string" && URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
  const loopback = url?.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !loopback) || url.username || url.password || url.search || url.hash) {
    throw new TypeError(
      "baseUrl must be an https:// URL, or http:// on 127.0.0.1 or localhost, without credentials, query or fragment"
    );
  }
  return url.href.replace(/\/+$/, "");
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {number}
 */
function validatePositiveSafeInteger(value, name) {
  if (typeof value !== "number") {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be an integer >= 1`);
  }
  return value;
}

/**
 * @param {unknown} signal
 * @returns {AbortSignal | undefined}
 */
function validateOptionalSignal(signal) {
  if (signal === undefined) return undefined;
  if (
    signal === null ||
    typeof signal !== "object" ||
    typeof (/** @type {{ aborted?: unknown }} */ (signal).aborted) !== "boolean" ||
    typeof (/** @type {{ addEventListener?: unknown }} */ (signal).addEventListener) !== "function"
  ) {
    throw new TypeError("signal must be an AbortSignal");
  }
  return /** @type {AbortSignal} */ (signal);
}

/**
 * Creates a Blood harness provider adapter. See README.md for the options and
 * results of `complete()`.
 *
 * @param {{
 *   id: "openai-direct" | "openrouter" | "vercel-gateway" | "anthropic" | "openai-responses" | "google" | "openai-compatible" | keyof typeof PROVIDER_PRESETS,
 *   apiKey?: string,
 *   fetch?: typeof globalThis.fetch,
 *   timeoutMs?: number,
 *   upstream?: string,
 *   baseUrl?: string
 * }} options
 */
export function createProvider(options) {
  if (!isPlainObject(options)) {
    throw new TypeError("createProvider(options) requires a plain options object");
  }

  const { id, apiKey, fetch: fetchOption = globalThis.fetch, timeoutMs: timeoutOption, upstream, baseUrl } =
    options;

  const preset = typeof id === "string" && Object.hasOwn(PROVIDER_PRESETS, id) ? PROVIDER_PRESETS[id] : undefined;
  const compatible = id === "openai-compatible" || !!preset;
  if (typeof id !== "string" || (!compatible && !Object.hasOwn(ENDPOINTS, id) && !Object.hasOwn(TRANSLATORS, id))) {
    throw new TypeError("Unsupported provider id");
  }
  const translator = Object.hasOwn(TRANSLATORS, id) ? TRANSLATORS[id] : undefined;
  if (!compatible && baseUrl !== undefined) {
    throw new TypeError("baseUrl is only supported for OpenAI-compatible providers");
  }

  // Local model servers often have no key at all.
  const validatedApiKey = compatible && !preset?.requiresApiKey && apiKey === undefined ? undefined : validateApiKey(apiKey);

  if (typeof fetchOption !== "function") {
    throw new TypeError("fetch must be a function");
  }
  const fetchImpl = fetchOption;

  const timeoutMs =
    timeoutOption !== undefined
      ? validatePositiveSafeInteger(timeoutOption, "timeoutMs")
      : DEFAULT_TIMEOUT_MS;

  /** @type {string | undefined} */
  let pinnedUpstream;
  if (id === "openrouter") {
    pinnedUpstream = validateUpstream(upstream);
  } else if (upstream !== undefined) {
    throw new TypeError("upstream is only supported when id is 'openrouter'");
  }

  const endpointUrl = compatible ? `${validateBaseUrl(baseUrl === undefined ? preset?.baseUrl : baseUrl)}/chat/completions` : ENDPOINTS[id];

  /**
   * Executes one bounded model turn and returns a Blood harness fact plus token
   * usage and the observed model identifier.
   *
   * @param {Record<string, any>} input
   */
  async function complete(input) {
    if (!isPlainObject(input)) {
      throw new TypeError("complete(input) requires a plain options object");
    }

    const {
      model, task, facts, signal: signalOption, maxOutputTokens,
      stream = false, onDelta, turnContext, execAllow, remainingCalls, externalTools, compactAbove
    } = input;
    // finalOnly has always accepted any truthy value.
    const flags = Object.fromEntries(FLAGS.map((name) => [name, name === "finalOnly" ? !!input[name] : input[name] ?? false]));
    if (typeof stream !== "boolean" || Object.values(flags).some((value) => typeof value !== "boolean") ||
        (remainingCalls !== undefined && (!Number.isSafeInteger(remainingCalls) || remainingCalls < 0)) ||
        (compactAbove !== undefined && (!Number.isSafeInteger(compactAbove) || compactAbove < 1)) ||
        (onDelta !== undefined && typeof onDelta !== "function") ||
        (turnContext !== undefined && turnContext !== null && !isPlainObject(turnContext)) ||
        (execAllow !== undefined && execAllow !== null && !Array.isArray(execAllow)) ||
        (externalTools !== undefined && externalTools !== null && !Array.isArray(externalTools))) {
      throw new TypeError("Invalid inference options");
    }

    if (
      typeof model !== "string" ||
      model.trim().length === 0 ||
      CONTROL_CHARS.test(model) ||
      Buffer.byteLength(model, "utf8") > 256
    ) {
      throw new TypeError("model must be a non-empty single-line string (<= 256 bytes)");
    }
    // Gemini puts the model in the URL path.
    if (translator?.validModel && !translator.validModel(model)) throw new TypeError("model is not a valid Gemini model name");

    if (typeof task !== "string" || task.trim().length === 0) {
      throw new TypeError("task must be a non-empty string");
    }

    if (!Array.isArray(facts)) {
      throw new TypeError("facts must be an array");
    }

    const signal = validateOptionalSignal(signalOption);

    const validatedMaxOutputTokens =
      maxOutputTokens !== undefined
        ? validatePositiveSafeInteger(maxOutputTokens, "maxOutputTokens")
        : undefined;

    const options = { ...flags, execAllow: execAllow ?? null, externalTools: externalTools ?? null };
    const { messages, seenCallIds } = buildMessages(task, facts, id, {
      ...options,
      turnContext: turnContext ?? null,
      native: translator !== undefined,
      remainingCalls,
      compactAbove,
    });
    const tools = buildTools(options);
    const { multiTool, preserveReasoning, recoverableErrors } = flags;

    const request = translator
      ? {
          url: translator.url(model, stream),
          headers: translator.headers(validatedApiKey),
          body: translator.body({
            model, messages, tools, multiTool, stream, preserveReasoning, maxOutputTokens: validatedMaxOutputTokens,
          }),
          stream: stream ? translator.stream(onDelta) : undefined,
        }
      : {
          url: endpointUrl,
          body: chatBody({ model, messages, tools, multiTool, stream, maxOutputTokens: validatedMaxOutputTokens }),
          stream: stream
            ? completionStream(onDelta, {
                maxToolCalls: recoverableErrors ? MAX_REJECTED_TOOL_CALLS : multiTool ? MAX_TOOL_CALLS : 1,
              })
            : undefined,
        };

    const { data, requestId } = await postJson({
      ...request,
      providerId: id,
      apiKey: validatedApiKey,
      fetchImpl,
      timeoutMs,
      signal,
    });

    let completion = data;
    if (translator) {
      try {
        completion = translator.toCompletion(data, seenCallIds);
      } catch {
        throw new ProviderError(`Provider '${id}' returned an unexpected response shape`, {
          code: "INVALID_RESPONSE", status: 200, provider: id, requestId,
        });
      }
    } else if (compatible) {
      // Several local servers report "stop" even when the turn is a tool call.
      const choice = data?.choices?.[0];
      if (choice?.finish_reason === "stop" && choice.message?.tool_calls?.length > 0) choice.finish_reason = "tool_calls";
    }

    return parseCompletionResponse(completion, { ...options, providerId: id, seenCallIds, requestId });
  }

  function chatBody({ model, messages, tools, multiTool, stream, maxOutputTokens }) {
    /** @type {Record<string, unknown>} */
    const body = { model, messages, tools, tool_choice: "auto", parallel_tool_calls: multiTool, stream };
    if (stream) body.stream_options = { include_usage: true };
    if (maxOutputTokens !== undefined) {
      body[id === "vercel-gateway" || compatible ? "max_tokens" : "max_completion_tokens"] = maxOutputTokens;
    }
    if (id === "openrouter") body.provider = { only: [pinnedUpstream], allow_fallbacks: false };
    return body;
  }

  return Object.freeze({
    id,
    ...(pinnedUpstream ? { upstream: pinnedUpstream } : {}),
    complete,
  });
}
