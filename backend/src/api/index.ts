import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { profileRoutes } from "./profile.js";
import { oracleRoutes } from "./oracle.js";
import { webhookRoutes } from "./webhooks.js";

/**
 * Route index.
 *
 * Every feature router is listed here and mounted under a single versioned
 * prefix, so route files never spell out `/api/...` themselves — they declare
 * paths relative to the version (`/profile/:address`) and this module decides
 * where they hang. Shipping a breaking change then means adding a `v2` mount
 * beside `v1`, not editing every route file.
 */

/** Current API version. Bumped only for breaking changes. */
export const API_VERSION = "v1";

/** Prefix every feature route is served under. */
export const API_PREFIX = `/api/${API_VERSION}`;

/**
 * Feature routers, in registration order.
 *
 * Routers are plain Fastify plugins: each gets its own encapsulated context, so
 * a hook or decorator added by one cannot leak into another.
 */
export const routers: FastifyPluginAsync[] = [profileRoutes, oracleRoutes, webhookRoutes];

/** The versioned API as one plugin, with no prefix of its own. */
export const apiRoutes: FastifyPluginAsync = async (api) => {
  for (const router of routers) {
    await api.register(router);
  }
};

/**
 * Mounts the whole API under {@link API_PREFIX}.
 *
 * Call after the OpenAPI plugin so the spec generator's `onRoute` hook is
 * already listening when these routes are added.
 */
export function registerApiRoutes(app: FastifyInstance): void {
  app.register(apiRoutes, { prefix: API_PREFIX });
}

// ─────────────────────────────────────────────────────────────────────────────
// Route Authentication Registry (#548)
// ─────────────────────────────────────────────────────────────────────────────

export type RouteAuthType = "protected" | "public";

export interface ProtectedRouteDefinition {
  readonly method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  readonly url: string;
  readonly auth: "protected";
  readonly description: string;
}

export interface PublicRouteDefinition {
  readonly method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  readonly url: string;
  readonly auth: "public";
  /** Explicit reason documenting why this route is intentionally public without auth. */
  readonly reason: string;
}

export type RouteAuthDefinition = ProtectedRouteDefinition | PublicRouteDefinition;

/**
 * Explicit registry of protected routes that require authentication.
 *
 * Every route listed here MUST enforce authentication and reject unauthenticated requests.
 */
export const PROTECTED_ROUTES: readonly ProtectedRouteDefinition[] = Object.freeze([
  {
    method: "POST",
    url: "/api/v1/oracle/submit",
    auth: "protected",
    description: "Oracle provider submission intake (requires oracle API key via authorization Bearer or x-api-key)",
  },
  {
    method: "POST",
    url: "/api/oracle/submit",
    auth: "protected",
    description: "Legacy oracle provider submission intake (requires oracle API key via authorization Bearer or x-api-key)",
  },
]);

/**
 * Public read routes served under `/api/v1` with a deprecated unversioned
 * alias under `/api` (#1175), as `[path relative to the prefix, reason]`.
 * Both spellings are classified from this one list so they cannot drift.
 */
const VERSIONED_PUBLIC_READ_ROUTES: readonly (readonly [string, string])[] = [
  ["/markets", "Public read-only market listings with pagination and filtering for all clients"],
  ["/markets/resolution-status", "Public read-only market resolution status feed"],
  ["/markets/search", "Public read-only keyword search over market questions (#1169)"],
  ["/markets/unmappable", "Public read-only list of markets flagged with unmappable or ambiguous resolution conditions"],
  ["/markets/:id", "Public read-only market detail view by numeric market identifier"],
  ["/markets/:id/bets", "Public read-only betting history for a specific prediction market"],
  ["/markets/:id/odds", "Public read-only calculated odds and probability aggregates for a prediction market"],
  ["/markets/live", "Public real-time Server-Sent Events (SSE) stream for live market odds and pool updates (#1014)"],
  ["/markets/:id/live", "Public real-time Server-Sent Events (SSE) stream for single-market live updates (#1014)"],
  ["/leaderboard", "Public global player ranking and points leaderboard"],
  ["/stats", "Public platform-wide aggregate statistics (markets, volume, users, bets)"],
  ["/categories", "Public read-only market categories with open and total market counts (#1174)"],
];

function versionedPublicRoutes(): PublicRouteDefinition[] {
  return VERSIONED_PUBLIC_READ_ROUTES.flatMap(([path, reason]): PublicRouteDefinition[] => [
    { method: "GET", url: `${API_PREFIX}${path}`, auth: "public", reason },
    {
      method: "GET",
      url: `/api${path}`,
      auth: "public",
      reason: `Deprecated alias of ${API_PREFIX}${path}, kept until its Sunset date (#1175): ${reason}`,
    },
  ]);
}

/**
 * Explicit registry of intentionally public routes.
 *
 * Each route must include a specific justification (`reason`) documenting why it
 * does not require authentication. A new route is never implicitly public — any route
 * omitted from both lists fails the verification suite (#548).
 */
