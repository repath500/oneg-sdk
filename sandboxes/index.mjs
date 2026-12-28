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
import { createDockerSandboxDriver } from "./docker.mjs";
import { createE2BSandboxDriver } from "./e2b.mjs";
import {
  DEFAULT_SANDBOX_TIER,
  SANDBOX_TIER_PROVIDERS,
  SANDBOX_TIERS,
  getSandboxCatalog,
  resolveSandboxSpec,
  selectSandboxProvider,
} from "./tiers.mjs";
import { createVercelSandboxDriver } from "./vercel.mjs";

export {
  DEFAULT_LIMITS,
  DEFAULT_SANDBOX_TIER,
  SANDBOX_TIER_PROVIDERS,
  SANDBOX_TIERS,
  SDK_VERSIONS,
  SandboxDriverError,
  isSandboxDriverError,
  truncateUtf8,
  truncateUtf8Tail,
  createBoatSandboxDriver,
  createDockerSandboxDriver,
  createE2BSandboxDriver,
  createVercelSandboxDriver,
  getSandboxCatalog,
  resolveSandboxSpec,
  selectSandboxProvider,
};

export const SUPPORTED_SANDBOX_DRIVERS = Object.freeze(["e2b", "vercel", "docker", "boat"]);

/**
 * Creates a sandbox driver for an official provider SDK (`'e2b'` or `'vercel'`).
 *
 * Provider SDK packages are lazily imported at `driver.create()` time unless an
 * injected mock `Sandbox` class is supplied.
 *
 * @param {{
 *   id: 'e2b' | 'vercel',
 *   credentials: Record<string, unknown>,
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
 *   readonly id: 'e2b' | 'vercel',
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
    default:
      throw new SandboxDriverError(
        `Unsupported sandbox driver '${String(id)}'. Expected one of: ${SUPPORTED_SANDBOX_DRIVERS.join(", ")}`,
        { code: "UNSUPPORTED_DRIVER" }
      );
  }
}
