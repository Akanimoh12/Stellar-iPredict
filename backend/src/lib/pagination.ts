export const MAX_PAGINATION_LIMIT = 100;
export const MAX_PAGINATION_OFFSET = 10_000;

export interface PaginationParams {
  limit: number;
  offset: number;
}

export interface KeysetPaginationParams {
  limit: number;
  cursor?: string;
}

export interface KeysetPage<T> {
  data: T[];
  nextCursor?: string;
  limit: number;
}

export function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): Record<string, unknown> {
  if (!cursor || typeof cursor !== "string") {
    throw new RangeError("Cursor must be a non-empty string.");
  }

  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const payload = JSON.parse(decoded);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("Cursor payload must be an object.");
    }
    return payload as Record<string, unknown>;
  } catch {
    throw new RangeError("Invalid pagination cursor.");
  }
}

export function parseKeysetPagination(
  query: Record<string, unknown>,
  defaultLimit = 20,
  maxLimit = MAX_PAGINATION_LIMIT,
): KeysetPaginationParams {
  let limit = defaultLimit;
  if (query?.limit !== undefined && query.limit !== null) {
    const parsedLimit = parseInt(String(query.limit), 10);
    if (!Number.isNaN(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, maxLimit);
    }
  }

  const cursor =
    typeof query?.cursor === "string" && query.cursor.length > 0
      ? query.cursor
      : undefined;
  return { limit, ...(cursor ? { cursor } : {}) };
}

export function keysetPage<T>(
  data: T[],
  limit: number,
  nextCursor?: string,
): KeysetPage<T> {
  return {
    data,
    limit,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

export interface PaginatedResponse<T> {
  data: T[];
  /**
   * Total number of rows matching the active filters (not just this page).
   *
   * Accuracy guarantee: callers should compute `total` in the SAME query
   * that fetches `data` — e.g. via a `COUNT(*) OVER ()` window function
   * added to the paginated SELECT — rather than with a second, separate
   * `COUNT(*)` query. Computed this way, `total` is an EXACT count of rows
   * matching the filters as of that single query's snapshot: it can't drift
   * from a concurrent write racing between two round trips, and it doesn't
   * double the query cost of the endpoint (still one query, one round trip).
   * It does not reflect writes that commit after the query ran; the next
   * request will pick those up.
   *
   * (For tables large enough that even one exact `COUNT(*) OVER ()` is too
   * costly, an approximate count from planner statistics — e.g.
   * `reltuples`/`pg_class` — is a reasonable alternative, but then this
   * guarantee must be downgraded to "approximate" in the endpoint's own
   * docs.)
   */
  total: number;
  limit: number;
  offset: number;
  /** URL for the next page, omitted on the last page or when no context is given. */
  nextUrl?: string;
  /** URL for the previous page, omitted on the first page or when no context is given. */
  prevUrl?: string;
}

/**
 * Parses limit and offset from an unknown query object.
 * Falls back to default values if parameters are missing or invalid.
 */
export function parsePagination(
  query: Record<string, unknown>,
  defaultLimit = 20,
  maxLimit = MAX_PAGINATION_LIMIT,
  maxOffset = MAX_PAGINATION_OFFSET
): PaginationParams {
  let limit = defaultLimit;
  let offset = 0;

  if (query && query.limit !== undefined && query.limit !== null) {
    const parsedLimit = parseInt(String(query.limit), 10);
    if (!Number.isNaN(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, maxLimit);
    }
  }

  if (query && query.offset !== undefined && query.offset !== null) {
    const parsedOffset = parseInt(String(query.offset), 10);
    if (!Number.isNaN(parsedOffset) && parsedOffset >= 0) {
      if (parsedOffset > maxOffset) {
        throw new RangeError(
          `Pagination offset ${parsedOffset} exceeds the maximum ${maxOffset}. Use cursor-based pagination for deeper results.`,
        );
      }
      offset = parsedOffset;
    }
  }

  return { limit, offset };
}

/**
 * Builds a page URL by cloning the request's query parameters and overriding
 * only `limit` and `offset`, so all filters are preserved.
 */
function buildPageUrl(
  context: PaginationLinkContext,
  limit: number,
  offset: number
): string {
  const search = new URLSearchParams();

  const source = context.query ?? {};
  for (const [key, value] of Object.entries(source)) {
    if (key === 'limit' || key === 'offset') continue;
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) {
          search.append(key, String(item));
        }
      }
    } else {
      search.append(key, String(value));
    }
  }

  search.set('limit', String(limit));
  search.set('offset', String(offset));

  const queryString = search.toString();
  return queryString ? `${context.path}?${queryString}` : context.path;
}

/**
 * Constructs a standard paginated response envelope.
 *
 * When `context` is provided, `nextUrl` and `prevUrl` are added to the body.
 * `nextUrl` is omitted on the last page (`offset + limit >= total`) and
 * `prevUrl` is omitted on the first page (`offset === 0`).
 */
export function paginatedResponse<T>(
  data: T[],
  total: number,
  params: PaginationParams,
  context?: PaginationLinkContext
): PaginatedResponse<T> {
  const response: PaginatedResponse<T> = {
    data,
    total,
    limit: params.limit,
    offset: params.offset,
  };

  if (context) {
    if (params.offset + params.limit < total) {
      response.nextUrl = buildPageUrl(
        context,
        params.limit,
        params.offset + params.limit
      );
    }
    if (params.offset > 0) {
      response.prevUrl = buildPageUrl(
        context,
        params.limit,
        Math.max(0, params.offset - params.limit)
      );
    }
  }

  return response;
}

/**
 * Formats pagination URLs into an RFC 5988 `Link` header value, e.g.
 * `<https://example.com/api/items?limit=20&offset=20>; rel="next"`.
 * Returns `undefined` when there are no links to include.
 */
export function buildLinkHeader(
  links: { nextUrl?: string; prevUrl?: string }
): string | undefined {
  const parts: string[] = [];
  if (links.nextUrl) parts.push(`<${links.nextUrl}>; rel="next"`);
  if (links.prevUrl) parts.push(`<${links.prevUrl}>; rel="prev"`);
  return parts.length > 0 ? parts.join(', ') : undefined;
}

// Backward-compatible aliases for existing imports.
export const parsePaginationParams = parsePagination;
export const createPaginatedResponse = paginatedResponse;
