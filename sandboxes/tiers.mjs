/**
 * Portable sandbox compute specs.
 *
 * One spec (a tier name or a structured object) resolves to the exact driver
 * options of each provider. Nothing here talks to a provider or reads the
 * environment; credentials are never part of a spec.
 *
 * Rules that hold for every provider:
 * - A requirement a provider cannot honor (GPU, region, image, ...) is an error,
 *   never silently dropped. `diskGB` is the one advisory field: only daytona can
 *   set it, so elsewhere an explicit value warns (and fails under `strict`).
 * - Compute is never silently reduced. Providers with fixed shapes or steps
 *   (vercel, boat, fly, daytona) round up to the smallest one that covers both
 *   vCPUs and RAM, and warn.
 * - `strict: true` turns any rounding, coupling or clamping into an error.
 */

import { DEFAULT_LIMITS, SandboxDriverError, isPlainObject } from "./common.mjs";
import { FLY_GUEST } from "./fly.mjs";

const ERROR_CODE = "UNSUPPORTED_TIER_SPEC";

export const SANDBOX_TIERS = Object.freeze({
  micro: Object.freeze({ vcpus: 1, memoryMB: 512, diskGB: 4 }),
  small: Object.freeze({ vcpus: 1, memoryMB: 2048, diskGB: 10 }),
  medium: Object.freeze({ vcpus: 2, memoryMB: 4096, diskGB: 20 }),
  large: Object.freeze({ vcpus: 4, memoryMB: 8192, diskGB: 40 }),
  xlarge: Object.freeze({ vcpus: 8, memoryMB: 16384, diskGB: 80 }),
});

export const DEFAULT_SANDBOX_TIER = "small";

export const SANDBOX_TIER_PROVIDERS = Object.freeze([
  "vercel",
  "e2b",
  "docker",
  "boat",
  "daytona",
  "fly",
  "modal",
]);

const TIER_NAMES = Object.freeze(Object.keys(SANDBOX_TIERS));

const SPEC_KEYS = Object.freeze([
  "tier",
  "vcpus",
  "memoryMB",
  "diskGB",
  "timeoutMs",
  "region",
  "image",
  "template",
  "environment",
  "ci",
  "pidsLimit",
  "gpu",
]);

const VERCEL_MB_PER_VCPU = 2048;
const VERCEL_VCPUS = Object.freeze([1, ...Array.from({ length: 16 }, (_, i) => (i + 1) * 2)]);

/** Boat VM sizes, smallest first. */
const BOAT_SIZES = Object.freeze([
  Object.freeze({ size: "small", vcpus: 2, memoryMB: 4096 }),
  Object.freeze({ size: "default", vcpus: 4, memoryMB: 8192 }),
  Object.freeze({ size: "large", vcpus: 8, memoryMB: 16384 }),
  Object.freeze({ size: "xlarge", vcpus: 16, memoryMB: 32768 }),
]);
const BOAT_MIN_TTL_SECONDS = 60;
const BOAT_MAX_TTL_SECONDS = 86_400;
const BOAT_MAX_CI_TTL_SECONDS = 21_600;

/** CPU counts a Fly organization gets without asking for a higher limit. */
const FLY_MAX_CPUS = Object.freeze({ shared: 8, performance: 16 });

const MB_PER_GB = 1024;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 86_400_000;

/**
 * Static facts per provider. `fields` lists the provider-specific spec keys the
 * provider accepts; `vcpus`, `memoryMB`, `diskGB`, `tier`, `timeoutMs` and
 * `gpu: false` are accepted everywhere.
 */
