import {
  DEFAULT_LIMITS,
  SDK_VERSIONS,
  SandboxDriverError,
  isPlainObject,
  isSandboxDriverError,
  truncateUtf8,
  truncateUtf8Tail,
} from "./common.mjs";
import { createBoatSandboxDriver } from "./boat.mjs";
import { createDaytonaSandboxDriver } from "./daytona.mjs";
import { createDockerSandboxDriver, nodeHost } from "#oneg-runtime";
import { createE2BSandboxDriver } from "./e2b.mjs";
import { createFlySandboxDriver } from "./fly.mjs";
import { createModalSandboxDriver } from "./modal.mjs";
import {
  DEFAULT_SANDBOX_TIER,
  SANDBOX_TIER_PROVIDERS,
  SANDBOX_TIERS,
  getSandboxCatalog,
  parseSandboxShorthand,
  resolveSandboxSpec,
  selectSandboxProvider,
} from "./tiers.mjs";
import { createVercelSandboxDriver } from "./vercel.mjs";
import { createSandboxPool, SandboxPoolError } from "./pool.mjs";

export {
  DEFAULT_LIMITS,
  DEFAULT_SANDBOX_TIER,
  SANDBOX_TIER_PROVIDERS,
  SANDBOX_TIERS,
  SDK_VERSIONS,
  SandboxDriverError,
  SandboxPoolError,
  isSandboxDriverError,
  truncateUtf8,
  truncateUtf8Tail,
  createBoatSandboxDriver,
  createDaytonaSandboxDriver,
  createDockerSandboxDriver,
  createE2BSandboxDriver,
  createFlySandboxDriver,
  createModalSandboxDriver,
  createSandboxPool,
  createVercelSandboxDriver,
  getSandboxCatalog,
  parseSandboxShorthand,
  resolveSandboxSpec,
  selectSandboxProvider,
};

export const SUPPORTED_SANDBOX_DRIVERS = Object.freeze([
  "e2b",
  "vercel",
  ...(nodeHost ? ["docker"] : []),
  "boat",
  "daytona",
  "fly",
  "modal",
]);

/**
 * Creates a sandbox driver by ID. Options beyond `id`, `tier`, `spec` and
 * `strictSpec` go to that provider's factory; see each factory for its own.
 *
 * `e2b` and `vercel` use the provider SDK, lazily imported at `driver.create()`
 * time unless a mock `Sandbox` class is injected. The other drivers have no
 * npm dependencies.
 *
 * @param {{
 *   id: 'e2b' | 'vercel' | 'docker' | 'boat' | 'daytona' | 'fly' | 'modal',
 *   credentials?: Record<string, unknown>,
 *   tier?: string,
 *   spec?: string | Record<string, unknown>,
 *   strictSpec?: boolean,
 *   Sandbox?: { create: Function },
 *   loadSdk?: () => Promise<{ Sandbox?: { create: Function } }>,
 *   template?: string,
 *   cpuCount?: number,
 *   memoryMB?: number,
 *   image?: string,
 *   region?: string,
 *   resources?: { vcpus: number },
 *   workspaceBaseDir?: string,
 *   limits?: Record<string, number>,
 *   sleep?: (ms: number) => Promise<void>
 * }} options
 * @returns {{
 *   readonly id: string,
 *   create(params: { runId: string, timeoutMs?: number, signal?: AbortSignal }): Promise<{
 *     readonly id: string,
 *     writeFiles(files: Record<string, string>): Promise<void>,
 *     readFile(path: string): Promise<string>,
 *     run(input: { cmd: string, args?: string[], timeoutMs?: number, signal?: AbortSignal }): Promise<{
 *       exitCode: number,
 *       stdout: string,
 *       stderr: string
 *     }>,
 *     close(): Promise<void>
 *   }>
 * }}
 */
export function createSandboxDriver(options) {
  if (!isPlainObject(options)) {
    throw new SandboxDriverError("createSandboxDriver(options) requires a plain options object", {
      code: "INVALID_CONFIG",
    });
  }

  const { id, tier, spec, strictSpec, ...rest } = options;
  let driverArgs = rest;
  if ((tier !== undefined || spec !== undefined) && SANDBOX_TIER_PROVIDERS.includes(id)) {
    const specInput =
      spec !== undefined
        ? isPlainObject(spec) && tier !== undefined && spec.tier === undefined
          ? { tier, ...spec }
          : spec
        : tier;
    const resolved = resolveSandboxSpec(id, specInput, { strict: Boolean(strictSpec) });
    const resolvedLimits = resolved.driverOptions?.limits;
    driverArgs = {
      ...resolved.driverOptions,
      ...rest,
      ...(resolvedLimits || rest.limits
        ? { limits: { ...(resolvedLimits ?? {}), ...(rest.limits ?? {}) } }
        : {}),
    };
  }
  switch (id) {
    case "e2b":
      return createE2BSandboxDriver(/** @type {any} */ (driverArgs));
    case "vercel":
      return createVercelSandboxDriver(/** @type {any} */ (driverArgs));
    case "docker":
      return createDockerSandboxDriver(/** @type {any} */ (driverArgs));
    case "boat":
      return createBoatSandboxDriver(/** @type {any} */ (driverArgs));
    case "daytona":
      return createDaytonaSandboxDriver(/** @type {any} */ (driverArgs));
    case "fly":
      return createFlySandboxDriver(/** @type {any} */ (driverArgs));
    case "modal":
      return createModalSandboxDriver(/** @type {any} */ (driverArgs));
    default:
      throw new SandboxDriverError(
        `Unsupported sandbox driver '${String(id)}'. Expected one of: ${SUPPORTED_SANDBOX_DRIVERS.join(", ")}`,
        { code: "UNSUPPORTED_DRIVER" }
      );
  }
}
