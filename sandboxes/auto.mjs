// Which sandbox "auto" means.

/** Every sandbox here is refused by its driver unless outbound traffic is denied. */
export const AUTO_SANDBOX_ORDER = Object.freeze(["boat", "vercel", "e2b", "daytona", "modal", "fly", "docker"]);

/** Which sandboxes the environment has credentials for. Docker needs none. */
export function configuredSandboxes(env) {
  const has = (...names) => names.every((name) => Boolean(env?.[name]?.trim()));
  return {
    boat: has("BOAT_API_KEY"),
    vercel: (has("VERCEL_TOKEN") || has("VERCEL_OIDC_TOKEN")) && has("VERCEL_PROJECT_ID"),
    e2b: has("E2B_API_KEY"),
    daytona: has("DAYTONA_API_KEY"),
    fly: has("FLY_API_TOKEN", "FLY_APP_NAME"),
    modal: has("MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "MODAL_BASE_URL"),
    docker: true,
  };
}

/** The configured sandboxes that "auto" may use, best first. */
export function autoSandboxes(env, order = AUTO_SANDBOX_ORDER) {
  const configured = configuredSandboxes(env);
  return order.filter((id) => configured[id]);
}