const PROVIDERS = Object.freeze({
  vercel: {
    isolation: "firecracker",
    fields: ["region", "image"],
    vcpus: { min: 1, max: 32, integer: true },
    memoryMB: { min: 1, max: 32 * VERCEL_MB_PER_VCPU },
    computeModel: "vCPUs are 1 or even (2..32); RAM is fixed at 2048 MB per vCPU.",
    driverOptions: ["resources.vcpus", "image", "region", "limits"],
    networkPolicy: { egress: "deny-all", inbound: "none (no ports)" },
    snapshots: { provider: true, driver: false },
    notes: ["memoryMB is not a driver option; it is satisfied by choosing enough vCPUs."],
  },
  e2b: {
    isolation: "firecracker",
    fields: ["template", "image"],
    vcpus: { min: 1, max: 64, integer: true },
    memoryMB: { min: 128, max: 131_072 },
    computeModel: "vCPUs and RAM are independent, within the limits of the template and team.",
    driverOptions: ["cpuCount", "memoryMB", "template", "limits"],
    networkPolicy: { egress: "deny-all", inbound: "private" },
    snapshots: { provider: true, driver: false },
    notes: [
      "E2B accepts cpuCount/memoryMB only up to the template's maximums; fixed-size templates accept only their own values, so size the template to match.",
      "`image` is an alias for `template`.",
    ],
  },
  docker: {
    isolation: "container",
    fields: ["image", "pidsLimit"],
    vcpus: { min: 0.01, max: 64, integer: false },
    memoryMB: { min: 6, max: 1_048_576 },
    computeModel: "Any CPU/RAM combination, bounded by the Docker host.",
    driverOptions: ["cpus", "memory", "pidsLimit", "image", "limits"],
    networkPolicy: { egress: "none (--network=none)", inbound: "none" },
    snapshots: { provider: false, driver: false },
    notes: ["Shares the host kernel; capacity is whatever the host has free."],
  },
  boat: {
    isolation: "ubuntu-vm",
    fields: ["ci", "environment"],
    vcpus: { min: 1, max: 16, integer: true },
    memoryMB: { min: 1, max: 32_768 },
    computeModel: "Fixed sizes: small 2/4096, default 4/8192, large 8/16384, xlarge 16/32768 (vCPU/MB). Large and xlarge need a bigger Boat plan.",
    driverOptions: ["size", "ttlSeconds", "ci", "environment"],
    networkPolicy: { egress: "deny", inbound: "boat-only", appliedWithCi: false },
    snapshots: { provider: true, driver: false },
    notes: [
      `ttlSeconds is ${BOAT_MIN_TTL_SECONDS}..${BOAT_MAX_TTL_SECONDS} (${BOAT_MAX_CI_TTL_SECONDS} when ci is true).`,
      "The small size is billed at half rate.",
      "Boat takes no network policy with ci, so the driver refuses ci: true unless it is created with enforceNetworkPolicy: false.",
    ],
  },
  daytona: {
    isolation: "container",
    fields: ["region", "image"],
    vcpus: { min: 1, max: 128, integer: true },
    memoryMB: { min: 1, max: 1024 * MB_PER_GB },
    computeModel: "vCPUs and RAM are independent; RAM is whole GB (1024 MB), rounded up.",
    driverOptions: ["cpu", "memoryGB", "diskGB", "image", "target", "limits"],
    networkPolicy: { egress: "deny (networkBlockAll)", inbound: "private" },
    snapshots: { provider: true, driver: false },
    notes: [
      "`region` becomes the Daytona target, such as 'us' or 'eu'.",
      "An explicit diskGB is applied; a tier's own diskGB is not.",
      "The real ceiling is the organization's vCPU/RAM/disk quota.",
      "On Daytona tiers 1 and 2 the organization's network policy takes precedence and keeps essential services reachable, so egress is fully denied only on tiers 3 and 4.",
      "The first use of an image builds it, which slows down that start.",
    ],
  },
  fly: {
    isolation: "firecracker",
    fields: ["region", "image"],
    vcpus: { min: 1, max: FLY_MAX_CPUS.performance, integer: true },
    memoryMB: { min: 1, max: FLY_MAX_CPUS.performance * FLY_GUEST.performance.maxMemoryMB },
    computeModel:
      "CPUs are 1, 2, 4, 6, 8, ... 16. Shared CPUs (up to 8) take 256..2048 MB each in 256 MB steps, performance CPUs 2048..8192 MB each in 1024 MB steps.",
    driverOptions: ["cpuKind", "cpus", "memoryMB", "region", "image", "limits"],
    networkPolicy: { egress: "deny except tcp/9 (app network policy)", inbound: "deny except tcp/9; no public services" },
    snapshots: { provider: true, driver: false },
    notes: [
      "Shared CPUs are chosen whenever they fit; performance CPUs must be enabled for the organization.",
      "App secrets are visible inside every machine: use a dedicated Fly app without secrets.",
      "The driver installs the network policy on the app before its first create.",
    ],
  },
  modal: {
    isolation: "gvisor",
    fields: ["image"],
    vcpus: { min: 0.125, max: 64, integer: false },
    memoryMB: { min: 128, max: 344_064 },
    computeModel: "Any CPU/RAM combination, including fractional CPUs. The values are reservations, not hard caps.",
    driverOptions: ["cpu", "memoryMB", "image", "limits"],
    networkPolicy: { egress: "deny (block_network)", inbound: "none" },
    snapshots: { provider: true, driver: false },
    notes: ["Modal has no public sandbox REST API: the driver needs a gateway URL or an injected transport."],
  },
});

