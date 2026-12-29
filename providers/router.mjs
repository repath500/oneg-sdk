/**
 * Dependency-free Node 22 ESM Smart Model & Provider Router.
 * Implements the Blood/ONeg Provider interface (`{ id, upstream?, complete }`)
 * with failover, latency/cost/round-robin routing, per-route model overrides,
 * stream-safe failovers, and per-route circuit breakers.
 */

import { createProvider } from "./index.mjs";
import { isPlainObject } from "./schema.mjs";
import { ProviderError } from "./transport.mjs";

export const ROUTER_STRATEGIES = Object.freeze([
  "failover",
  "fastest",
  "cheapest",
  "round-robin",
]);

export const DEFAULT_RETRY_STATUSES = Object.freeze([408, 429, 500, 502, 503, 504]);

export const DEFAULT_RETRY_CODES = Object.freeze([
  "TIMEOUT",
  "NETWORK_ERROR",
  "RATE_LIMITED",
  "SERVER_ERROR",
  "UPSTREAM_ERROR",
  "HTTP_ERROR",
]);

const DEFAULT_FAILURE_THRESHOLD = 2;
const DEFAULT_COOLDOWN_MS = 30_000;
const MIN_COOLDOWN_MS = 100;
const EMA_ALPHA = 0.3;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/**
 * @param {unknown} value
 * @returns {value is { id: string, upstream?: string, complete: (input: Record<string, any>) => Promise<any> }}
 */
function isProviderInstance(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (/** @type {{ id?: unknown }} */ (value).id) === "string" &&
    /** @type {{ id: string }} */ (value).id.trim().length > 0 &&
    typeof (/** @type {{ complete?: unknown }} */ (value).complete) === "function"
  );
}

/**
 * @param {unknown} model
 * @returns {string}
 */
