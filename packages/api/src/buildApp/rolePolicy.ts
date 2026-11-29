import { Role, RoleEnum } from "isomorphic-lib/src/types";

/**
 * Workspace member role enforcement for the session-authenticated `/api`
 * routes.
 *
 * Roles are ordered by privilege:
 * - Viewer: read-only access.
 * - Author: can create, edit and send workspace resources (journeys,
 *   segments, templates, broadcasts, user properties, subscription groups,
 *   ...).
 * - WorkspaceManager: can additionally manage workspace configuration and
 *   credentials (settings, providers, integrations, secrets, admin API keys)
 *   and delete user data.
 * - Admin: can additionally manage workspace member roles.
 *
 * Admin API key routes (`/api/admin`) and public routes are not affected.
 */
const ROLE_RANK: Record<Role, number> = {
  [RoleEnum.Viewer]: 0,
  [RoleEnum.Author]: 1,
  [RoleEnum.WorkspaceManager]: 2,
  [RoleEnum.Admin]: 3,
};

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Endpoints that use POST for queries but don't modify anything.
const READ_ONLY_POST_ROUTES = new Set([
  "/api/users",
  "/api/users/count",
  "/api/content/templates/render",
]);

// Routes that require a role regardless of the method, because reading them
// exposes credentials.
const CREDENTIAL_ROUTE_PREFIXES = ["/api/secrets", "/api/admin-keys"];

// Routes whose mutations change workspace configuration.
const WORKSPACE_CONFIGURATION_ROUTE_PREFIXES = [
  "/api/settings",
  "/api/integrations",
];

// Webhook receivers are authenticated by provider signatures, public routes
// by signed links, and /api/admin routes by admin API keys rather than
// member sessions.
const EXEMPT_ROUTE_PREFIXES = ["/api/webhooks", "/api/public", "/api/admin"];

function normalizeRoute(url: string): string {
  const [path = ""] = url.split("?");
  if (path.length > 1 && path.endsWith("/")) {
    return path.slice(0, -1);
  }
  return path;
}

function matchesPrefix(route: string, prefixes: string[]): boolean {
  return prefixes.some(
    (prefix) => route === prefix || route.startsWith(`${prefix}/`),
  );
}

/**
 * Returns the minimum role required to call a route, or null if the route is
 * not subject to member role checks.
 *
 * @param method the HTTP method
 * @param route the route pattern, including its prefix, e.g.
 * `/api/permissions/` (fastify's `request.routeOptions.url`)
 */
export function getRequiredRole({
  method,
  route: rawRoute,
}: {
  method: string;
  route: string;
}): Role | null {
  const route = normalizeRoute(rawRoute);
  const upperMethod = method.toUpperCase();

  if (
    !route.startsWith("/api/") ||
    matchesPrefix(route, EXEMPT_ROUTE_PREFIXES)
  ) {
    return null;
  }

  if (matchesPrefix(route, CREDENTIAL_ROUTE_PREFIXES)) {
    return RoleEnum.WorkspaceManager;
  }

  if (READ_METHODS.has(upperMethod)) {
    return RoleEnum.Viewer;
  }

  if (upperMethod === "POST" && READ_ONLY_POST_ROUTES.has(route)) {
    return RoleEnum.Viewer;
  }

  if (matchesPrefix(route, ["/api/permissions"])) {
    return RoleEnum.Admin;
  }

  if (
    matchesPrefix(route, WORKSPACE_CONFIGURATION_ROUTE_PREFIXES) ||
    (upperMethod === "DELETE" && matchesPrefix(route, ["/api/users"]))
  ) {
    return RoleEnum.WorkspaceManager;
  }

  return RoleEnum.Author;
}

export function hasRequiredRole({
  roles,
  required,
}: {
  roles: Role[];
  required: Role;
}): boolean {
  const requiredRank = ROLE_RANK[required];
  return roles.some((role) => ROLE_RANK[role] >= requiredRank);
}

export function isAuthorizedForRoute({
  method,
  route,
  roles,
}: {
  method: string;
  route: string;
  roles: Role[];
}): boolean {
  const required = getRequiredRole({ method, route });
  if (!required) {
    return true;
  }
  return hasRequiredRole({ roles, required });
}