/**
 * @returns {never}
 */
function fail(message, provider, details) {
  throw new SandboxDriverError(message, { code: ERROR_CODE, provider, details });
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

function nearestString(value, candidates) {
  const needle = String(value).toLowerCase();
  return [...candidates].sort(
    (a, b) => editDistance(needle, a.toLowerCase()) - editDistance(needle, b.toLowerCase())
  )[0];
}

/**
 * Validates shape and types only; provider bounds are checked at resolve time.
 */
function parseSpec(specInput) {
  if (specInput === undefined) return {};
  if (typeof specInput === "string") return parseSpec({ tier: specInput });
  if (!isPlainObject(specInput)) {
    fail("Sandbox spec must be a tier name or a plain object", undefined, {
      supportedTiers: [...TIER_NAMES],
      supportedKeys: [...SPEC_KEYS],
    });
  }

  const spec = {};
  for (const [key, value] of Object.entries(specInput)) {
    if (!SPEC_KEYS.includes(key)) {
      const nearest = nearestString(key, SPEC_KEYS);
      fail(`Unknown sandbox spec key '${key}' (did you mean '${nearest}'?)`, undefined, {
        field: key,
        nearest,
        supportedKeys: [...SPEC_KEYS],
      });
    }
    if (value === undefined) continue;
    const invalid = (expected) =>
      fail(`Sandbox spec '${key}' must be ${expected}`, undefined, { field: key, value, expected });

    switch (key) {
      case "tier":
        if (typeof value !== "string" || !Object.hasOwn(SANDBOX_TIERS, value)) {
          const nearest = nearestString(value, TIER_NAMES);
          fail(`Unknown sandbox tier '${String(value)}' (did you mean '${nearest}'?)`, undefined, {
            field: key,
            value,
            nearest,
            supportedTiers: [...TIER_NAMES],
          });
        }
        break;
      case "vcpus":
      case "diskGB":
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) invalid("a positive number");
        break;
      case "memoryMB":
      case "timeoutMs":
      case "pidsLimit":
        if (!Number.isSafeInteger(value) || value <= 0) invalid("a positive integer");
        break;
      case "ci":
      case "gpu":
        if (typeof value !== "boolean") invalid("a boolean");
        break;
      default:
        if (
          typeof value !== "string" ||
          value.length === 0 ||
          value.length > 256 ||
          value.startsWith("-") ||
          /[\u0000-\u001f\u007f\s]/.test(value)
        ) {
          invalid("a non-empty string without whitespace, control characters or a leading '-'");
        }
    }
    spec[key] = value;
  }
  return spec;
}