function validateModel(model) {
  if (
    typeof model !== "string" ||
    model.trim().length === 0 ||
    CONTROL_CHARS.test(model) ||
    Buffer.byteLength(model, "utf8") > 256
  ) {
    throw new TypeError("route.model must be a non-empty single-line string (<= 256 bytes)");
  }
  return model;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {number} min
 * @returns {number}
 */
function validateSafeIntegerMin(value, name, min) {
  if (typeof value !== "number") {
    throw new TypeError(`${name} must be an integer >= ${min}`);
  }
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer >= ${min}`);
  }
  return value;
}

/**
 * @param {unknown} entry
 * @param {number} index
 */
function normalizeRoute(entry, index) {
  if (entry === null || typeof entry !== "object") {
    throw new TypeError(`routes[${index}] must be a Provider instance or route config object`);
  }

  let provider;
  let model;
  let label;
  let costPerMillion = Infinity;
  let weight = 1;

  if (isProviderInstance(entry) && !Object.hasOwn(entry, "provider")) {
    provider = entry;
  } else {
    if (!isPlainObject(entry)) {
      throw new TypeError(`routes[${index}] must be a Provider instance or plain route config object`);
    }

    const rawProvider = entry.provider;
    if (isProviderInstance(rawProvider)) {
      provider = rawProvider;
    } else if (isPlainObject(rawProvider)) {
      provider = createProvider(/** @type {any} */ (rawProvider));
    } else {
      throw new TypeError(
        `routes[${index}].provider must be a Provider instance or createProvider() config object`
      );
    }

    if (entry.model !== undefined) {
      model = validateModel(entry.model);
    }

    if (entry.label !== undefined) {
      if (typeof entry.label !== "string" || entry.label.trim().length === 0) {
        throw new TypeError(`routes[${index}].label must be a non-empty string`);
      }
      label = entry.label;
    } else if (entry.id !== undefined) {
      if (typeof entry.id !== "string" || entry.id.trim().length === 0) {
        throw new TypeError(`routes[${index}].id must be a non-empty string`);
      }
      label = entry.id;
    }

    if (entry.costPerMillion !== undefined) {
      if (
        typeof entry.costPerMillion !== "number" ||
        Number.isNaN(entry.costPerMillion) ||
        entry.costPerMillion < 0
      ) {
        throw new TypeError(`routes[${index}].costPerMillion must be a number >= 0`);
      }
      costPerMillion = entry.costPerMillion;
    }

    if (entry.weight !== undefined) {
      if (
        typeof entry.weight !== "number" ||
        !Number.isFinite(entry.weight) ||
        entry.weight <= 0
      ) {
        throw new TypeError(`routes[${index}].weight must be a finite number > 0`);
      }
      weight = entry.weight;
    }
  }

  const resolvedLabel = label ?? `${provider.id}${model ? `/${model}` : ""}`;

  return {
    index,
    provider,
    providerId: provider.id,
    model,
    label: resolvedLabel,
    costPerMillion,
    weight,
    calls: 0,
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    emaLatencyMs: /** @type {number | null} */ (null),
    lastErrorCode: /** @type {string | null} */ (null),
    circuit: /** @type {"closed" | "open" | "half-open"} */ ("closed"),
    openUntil: /** @type {number | null} */ (null),
    currentWeight: 0,
  };
}

/**
 * Extracts a numeric HTTP status (100..599) from an error object if present.
 *
 * @param {unknown} error
 * @returns {number | null}
 */
function extractHttpStatus(error) {
  if (!error || typeof error !== "object") return null;
  const candidate =
    typeof (/** @type {{ status?: unknown }} */ (error).status) === "number"
      ? /** @type {{ status: number }} */ (error).status
      : typeof (/** @type {{ statusCode?: unknown }} */ (error).statusCode) === "number"
        ? /** @type {{ statusCode: number }} */ (error).statusCode
        : null;
  if (candidate !== null && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
    return candidate;
  }
  return null;
}

/**
 * Extracts a compact error code string for route telemetry.
 *
 * @param {unknown} error
 * @returns {string}
 */
function extractErrorCodeForStats(error) {
  if (error && typeof error === "object") {
    const code = /** @type {{ code?: unknown }} */ (error).code;
    if (typeof code === "string" && code.length > 0) return code;
    const status = extractHttpStatus(error);
    if (status !== null) return `HTTP_${status}`;
    const name = /** @type {{ name?: unknown }} */ (error).name;
    if (typeof name === "string" && name.length > 0) return name;
  }
  return "UNKNOWN_ERROR";
}

/**
 * @param {unknown} error
 * @param {AbortSignal | undefined} signal
 * @returns {boolean}
 */
function isAbortError(error, signal) {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const name = /** @type {{ name?: unknown }} */ (error).name;
  const code = /** @type {{ code?: unknown }} */ (error).code;
  return name === "AbortError" || code === "ABORTED";
}

/**
 * @param {ReturnType<typeof normalizeRoute>} route
 * @param {number} currentTime
 * @returns {"closed" | "open" | "half-open"}
 */
function getEffectiveCircuit(route, currentTime) {
  if (route.circuit === "open") {
    if (route.openUntil !== null && currentTime >= route.openUntil) {
      return "half-open";
    }
    return "open";
  }
  return route.circuit;
}

/**
 * Compares two routes by EMA latency, placing untried routes (`null`) first so
 * every healthy route gets measured before settling on a winner.
 *
 * @param {ReturnType<typeof normalizeRoute>} a
 * @param {ReturnType<typeof normalizeRoute>} b
 * @returns {number}
 */
function compareByLatency(a, b) {
  if (a.emaLatencyMs === null && b.emaLatencyMs === null) {
    return a.index - b.index;
  }
  if (a.emaLatencyMs === null) return -1;
  if (b.emaLatencyMs === null) return 1;
  if (a.emaLatencyMs !== b.emaLatencyMs) {
    return a.emaLatencyMs - b.emaLatencyMs;
  }
  return a.index - b.index;
}

/**
 * Creates a smart model & provider router implementing the Blood/ONeg Provider
 * interface (`{ id, upstream?, complete }`) plus `stats()` and `reset()`.
 *
 * @param {{
 *   routes: Array<
 *     | { id: string, upstream?: string, complete: (input: Record<string, any>) => Promise<any> }
 *     | {
 *         provider: { id: string, upstream?: string, complete: (input: Record<string, any>) => Promise<any> } | Record<string, any>,
 *         model?: string,
 *         id?: string,
 *         label?: string,
 *         costPerMillion?: number,
 *         weight?: number
 *       }
 *   >,
 *   strategy?: "failover" | "fastest" | "cheapest" | "round-robin",
 *   retryStatuses?: number[],
 *   retryCodes?: string[],
 *   failureThreshold?: number,
 *   cooldownMs?: number,
 *   now?: () => number,
 *   onFailover?: (info: { from: string, to: string, error: unknown, attempt: number }) => void
 * }} options
 */
export function createProviderRouter(options) {
  if (!isPlainObject(options)) {
    throw new TypeError("createProviderRouter(options) requires a plain options object");
  }

  const {
    routes: rawRoutes,
    strategy = "failover",
    retryStatuses = DEFAULT_RETRY_STATUSES,
    retryCodes = DEFAULT_RETRY_CODES,
    failureThreshold: failureThresholdOption = DEFAULT_FAILURE_THRESHOLD,
    cooldownMs: cooldownMsOption = DEFAULT_COOLDOWN_MS,
    now = Date.now,
    onFailover,
  } = options;

  if (!Array.isArray(rawRoutes) || rawRoutes.length === 0) {
    throw new TypeError("routes must be a non-empty array");
  }

  if (typeof strategy !== "string" || !ROUTER_STRATEGIES.includes(/** @type {any} */ (strategy))) {
    throw new TypeError(
      `strategy must be one of: ${ROUTER_STRATEGIES.join(", ")}`
    );
  }

  if (!Array.isArray(retryStatuses)) {
    throw new TypeError("retryStatuses must be an array of HTTP status codes");
  }
  const retryStatusSet = new Set();
  for (const status of retryStatuses) {
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
      throw new TypeError("retryStatuses entries must be HTTP status integers between 100 and 599");
    }
    retryStatusSet.add(status);
  }

  if (!Array.isArray(retryCodes)) {
    throw new TypeError("retryCodes must be an array of error code strings");
  }
  const retryCodeSet = new Set();
  for (const code of retryCodes) {
    if (typeof code !== "string" || code.trim().length === 0) {
      throw new TypeError("retryCodes entries must be non-empty strings");
    }
    retryCodeSet.add(code);
  }

  const failureThreshold = validateSafeIntegerMin(failureThresholdOption, "failureThreshold", 1);
  const cooldownMs = validateSafeIntegerMin(cooldownMsOption, "cooldownMs", MIN_COOLDOWN_MS);

  if (typeof now !== "function") {
    throw new TypeError("now must be a function");
  }

  if (onFailover !== undefined && typeof onFailover !== "function") {
    throw new TypeError("onFailover must be a function");
  }

  const routes = rawRoutes.map((entry, index) => normalizeRoute(entry, index));
  const primary = routes[0];
  const hasUniformWeights = routes.every((r) => r.weight === routes[0].weight);

  let totalCalls = 0;
  let totalFailovers = 0;
  let rrCursor = 0;

  /**
   * @param {unknown} error
   * @param {AbortSignal | undefined} signal
   * @returns {boolean}
   */
  function isRetryableError(error, signal) {
    if (isAbortError(error, signal)) return false;

    const status = extractHttpStatus(error);
    if (status !== null) {
      return retryStatusSet.has(status);
    }

    if (error && typeof error === "object") {
      const code = /** @type {{ code?: unknown }} */ (error).code;
      if (typeof code === "string") {
        return retryCodeSet.has(code);
      }
    }

    return false;
  }

  /**
   * Selects candidate routes for the current request according to strategy
   * and circuit breaker health.
   *
   * @param {number} currentTime
   * @returns {Array<{ route: ReturnType<typeof normalizeRoute>, effectiveCircuit: "closed" | "open" | "half-open" }>}
   */
  function selectCandidates(currentTime) {
    /** @type {Array<{ route: ReturnType<typeof normalizeRoute>, effectiveCircuit: "closed" | "open" | "half-open" }>} */
    const healthy = [];
    /** @type {Array<{ route: ReturnType<typeof normalizeRoute>, effectiveCircuit: "open" }>} */
    const openRoutes = [];

    for (const route of routes) {
      const circuit = getEffectiveCircuit(route, currentTime);
      if (circuit === "open") {
        openRoutes.push({ route, effectiveCircuit: "open" });
      } else {
        healthy.push({ route, effectiveCircuit: circuit });
      }
    }

    // If every route's circuit breaker is open, try the single route closest to recovery.
    if (healthy.length === 0) {
      openRoutes.sort((a, b) => {
        const aUntil = a.route.openUntil ?? 0;
        const bUntil = b.route.openUntil ?? 0;
        if (aUntil !== bUntil) return aUntil - bUntil;
        return a.route.index - b.route.index;
      });
      return [openRoutes[0]];
    }

    if (strategy === "failover") {
      return healthy;
    }

    if (strategy === "fastest") {
      healthy.sort((a, b) => compareByLatency(a.route, b.route));
      return healthy;
    }

    if (strategy === "cheapest") {
      healthy.sort((a, b) => {
        if (a.route.costPerMillion !== b.route.costPerMillion) {
          return a.route.costPerMillion < b.route.costPerMillion ? -1 : 1;
        }
        return compareByLatency(a.route, b.route);
      });
      return healthy;
    }

    // strategy === "round-robin"
    if (hasUniformWeights || healthy.length === 1) {
      const start = rrCursor % healthy.length;
      rrCursor += 1;
      return [...healthy.slice(start), ...healthy.slice(0, start)];
    }

    // Smooth weighted round-robin over healthy routes.
    let totalWeight = 0;
    let pickedIdx = 0;
    for (let i = 0; i < healthy.length; i += 1) {
      const item = healthy[i];
      totalWeight += item.route.weight;
      item.route.currentWeight += item.route.weight;
      if (item.route.currentWeight > healthy[pickedIdx].route.currentWeight) {
        pickedIdx = i;
      }
    }
    const picked = healthy[pickedIdx];
    picked.route.currentWeight -= totalWeight;

    const rest = healthy
      .filter((_, idx) => idx !== pickedIdx)
      .sort((a, b) => {
        if (b.route.currentWeight !== a.route.currentWeight) {
          return b.route.currentWeight - a.route.currentWeight;
        }
        return a.route.index - b.route.index;
      });

    return [picked, ...rest];
  }

  /**
   * Executes one completion turn, automatically failing over across healthy
   * routes on retryable errors before any streamed delta has been emitted.
   *
   * @param {Record<string, any>} input
   */
  async function complete(input) {
    if (!isPlainObject(input)) {
      throw new TypeError("complete(input) requires a plain options object");
    }

    const signal = input.signal;
    if (signal?.aborted) {
      throw new ProviderError(
        `Request to provider '${primary.providerId}' was aborted`,
        { code: "ABORTED", provider: primary.providerId }
      );
    }

    totalCalls += 1;
    const candidates = selectCandidates(now());
    let lastError;

    for (let i = 0; i < candidates.length; i += 1) {
      const { route, effectiveCircuit } = candidates[i];
      route.calls += 1;

      let emittedDelta = false;
      let routeInput = input;
      const needsModelOverride = route.model !== undefined && route.model !== input.model;
      const hasOnDelta = typeof input.onDelta === "function";

      if (needsModelOverride || hasOnDelta) {
        routeInput = { ...input };
        if (needsModelOverride) {
          routeInput.model = route.model;
        }
        if (hasOnDelta) {
          const userOnDelta = input.onDelta;
          routeInput.onDelta = (delta) => {
            if (typeof delta === "string" ? delta.length > 0 : delta !== undefined && delta !== null) {
              emittedDelta = true;
            }
            return userOnDelta(delta);
          };
        }
      }

      const startedAt = now();
      try {
        const result = await route.provider.complete(routeInput);
        const elapsedMs = Math.max(0, now() - startedAt);
        route.successes += 1;
        route.consecutiveFailures = 0;
        route.circuit = "closed";
        route.openUntil = null;
        route.emaLatencyMs =
          route.emaLatencyMs === null
            ? elapsedMs
            : EMA_ALPHA * elapsedMs + (1 - EMA_ALPHA) * route.emaLatencyMs;
        return result;
      } catch (error) {
        lastError = error;
        const aborted = isAbortError(error, signal);
        const retryable = !aborted && isRetryableError(error, signal);

        route.failures += 1;
        route.lastErrorCode = extractErrorCodeForStats(error);

        if (retryable) {
          route.consecutiveFailures += 1;
          if (
            effectiveCircuit === "half-open" ||
            effectiveCircuit === "open" ||
            route.consecutiveFailures >= failureThreshold
          ) {
            route.circuit = "open";
            route.openUntil = now() + cooldownMs;
          }
        }

        // Never fail over on aborts, non-retryable errors, or after partial stream output.
        if (aborted || !retryable || emittedDelta) {
          throw error;
        }

        const nextCandidate = candidates[i + 1];
        if (nextCandidate !== undefined) {
          totalFailovers += 1;
          if (onFailover) {
            try {
              onFailover({
                from: route.label,
                to: nextCandidate.route.label,
                error,
                attempt: i + 1,
              });
            } catch {
              // User callback errors must never disrupt failover.
            }
          }
        }
      }
    }

    throw lastError;
  }

  /**
   * Returns a deeply frozen telemetry snapshot of the router and all routes.
   */
  function stats() {
    const currentTime = now();
    const routeSnapshots = routes.map((route) => {
      const circuit = getEffectiveCircuit(route, currentTime);
      return Object.freeze({
        index: route.index,
        label: route.label,
        providerId: route.providerId,
        model: route.model ?? null,
        calls: route.calls,
        successes: route.successes,
        failures: route.failures,
        consecutiveFailures: route.consecutiveFailures,
        emaLatencyMs: route.emaLatencyMs,
        lastErrorCode: route.lastErrorCode,
        circuit,
        openUntil: circuit === "open" ? route.openUntil : null,
      });
    });

    return Object.freeze({
      strategy,
      totalCalls,
      totalFailovers,
      routes: Object.freeze(routeSnapshots),
    });
  }

  /**
   * Resets all circuit breakers, latency estimates, and counters.
   */
  function reset() {
    totalCalls = 0;
    totalFailovers = 0;
    rrCursor = 0;
    for (const route of routes) {
      route.calls = 0;
      route.successes = 0;
      route.failures = 0;
      route.consecutiveFailures = 0;
      route.emaLatencyMs = null;
      route.lastErrorCode = null;
      route.circuit = "closed";
      route.openUntil = null;
      route.currentWeight = 0;
    }
  }

  return Object.freeze({
    id: primary.providerId,
    ...(primary.provider.upstream !== undefined ? { upstream: primary.provider.upstream } : {}),
    complete,
    stats,
    reset,
  });
}