export const PUBLIC_ROUTES: readonly PublicRouteDefinition[] = Object.freeze([
  {
    method: "GET",
    url: "/api/docs",
    auth: "public",
    reason: "OpenAPI spec for integrators; served outside production and in production only when OPENAPI_PUBLIC=true (#603). Internal routes are excluded",
  },
  {
    method: "GET",
    url: "/healthz",
    auth: "public",
    reason: "Liveness probe for orchestrators and load balancers to determine process responsiveness",
  },
  {
    method: "GET",
    url: "/readyz",
    auth: "public",
    reason: "Readiness probe verifying DB and Redis dependencies before routing external traffic",
  },
  {
    method: "GET",
    url: "/resolution-status",
    auth: "public",
    reason: "Public operational health check and market resolution status feed",
  },
  {
    method: "GET",
    url: "/status",
    auth: "public",
    reason: "Public operational status feed consumed by independent status page monitoring",
  },
  ...versionedPublicRoutes(),
  {
    method: "GET",
    url: "/api/v1/profile/:address",
    auth: "public",
    reason: "Public player profile and bet history by Stellar public key address",
  },
  {
    method: "GET",
    url: "/api/v1/profile/:address/bets",
    auth: "public",
    reason: "Public read-only paginated bet history for a Stellar address",
  },
  {
    method: "GET",
    url: "/api/v1/profile/:address/claimable",
    auth: "public",
    reason: "Public read-only claimable positions for a Stellar address, derived from indexed chain data (#1172)",
  },
  {
    method: "GET",
    url: "/api/v1/profile/:address/referrals",
    auth: "public",
    reason: "Public read-only referral count, earnings and referred addresses, mirroring on-chain getters (#1173)",
  },
  {
    method: "POST",
    url: "/api/v1/webhooks",
    auth: "public",
    reason: "Third-party integrators can register a webhook subscription",
  },
  {
    method: "DELETE",
    url: "/api/v1/webhooks/:id",
    auth: "public",
    reason: "Third-party integrators can deactivate a webhook subscription",
  },
  {
    method: "GET",
    url: "/api/v1/webhooks/:id/deliveries",
    auth: "public",
    reason: "Integrators can inspect their webhook delivery attempts",
  },
]);

/** Complete route authentication registry combining protected and public classifications. */
export const ROUTE_AUTH_REGISTRY: readonly RouteAuthDefinition[] = Object.freeze([
  ...PROTECTED_ROUTES,
  ...PUBLIC_ROUTES,
]);

/**
 * Normalizes an HTTP method and URL path for robust comparison across route formats.
 * Normalizes parameter formats (`:id` and `{id}`) to canonical `:id`, trims whitespace,
 * converts method to uppercase, and strips trailing slashes.
 */
export function normalizeRouteKey(method: string, path: string): string {
  const normMethod = method.trim().toUpperCase();
  const normPath =
    path
      .trim()
      .replace(/\{([A-Za-z0-9_]+)\}/g, ":$1")
      .replace(/\/+$/, "") || "/";
  return `${normMethod} ${normPath}`;
}

export interface RouteClassificationResult {
  /** Routes that matched a definition in the registry. */
  classified: {
    method: string;
    url: string;
    canonicalKey: string;
    auth: RouteAuthType;
    definition: RouteAuthDefinition;
  }[];
  /** Routes present on the Fastify instance that are in neither the protected nor public list. */
  unclassified: {
    method: string;
    url: string;
    canonicalKey: string;
  }[];
  /** Routes defined in the registry that were not found on the Fastify instance. */
  unregistered: {
    canonicalKey: string;
    auth: RouteAuthType;
  }[];
  protectedRoutes: readonly ProtectedRouteDefinition[];
  publicRoutes: readonly PublicRouteDefinition[];
}

/**
 * Evaluates a list of registered routes against the route authentication registry.
 * Discovers any unclassified routes (fail-closed) and any stale registry definitions.
 */
export function classifyFastifyRoutes(
  registeredRoutes: { method: string; url: string }[],
  registry: readonly RouteAuthDefinition[] = ROUTE_AUTH_REGISTRY,
): RouteClassificationResult {
  const registryMap = new Map<string, RouteAuthDefinition>();
  for (const entry of registry) {
    registryMap.set(normalizeRouteKey(entry.method, entry.url), entry);
  }

  const classified: RouteClassificationResult["classified"] = [];
  const unclassified: RouteClassificationResult["unclassified"] = [];
  const seenKeys = new Set<string>();

  for (const route of registeredRoutes) {
    const canonicalKey = normalizeRouteKey(route.method, route.url);
    seenKeys.add(canonicalKey);
    const match = registryMap.get(canonicalKey);
    if (match) {
      classified.push({
        method: route.method,
        url: route.url,
        canonicalKey,
        auth: match.auth,
        definition: match,
      });
    } else {
      unclassified.push({
        method: route.method,
        url: route.url,
        canonicalKey,
      });
    }
  }

  const unregistered: RouteClassificationResult["unregistered"] = [];
  for (const [key, entry] of registryMap.entries()) {
    if (!seenKeys.has(key)) {
      unregistered.push({
        canonicalKey: key,
        auth: entry.auth,
      });
    }
  }

  return {
    classified,
    unclassified,
    unregistered,
    protectedRoutes: PROTECTED_ROUTES,
    publicRoutes: PUBLIC_ROUTES,
  };
}

/**
 * Asserts that every route on the Fastify instance is classified and that no stale
 * entries remain in the registry. Throws if any unclassified or orphaned route exists.
 */
export function assertAllRoutesClassified(
  registeredRoutes: { method: string; url: string }[],
  registry: readonly RouteAuthDefinition[] = ROUTE_AUTH_REGISTRY,
): void {
  const result = classifyFastifyRoutes(registeredRoutes, registry);
  if (result.unclassified.length > 0) {
    const unclassifiedList = result.unclassified.map((r) => r.canonicalKey).join(", ");
    throw new Error(
      `Unclassified route(s) detected on Fastify instance: [${unclassifiedList}]. ` +
      `Every route must be explicitly classified in ROUTE_AUTH_REGISTRY as either protected or public.`
    );
  }
  if (result.unregistered.length > 0) {
    const unregisteredList = result.unregistered.map((r) => r.canonicalKey).join(", ");
    throw new Error(
      `Stale registry route(s) not found on Fastify instance: [${unregisteredList}]. ` +
      `ROUTE_AUTH_REGISTRY must only contain routes actually registered on the server.`
    );
  }
}