function assertProvider(providerId) {
  if (SANDBOX_TIER_PROVIDERS.includes(providerId)) return;
  const nearest = nearestString(providerId, SANDBOX_TIER_PROVIDERS);
  fail(`Unknown sandbox provider '${String(providerId)}' (did you mean '${nearest}'?)`, undefined, {
    field: "provider",
    value: providerId,
    nearest,
    supported: [...SANDBOX_TIER_PROVIDERS],
  });
}

function parseOptions(options) {
  if (
    !isPlainObject(options) ||
    Object.keys(options).some((key) => key !== "strict") ||
    (options.strict !== undefined && typeof options.strict !== "boolean")
  ) {
    fail("Options must be { strict?: boolean }", undefined, { supportedKeys: ["strict"] });
  }
  return options.strict === true;
}

/**
 * Fills compute from the tier, or, with no tier, from the smallest tier (at
 * least the default one) that covers what was given.
 */
function resolveCompute(spec) {
  let base = spec.tier ? SANDBOX_TIERS[spec.tier] : undefined;
  if (!base) {
    const fitting = TIER_NAMES.slice(TIER_NAMES.indexOf(DEFAULT_SANDBOX_TIER))
      .map((name) => SANDBOX_TIERS[name])
      .find((tier) => tier.vcpus >= (spec.vcpus ?? 0) && tier.memoryMB >= (spec.memoryMB ?? 0));
    if (fitting) {
      base = fitting;
    } else {
      // Beyond the largest tier: keep the 2 GB per vCPU shape for what is missing.
      const vcpus = spec.vcpus ?? Math.ceil(spec.memoryMB / VERCEL_MB_PER_VCPU);
      base = {
        vcpus,
        memoryMB: spec.memoryMB ?? Math.ceil(vcpus) * VERCEL_MB_PER_VCPU,
        diskGB: SANDBOX_TIERS.xlarge.diskGB,
      };
    }
  }
  return {
    vcpus: spec.vcpus ?? base.vcpus,
    memoryMB: spec.memoryMB ?? base.memoryMB,
    diskGB: spec.diskGB ?? base.diskGB,
  };
}

function tierNameFor(compute) {
  return (
    TIER_NAMES.find((name) => {
      const tier = SANDBOX_TIERS[name];
      return (
        tier.vcpus === compute.vcpus &&
        tier.memoryMB === compute.memoryMB &&
        tier.diskGB === compute.diskGB
      );
    }) ?? "custom"
  );
}

function tiersWithin(provider) {
  const caps = PROVIDERS[provider];
  return TIER_NAMES.filter(
    (name) =>
      SANDBOX_TIERS[name].vcpus <= caps.vcpus.max && SANDBOX_TIERS[name].memoryMB <= caps.memoryMB.max
  );
}

function assertSupportedFields(provider, spec) {
  if (spec.gpu === true) {
    fail(`${provider} does not expose GPU sandboxes; no supported provider does`, provider, {
      field: "gpu",
      value: true,
      supported: [false],
      nearest: false,
    });
  }
  const fields = PROVIDERS[provider].fields;
  for (const key of ["region", "image", "template", "environment", "ci", "pidsLimit"]) {
    // `ci: false` asks for nothing, so every provider satisfies it.
    if (spec[key] === undefined || spec[key] === false || fields.includes(key)) continue;
    fail(`${provider} does not support '${key}'`, provider, {
      field: key,
      value: spec[key],
      supportedProviders: SANDBOX_TIER_PROVIDERS.filter((id) => PROVIDERS[id].fields.includes(key)),
    });
  }
}

function assertComputeBounds(provider, compute) {
  const caps = PROVIDERS[provider];
  for (const field of ["vcpus", "memoryMB"]) {
    const { min, max, integer } = caps[field];
    const value = compute[field];
    const fractional = integer === true && !Number.isInteger(value);
    if (value >= min && value <= max && !fractional) continue;
    const nearest = Math.min(max, Math.max(min, fractional ? Math.ceil(value) : value));
    fail(
      `${provider} cannot provide ${field}=${value}; supported ${integer ? "integers " : ""}${min}..${max} (nearest: ${nearest})`,
      provider,
      { field, value, supported: { min, max }, nearest, supportedTiers: tiersWithin(provider) }
    );
  }
}

