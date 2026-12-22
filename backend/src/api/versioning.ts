import type { FastifyInstance, FastifyPluginAsync, RouteOptions } from "fastify";

/**
 * API versioning for the routes that predate `/api/v1` (#1175).
 *
 * Markets, leaderboard, stats and categories used to be served at `/api/...`.
 * They now live under `/api/v1/...` like every other feature route, and the old
 * paths stay mounted as deprecated aliases until {@link LEGACY_API_SUNSET}. Both
 * mounts run the same handlers against the same caches, so an alias returns a
 * byte-identical body; it only adds the headers below:
 *
 * - `Deprecation: @<unix seconds>` (RFC 9745): when the alias was deprecated.
 * - `Sunset: <HTTP-date>` (RFC 8594): when the alias stops being served.
 * - `Link: <successor>; rel="successor-version"`: the `/api/v1` path to move to.
 */

/** Prefix of the unversioned aliases. */
export const LEGACY_API_PREFIX = "/api";

/** Prefix of the current API version; mirrors `API_PREFIX` in ./index.ts. */
export const VERSIONED_API_PREFIX = "/api/v1";

/** When the unversioned aliases were deprecated. */
export const LEGACY_API_DEPRECATED_AT = new Date("2026-12-18T00:00:00.000Z");

/** When the unversioned aliases will be removed. */
export const LEGACY_API_SUNSET = new Date("2027-06-30T00:00:00.000Z");

/** `Deprecation` header value: an RFC 9745 structured-field date. */
export function deprecationHeaderValue(at: Date = LEGACY_API_DEPRECATED_AT): string {
  return `@${Math.floor(at.getTime() / 1000)}`;
}

/** `Sunset` header value: an RFC 8594 HTTP-date. */
export function sunsetHeaderValue(at: Date = LEGACY_API_SUNSET): string {
  return at.toUTCString();
}

/**
 * The `/api/v1` path that replaces a legacy `/api/...` path, query string kept.
 * Returns the input unchanged when it is not a legacy alias path.
 */
export function successorPath(url: string): string {
  if (url.startsWith(`${VERSIONED_API_PREFIX}/`) || !url.startsWith(`${LEGACY_API_PREFIX}/`)) {
    return url;
  }
  return `${VERSIONED_API_PREFIX}${url.slice(LEGACY_API_PREFIX.length)}`;
}

/**
 * Maps a `/api/v1/...` path to its unversioned spelling so per-route tables
 * keyed on the historical paths (rate limits, cache policies) apply to both
 * mounts, and both share one rate-limit bucket. Other paths pass through.
 */
export function canonicalLegacyPath(path: string): string {
  if (path === VERSIONED_API_PREFIX) return LEGACY_API_PREFIX;
  if (path.startsWith(`${VERSIONED_API_PREFIX}/`)) {
    return `${LEGACY_API_PREFIX}${path.slice(VERSIONED_API_PREFIX.length)}`;
  }
  return path;
}

/**
 * Registers `routes` twice: under `/api/v1`, and under `/api` as a deprecated
 * alias. Route modules declare paths relative to the prefix they are given.
 *
 * The alias lives in its own encapsulated context, so its hooks never touch the
 * versioned routes: every alias response gets the deprecation headers, and
 * every alias operation is flagged `deprecated` in the OpenAPI document.
 */
export function registerVersionedWithLegacyAlias(
  app: FastifyInstance,
  routes: (scope: FastifyInstance, basePath: string) => void,
): void {
  const versioned: FastifyPluginAsync = async (scope) => {
    routes(scope, VERSIONED_API_PREFIX);
  };

  const legacy: FastifyPluginAsync = async (scope) => {
    scope.addHook("onRoute", (route: RouteOptions) => {
      route.schema = {
        ...(route.schema ?? {}),
        deprecated: true,
      } as RouteOptions["schema"];
    });
    // Set on the raw response so the headers also reach handlers that write
    // the head themselves (the SSE live feeds) and therefore never run onSend.
    scope.addHook("onRequest", async (request, reply) => {
      reply.raw.setHeader("Deprecation", deprecationHeaderValue());
      reply.raw.setHeader("Sunset", sunsetHeaderValue());
      reply.raw.setHeader("Link", `<${successorPath(request.url)}>; rel="successor-version"`);
    });
    routes(scope, LEGACY_API_PREFIX);
  };

  app.register(versioned);
  app.register(legacy);
}
