/**
 * Kernel-level role-based access control policy.
 *
 * Roles are opaque, validated identifiers. Standard roles have built-in
 * permissions:
 * - `player`: join/read state and execute gameplay commands.
 * - `observer`: join/read state only (read-only; gameplay commands forbidden).
 * - `controller`: external actor-controller session; may only run commands
 *   explicitly allowlisted by `GameDefinition.controllerCommands`.
 * - `admin`: player permissions plus ops admin routes.
 *
 * Unknown/custom roles are valid identity labels but grant no implicit
 * permissions. Multiple roles are combined by union.
 */

export const STANDARD_ROLES = ["player", "observer", "controller", "admin"] as const;
export type StandardRole = (typeof STANDARD_ROLES)[number];

/** Same role identifier grammar accepted by AccountService. */
export const ROLE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
export const MAX_AUTH_ROLES = 64;
export const DEFAULT_AUTH_ROLES: readonly string[] = Object.freeze(["player"]);

/**
 * Validate, copy and dedupe roles returned by an authenticator.
 *
 * `undefined` means the authenticator did not supply roles, which preserves the
 * legacy/default player role. An explicit roles value must be a non-empty array
 * of valid role identifiers (at most MAX_AUTH_ROLES entries); anything else
 * returns null so the caller can reject the handshake with `auth_error`.
 */
export function normalizeAuthRoles(raw: unknown): readonly string[] | null {
  if (raw === undefined) return DEFAULT_AUTH_ROLES;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_AUTH_ROLES) return null;
  const seen = new Set<string>();
  const roles: string[] = [];
  for (const role of raw) {
    if (typeof role !== "string" || !ROLE_NAME_PATTERN.test(role)) return null;
    if (seen.has(role)) continue;
    seen.add(role);
    roles.push(role);
  }
  if (roles.length === 0) return null;
  return Object.freeze(roles);
}

/** Whether any role grants gameplay command execution. */
export function canExecuteGameplayCommands(roles: readonly string[]): boolean {
  for (const role of roles) {
    if (role === "player" || role === "admin") return true;
  }
  return false;
}

/**
 * Whether the session may run a specific command. `player`/`admin` may run
 * all game commands; `controller` may only run names in the game allowlist;
 * `observer`/unknown/custom roles have no gameplay command permission.
 */
export function canExecuteCommand(
  roles: readonly string[],
  commandName: string,
  controllerCommands?: readonly string[],
): boolean {
  if (canExecuteGameplayCommands(roles)) return true;
  return (
    roles.includes("controller") &&
    controllerCommands !== undefined &&
    controllerCommands.includes(commandName)
  );
}

/** Whether any role grants ops admin access. */
export function hasAdminRole(roles: readonly string[]): boolean {
  return roles.includes("admin");
}