/**
 * Smallest Fly guest covering the request, on shared CPUs when they can.
 * Provider bounds are already checked, so the largest performance guest always fits.
 */
function flyShape(compute) {
  for (const cpuKind of ["shared", "performance"]) {
    const { memoryStepMB, minMemoryMB, maxMemoryMB } = FLY_GUEST[cpuKind];
    for (const vcpus of FLY_GUEST.cpus) {
      if (vcpus < compute.vcpus || vcpus > FLY_MAX_CPUS[cpuKind]) continue;
      const memoryMB = Math.ceil(Math.max(compute.memoryMB, minMemoryMB * vcpus) / memoryStepMB) * memoryStepMB;
      if (memoryMB <= maxMemoryMB * vcpus) return { cpuKind, vcpus, memoryMB };
    }
  }
  return fail("fly has no machine size for this spec", "fly", { ...compute });
}

function timeoutLimits(timeoutMs) {
  if (timeoutMs === undefined) return undefined;
  return {
    defaultTimeoutMs: timeoutMs,
    // Drivers cap timeouts at DEFAULT_LIMITS.maxTimeoutMs unless raised.
    ...(timeoutMs > DEFAULT_LIMITS.maxTimeoutMs ? { maxTimeoutMs: timeoutMs } : {}),
  };
}

/**
 * Resolves a spec into the options of one provider.
 *
 * `driverOptions` spreads into `createSandboxDriver({ id, ...driverOptions, credentials })`.
 * A driver takes its lifetime from `limits.defaultTimeoutMs`, so `create()` needs no `timeoutMs`.
 *
 * @param {'vercel' | 'e2b' | 'docker' | 'boat' | 'daytona' | 'fly' | 'modal'} providerId
 * @param {string | Record<string, unknown>} [specInput] tier name or spec; defaults to 'small'
 * @param {{ strict?: boolean }} [options]
 */
export function resolveSandboxSpec(providerId, specInput, options = {}) {
  assertProvider(providerId);
  const strict = parseOptions(options);
  const spec = parseSpec(specInput);
  assertSupportedFields(providerId, spec);

  const compute = resolveCompute(spec);
  assertComputeBounds(providerId, compute);

  // A bare tier is itself a request for that tier's vCPUs and RAM.
  const bare = spec.vcpus === undefined && spec.memoryMB === undefined;
  const warnings = [];
  const adjust = (field, requested, effective, message, supported) => {
    if (strict) {
      fail(`strict: ${message}`, providerId, {
        field,
        value: requested,
        nearest: effective,
        ...(supported ? { supported } : {}),
      });
    }
    warnings.push(message);
  };

  const effective = {
    vcpus: compute.vcpus,
    memoryMB: compute.memoryMB,
    diskGB: null,
    timeoutMs: spec.timeoutMs ?? DEFAULT_LIMITS.defaultTimeoutMs,
  };

  if (spec.timeoutMs !== undefined && (spec.timeoutMs < MIN_TIMEOUT_MS || spec.timeoutMs > MAX_TIMEOUT_MS)) {
    const nearest = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, spec.timeoutMs));
    fail(`timeoutMs must be ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} (nearest: ${nearest})`, providerId, {
      field: "timeoutMs",
      value: spec.timeoutMs,
      supported: { min: MIN_TIMEOUT_MS, max: MAX_TIMEOUT_MS },
      nearest,
    });
  }

  /** Reports vCPU/RAM that differ from the request after provider rounding. */
  const reportShape = (shape, reason = "couples vCPUs and RAM") => {
    for (const field of ["vcpus", "memoryMB"]) {
      const requested = compute[field];
      const got = shape[field];
      // A non-explicit value that only grew alongside an explicit one is not a change the caller cares about.
      if (got === requested || (!bare && spec[field] === undefined && got > requested)) continue;
      adjust(
        field,
        requested,
        got,
        `${providerId} ${reason}: ${field} ${requested} becomes ${got} (${shape.vcpus} vCPU / ${shape.memoryMB} MB)`
      );
    }
    effective.vcpus = shape.vcpus;
    effective.memoryMB = shape.memoryMB;
  };

  let driverOptions;
  const limits = timeoutLimits(spec.timeoutMs);

  switch (providerId) {
    case "vercel": {
      const needed = Math.max(compute.vcpus, Math.ceil(compute.memoryMB / VERCEL_MB_PER_VCPU));
      const vcpus = VERCEL_VCPUS.find((count) => count >= needed);
      reportShape({ vcpus, memoryMB: vcpus * VERCEL_MB_PER_VCPU });
      driverOptions = {
        resources: { vcpus },
        ...(spec.image !== undefined ? { image: spec.image } : {}),
        ...(spec.region !== undefined ? { region: spec.region } : {}),
        ...(limits ? { limits } : {}),
      };
      if (spec.image !== undefined) effective.image = spec.image;
      if (spec.region !== undefined) effective.region = spec.region;
      break;
    }
    case "e2b": {
      if (spec.template !== undefined && spec.image !== undefined && spec.template !== spec.image) {
        fail("e2b treats 'image' as an alias of 'template'; pass only one", providerId, {
          field: "image",
          value: spec.image,
          nearest: spec.template,
        });
      }
      const template = spec.template ?? spec.image;
      driverOptions = {
        cpuCount: compute.vcpus,
        memoryMB: compute.memoryMB,
        ...(template !== undefined ? { template } : {}),
        ...(limits ? { limits } : {}),
      };
      if (template !== undefined) effective.template = template;
      break;
    }
    case "docker": {
      if (spec.pidsLimit !== undefined && (spec.pidsLimit < 16 || spec.pidsLimit > 4096)) {
        const nearest = Math.min(4096, Math.max(16, spec.pidsLimit));
        fail(`pidsLimit must be 16..4096 (nearest: ${nearest})`, providerId, {
          field: "pidsLimit",
          value: spec.pidsLimit,
          supported: { min: 16, max: 4096 },
          nearest,
        });
      }
      driverOptions = {
        cpus: String(compute.vcpus),
        memory: `${compute.memoryMB}m`,
        ...(spec.pidsLimit !== undefined ? { pidsLimit: spec.pidsLimit } : {}),
        ...(spec.image !== undefined ? { image: spec.image } : {}),
        ...(limits ? { limits } : {}),
      };
      if (spec.pidsLimit !== undefined) effective.pidsLimit = spec.pidsLimit;
      if (spec.image !== undefined) effective.image = spec.image;
      break;
    }
    case "boat": {
      const { size, ...shape } = BOAT_SIZES.find(
        (entry) => entry.vcpus >= compute.vcpus && entry.memoryMB >= compute.memoryMB
      );
      reportShape(shape);
      driverOptions = {
        size,
        ...(spec.ci !== undefined ? { ci: spec.ci } : {}),
        ...(spec.environment !== undefined ? { environment: spec.environment } : {}),
        ...(limits ? { limits } : {}),
      };
      if (spec.ci) {
        adjust("ci", true, true, "boat ci sandboxes have no deny-egress network policy; the driver refuses them unless it has enforceNetworkPolicy: false");
      }
      effective.size = size;
      if (spec.ci !== undefined) effective.ci = spec.ci;
      if (spec.environment !== undefined) effective.environment = spec.environment;

      // Without a timeoutMs no ttlSeconds is sent and the Boat driver derives one.
      if (spec.timeoutMs === undefined) break;
      const max = spec.ci ? BOAT_MAX_CI_TTL_SECONDS : BOAT_MAX_TTL_SECONDS;
      const seconds = Math.ceil(spec.timeoutMs / 1000);
      if (seconds > max) {
        fail(`boat${spec.ci ? " CI" : ""} sandboxes live at most ${max}s (nearest timeoutMs: ${max * 1000})`, providerId, {
          field: "timeoutMs",
          value: spec.timeoutMs,
          supported: { min: BOAT_MIN_TTL_SECONDS * 1000, max: max * 1000 },
          nearest: max * 1000,
        });
      }
      const ttlSeconds = Math.max(seconds, BOAT_MIN_TTL_SECONDS);
      if (ttlSeconds * 1000 !== spec.timeoutMs) {
        adjust(
          "timeoutMs",
          spec.timeoutMs,
          ttlSeconds * 1000,
          `boat ttlSeconds is whole seconds, minimum ${BOAT_MIN_TTL_SECONDS}: timeoutMs ${spec.timeoutMs} becomes ${ttlSeconds * 1000}`
        );
      }
      driverOptions.ttlSeconds = ttlSeconds;
      effective.timeoutMs = ttlSeconds * 1000;
      break;
    }
    case "daytona": {
      const memoryGB = Math.ceil(compute.memoryMB / MB_PER_GB);
      reportShape({ vcpus: compute.vcpus, memoryMB: memoryGB * MB_PER_GB }, "sizes RAM in whole GB");
      if (spec.diskGB !== undefined) {
        effective.diskGB = Math.ceil(spec.diskGB);
        if (effective.diskGB !== spec.diskGB) {
          adjust(
            "diskGB",
            spec.diskGB,
            effective.diskGB,
            `daytona sizes disk in whole GB: diskGB ${spec.diskGB} becomes ${effective.diskGB}`
          );
        }
      }
      driverOptions = {
        cpu: compute.vcpus,
        memoryGB,
        ...(effective.diskGB !== null ? { diskGB: effective.diskGB } : {}),
        ...(spec.image !== undefined ? { image: spec.image } : {}),
        ...(spec.region !== undefined ? { target: spec.region } : {}),
        ...(limits ? { limits } : {}),
      };
      if (spec.image !== undefined) effective.image = spec.image;
      if (spec.region !== undefined) effective.region = spec.region;
      break;
    }
    case "fly": {
      const { cpuKind, ...shape } = flyShape(compute);
      reportShape(shape, "has fixed CPU counts and RAM steps");
      driverOptions = {
        cpuKind,
        cpus: shape.vcpus,
        memoryMB: shape.memoryMB,
        ...(spec.region !== undefined ? { region: spec.region } : {}),
        ...(spec.image !== undefined ? { image: spec.image } : {}),
        ...(limits ? { limits } : {}),
      };
      effective.cpuKind = cpuKind;
      if (spec.region !== undefined) effective.region = spec.region;
      if (spec.image !== undefined) effective.image = spec.image;
      break;
    }
    case "modal": {
      driverOptions = {
        cpu: compute.vcpus,
        memoryMB: compute.memoryMB,
        ...(spec.image !== undefined ? { image: spec.image } : {}),
        ...(limits ? { limits } : {}),
      };
      if (spec.image !== undefined) effective.image = spec.image;
      break;
    }
  }

  if (spec.diskGB !== undefined && effective.diskGB === null) {
    adjust("diskGB", spec.diskGB, null, `${providerId} disk size is provider-managed: diskGB=${spec.diskGB} is not applied`);
  }

  return deepFreeze({
    provider: providerId,
    tier: tierNameFor(compute),
    requested: spec,
    effective,
    driverOptions,
    warnings,
  });
}

/**
 * Ranks the configured providers that can satisfy a spec. Best first: fewest
 * warnings, then least extra compute, then the order given.
 *
 * A malformed spec throws; a provider that cannot satisfy a valid one is listed
 * in `excluded` with the reason.
 *
 * @param {string | Record<string, unknown> | undefined} specInput
 * @param {string[]} availableProviders
 * @param {{ strict?: boolean }} [options]
 */
export function selectSandboxProvider(specInput, availableProviders, options = {}) {
  parseOptions(options);
  const spec = parseSpec(specInput);
  if (!Array.isArray(availableProviders)) {
    fail("availableProviders must be an array of provider IDs", undefined, {
      field: "availableProviders",
      supported: [...SANDBOX_TIER_PROVIDERS],
    });
  }

  const compute = resolveCompute(spec);
  const ranked = [];
  const excluded = [];
  for (const provider of new Set(availableProviders)) {
    try {
      const resolved = resolveSandboxSpec(provider, spec, options);
      const surplus =
        resolved.effective.vcpus -
        compute.vcpus +
        (resolved.effective.memoryMB - compute.memoryMB) / VERCEL_MB_PER_VCPU;
      ranked.push({ resolved, surplus });
    } catch (err) {
      if (!(err instanceof SandboxDriverError)) throw err;
      excluded.push({ provider, code: err.code, reason: err.message, details: err.details });
    }
  }
  // Array sort is stable, so ties keep the caller's preference order.
  ranked.sort((a, b) => a.resolved.warnings.length - b.resolved.warnings.length || a.surplus - b.surplus);

  return deepFreeze({
    selected: ranked[0]?.resolved.provider ?? null,
    ranked: ranked.map((entry) => entry.resolved),
    excluded,
  });
}

/**
 * Parses `"provider"` or `"provider:tier"`, e.g. `"boat:small"` -> `{ id: "boat", tier: "small" }`.
 * Without a tier the result has only `id`. Unknown names throw with the closest match.
 *
 * @param {string} shorthand
 * @returns {{ id: string, tier?: string }}
 */
export function parseSandboxShorthand(shorthand) {
  const [id, tier, ...extra] = typeof shorthand === "string" ? shorthand.trim().split(":") : [];
  if (!id || tier === "" || extra.length > 0) {
    fail("Sandbox shorthand must look like 'provider' or 'provider:tier'", undefined, {
      field: "shorthand",
      value: shorthand,
    });
  }
  assertProvider(id);
  return { id, ...parseSpec({ tier }) };
}

function buildCatalog() {
  const providers = {};
  for (const id of SANDBOX_TIER_PROVIDERS) {
    const caps = PROVIDERS[id];
    const tiers = {};
    for (const name of tiersWithin(id)) {
      const { effective, driverOptions, warnings } = resolveSandboxSpec(id, name);
      tiers[name] = {
        exact: warnings.length === 0,
        vcpus: effective.vcpus,
        memoryMB: effective.memoryMB,
        driverOptions: structuredClone(driverOptions),
      };
    }
    providers[id] = {
      isolation: caps.isolation,
      supportedTiers: Object.keys(tiers),
      tiers,
      vcpus: { ...caps.vcpus },
      memoryMB: { ...caps.memoryMB },
      computeModel: caps.computeModel,
      gpu: false,
      networkPolicy: { ...caps.networkPolicy },
      snapshots: { ...caps.snapshots },
      specKeys: ["tier", "vcpus", "memoryMB", "diskGB", "timeoutMs", "gpu", ...caps.fields],
      driverOptions: [...caps.driverOptions],
      notes: [...caps.notes],
    };
  }
  return deepFreeze({
    version: 1,
    defaultTier: DEFAULT_SANDBOX_TIER,
    tiers: structuredClone(SANDBOX_TIERS),
    specKeys: [...SPEC_KEYS],
    errorCode: ERROR_CODE,
    notes: [
      "diskGB is advisory: only daytona applies it, and only when given explicitly.",
      "Pass { strict: true } to reject any rounding instead of receiving warnings.",
    ],
    providers,
  });
}

let catalog;

/**
 * Frozen, JSON-serializable description of every provider, for picking a sandbox
 * without guessing.
 */
export function getSandboxCatalog() {
  catalog ??= buildCatalog();
  return catalog;
}
