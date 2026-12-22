import { Pool, types } from "pg";
import { MARKET_CATEGORIES, type FilterableMarketCategory } from "@ipredict/shared";
import type { MarketRow } from "./types.js";
import * as poolModule from "./pool.js";
import { decodeCursor, encodeCursor } from "../lib/pagination.js";

// Ensure the pg driver returns NUMERIC as a string rather than parsing it as a lossy JS number
types.setTypeParser(types.builtins.NUMERIC, (val: string) => val);

export type MarketFilter = "active" | "resolved" | "ended" | "cancelled" | "all";
export type MarketSort = "newest" | "volume" | "ending_soon" | "bettors";
export type MarketCategory = FilterableMarketCategory;

export type GetMarketsInput = {
  filter?: MarketFilter;
  category?: MarketCategory;
  sort?: MarketSort;
  page?: number;
  limit?: number;
  cursor?: string;
  keyset?: boolean;
};

// Re-export for backwards compatibility
export type { MarketRow };

export type GetMarketsResult = {
  rows: MarketRow[];
  total: number;
  page: number;
  limit: number;
  nextCursor?: string;
};

export type Queryable = {
  query<T>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
};

let fallbackPool: Pool | undefined;

/**
 * Default executor for market reads.
 *
 * Market listings/details are tolerant of slight staleness, so they use the
 * read pool: the replica when one is configured and healthy, otherwise the
 * primary (unchanged behaviour for existing deployments). The namespace
 * access keeps this module loadable by tests that mock `db/pool.js` with only
 * the primary pool.
 */
function getDefaultDb(): Queryable {
  const readPool = (poolModule as { readPool?: Queryable }).readPool;
  if (readPool) {
    return readPool;
  }

  // Fallback for partial mocks and for callers that use this module without
  // the shared pool. Production always takes the branch above.
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required");
  }
  fallbackPool ??= new Pool({ connectionString });
  return fallbackPool;
}

const MARKET_COLUMNS = `
  id,
  question,
  image_url,
  category,
  end_time,
  total_yes,
  total_no,
  resolved,
  outcome,
  cancelled,
  creator,
  bet_count,
  created_at,
  updated_at
`;

/**
 * Sort expressions, each ending in a unique `id` tiebreaker.
 *
 * The tiebreaker is load-bearing for pagination, not cosmetic: without a
 * trailing unique term, rows that tie on the sort key have an order Postgres
 * does not guarantee, so two page requests reading the same snapshot can
 * disagree about which rows fall inside each LIMIT/OFFSET window — surfacing
 * as a row repeated across pages or skipped between them. `id` is unique and
 * immutable, which makes every sort a total order.
 */
const ORDER_BY: Record<MarketSort, string> = {
  newest: "created_at DESC, id DESC",
  volume: "(total_yes + total_no) DESC, created_at DESC, id DESC",
  ending_soon: "end_time ASC, id ASC",
  bettors: "bet_count DESC, created_at DESC, id DESC",
};

const ACTIVE_CLAUSE =
  "resolved = false AND cancelled = false AND end_time > EXTRACT(EPOCH FROM NOW())::BIGINT";

const FILTER_CLAUSES: Record<MarketFilter, string> = {
  active: ACTIVE_CLAUSE,
  resolved: "resolved = true",
  ended:
    "resolved = false AND cancelled = false AND end_time <= EXTRACT(EPOCH FROM NOW())::BIGINT",
  cancelled: "cancelled = true",
  all: "",
};

/**
 * Looks `key` up in a fixed allowlist table, rejecting anything that is not
 * one of its own keys. Own-property lookup matters: a value such as
 * `constructor` or `__proto__` would otherwise resolve to an
 * `Object.prototype` member and reach the SQL text.
 */
function allowlisted<T>(table: Record<string, T>, key: string, name: string): T {
  if (!Object.hasOwn(table, key)) {
    throw new Error(`unsupported ${name}: ${key}`);
  }
  return table[key];
}

/**
 * The ORDER BY expression for `sort`. Only the fixed `ORDER_BY` text ever
 * reaches SQL, so the sort value is checked here, at construction, rather than
 * relying on the API layer's zod enum to have run first.
 */
export function buildMarketsOrderBy(sort: MarketSort): string {
  return allowlisted(ORDER_BY, sort, "sort");
}

/**
 * Builds the WHERE clause and its bind values. Every user-supplied value is a
 * `$n` placeholder, and the numbering is derived from the bind values pushed so
 * far, so `LIMIT`/`OFFSET` placed after it can take `values.length + 1` and
 * `+ 2` without a separate counter.
 */
export function buildMarketsWhere({
  filter,
  category,
  sort,
}: Required<Pick<GetMarketsInput, "filter" | "sort">> & Pick<GetMarketsInput, "category">): {
  whereSql: string;
  values: unknown[];
} {
  const filterClause = allowlisted(FILTER_CLAUSES, filter, "filter");
  allowlisted(ORDER_BY, sort, "sort");

  const values: unknown[] = [];
  const conditions: string[] = [];

  if (category) {
    values.push(category);
    conditions.push(`category = $${values.length}`);
  }

  if (filterClause) {
    conditions.push(filterClause);
  }

  if (sort === "ending_soon") {
    conditions.push(ACTIVE_CLAUSE);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  return { whereSql, values };
}

export async function getMarkets(
  {
    filter = "all",
    category,
    sort = "newest",
    page = 1,
    limit = 20,
    cursor,
    keyset = false,
  }: GetMarketsInput,
  db: Queryable = getDefaultDb(),
): Promise<GetMarketsResult> {
  if (!Number.isInteger(page) || page < 1) {
    throw new Error("page must be a positive integer");
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("limit must be a positive integer");
  }

  const { whereSql, values: baseValues } = buildMarketsWhere({ filter, category, sort });
  const orderBy = buildMarketsOrderBy(sort);
  const offset = (page - 1) * limit;
  const useKeyset = keyset || Boolean(cursor);

  let cursorSql = "";
  let cursorValues: unknown[] = [];
  if (cursor) {
    const payload = decodeCursor(cursor);
    if (payload.sort !== sort || !Array.isArray(payload.values)) {
      throw new Error("Cursor does not match the requested market sort.");
    }
    cursorValues = payload.values as unknown[];
    const expectedLength = sort === "newest" || sort === "ending_soon" ? 2 : 3;
    if (cursorValues.length !== expectedLength) {
      throw new Error("Invalid market pagination cursor.");
    }
    const first = baseValues.length + 1;
    if (sort === "newest") {
      cursorSql = ` AND (created_at < $${first} OR (created_at = $${first} AND id < $${first + 1}))`;
    } else if (sort === "ending_soon") {
      cursorSql = ` AND (end_time > $${first} OR (end_time = $${first} AND id > $${first + 1}))`;
    } else if (sort === "volume") {
      cursorSql = ` AND ((total_yes + total_no) < $${first} OR ((total_yes + total_no) = $${first} AND (created_at < $${first + 1} OR (created_at = $${first + 1} AND id < $${first + 2}))))`;
    } else {
      cursorSql = ` AND (bet_count < $${first} OR (bet_count = $${first} AND (created_at < $${first + 1} OR (created_at = $${first + 1} AND id < $${first + 2}))))`;
    }
  }

  const sourceWhere = cursor
    ? (whereSql ? `${whereSql}${cursorSql}` : `WHERE ${cursorSql.slice(5)}`)
    : whereSql;
  const rowsValues = useKeyset
    ? cursor
      ? [...baseValues, ...cursorValues, limit]
      : [...baseValues, limit]
    : [...baseValues, limit, offset];
  const limitPlaceholder = useKeyset
    ? baseValues.length + cursorValues.length + 1
    : baseValues.length + 1;
  const offsetPlaceholder = baseValues.length + 2;

  // Fetch the page and its total row count (over the same filtered set) in a
  // single round trip using `COUNT(*) OVER ()`, rather than issuing a second
  // `SELECT COUNT(*)` query. This keeps the endpoint at one query instead of
  // two, so adding the total does not double the query cost/latency.
  //
  // Accuracy guarantee: because the count is computed by the same query, in
  // the same snapshot, as the page of rows it accompanies, it is an EXACT
  // count of rows matching the active filters as of that single query — not
  // an approximation, and not subject to drift from a second round trip that
  // could race with concurrent inserts/updates/deletes between two queries.
  // It reflects a point-in-time snapshot: a write that commits immediately
  // after the query runs will not be reflected until the next request.
  const rowsQuery = `
    SELECT
      ${MARKET_COLUMNS},
      COUNT(*) OVER ()::INT AS total_count
    FROM markets
    ${sourceWhere}
    ORDER BY ${orderBy}
    LIMIT $${limitPlaceholder}
    ${useKeyset ? "" : `OFFSET $${offsetPlaceholder}`}
  `;

  const { rows } = await db.query<MarketRow & { total_count: number }>(
    rowsQuery,
    rowsValues,
  );

  const total = cursor
    ? await countWhenEmptyPage(whereSql, baseValues, db)
    : rows.length > 0
      ? Number(rows[0].total_count)
      : await countWhenEmptyPage(whereSql, baseValues, db);

  let nextCursor: string | undefined;
  if (useKeyset && rows.length === limit) {
    const last = rows[rows.length - 1];
    if (sort === "newest") nextCursor = encodeCursor({ sort, values: [last.created_at, last.id] });
    if (sort === "ending_soon") nextCursor = encodeCursor({ sort, values: [last.end_time, last.id] });
    if (sort === "volume") nextCursor = encodeCursor({ sort, values: [Number(last.total_yes) + Number(last.total_no), last.created_at, last.id] });
    if (sort === "bettors") nextCursor = encodeCursor({ sort, values: [last.bet_count, last.created_at, last.id] });
  }

  return {
    rows: rows.map(({ total_count: _total_count, ...row }) => row as MarketRow),
    total,
    page,
    limit,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

/**
 * `COUNT(*) OVER ()` only appears on returned rows, so a page past the end of
 * the result set (e.g. an `offset` beyond the last row) comes back empty and
 * carries no count. In that case fall back to a plain `COUNT(*)` — this is
 * the only path where a second query is issued, and it's inherently rare
 * (an out-of-range page request).
 */
async function countWhenEmptyPage(
  whereSql: string,
  baseValues: unknown[],
  db: Queryable,
): Promise<number> {
  const { rows } = await db.query<{ total: number }>(
    `SELECT COUNT(*)::INT AS total FROM markets ${whereSql}`,
    baseValues,
  );
  return rows[0]?.total ?? 0;
}

export async function getMarketById(
  id: number,
  db: Queryable = getDefaultDb(),
): Promise<MarketRow | null> {
  if (!Number.isInteger(id) || id < 1) {
    throw new Error("id must be a positive integer");
  }

  const query = `
    SELECT
      ${MARKET_COLUMNS}
    FROM markets
    WHERE id = $1
    LIMIT 1
  `;

  const { rows } = await db.query<MarketRow>(query, [id]);
  return rows[0] ?? null;
}

// ── Resolution-delay detection (issue #645) ──────────────────────────────────
//
// The backend cannot observe the oracle aggregator process directly, so it
// infers an outage the same way a user would notice one: markets whose
// `end_time` passed well beyond the normal resolution lag and that are still
// neither resolved nor cancelled. Sustained, growing backlog == aggregator
// unavailable.

/** Overdue past `end_time` by more than this (seconds) before it counts as delayed. */
const DEFAULT_RESOLUTION_GRACE_SECONDS = Number(
  process.env.RESOLUTION_GRACE_SECONDS ?? 2 * 60 * 60,
);
/** Oldest overdue market beyond this (seconds) escalates `delayed` → `stalled`. */
const DEFAULT_RESOLUTION_STALLED_SECONDS = Number(
  process.env.RESOLUTION_STALLED_SECONDS ?? 12 * 60 * 60,
);

export type ResolutionHealthStatus = "on_time" | "delayed" | "stalled";

export type ResolutionDelayStatus = {
  status: ResolutionHealthStatus;
  /** Markets past `end_time` + grace, still unresolved and not cancelled. */
  overdueMarkets: number;
  /** Age of the oldest overdue market, in seconds; `null` when none. */
  oldestOverdueSeconds: number | null;
  /** IDs of overdue markets (capped), so a client can flag them individually. */
  delayedMarketIds: number[];
  graceSeconds: number;
  checkedAt: string;
};

export async function getResolutionDelayStatus(
  db: Queryable = getDefaultDb(),
  opts: {
    graceSeconds?: number;
    stalledSeconds?: number;
    now?: number;
    limitIds?: number;
  } = {},
): Promise<ResolutionDelayStatus> {
  const graceSeconds = opts.graceSeconds ?? DEFAULT_RESOLUTION_GRACE_SECONDS;
  const stalledSeconds = opts.stalledSeconds ?? DEFAULT_RESOLUTION_STALLED_SECONDS;
  const nowSeconds = Math.floor((opts.now ?? Date.now()) / 1000);
  const limitIds = opts.limitIds ?? 50;
  const cutoff = nowSeconds - graceSeconds;

  const { rows } = await db.query<{ id: string | number; end_time: string | number }>(
    `SELECT id, end_time
       FROM markets
      WHERE resolved = false
        AND cancelled = false
        AND end_time::bigint < $1
      ORDER BY end_time ASC
      LIMIT $2`,
    [cutoff, limitIds],
  );

  const overdueMarkets = rows.length;
  const oldestOverdueSeconds =
    overdueMarkets > 0 ? nowSeconds - Number(rows[0].end_time) : null;

  let status: ResolutionHealthStatus = "on_time";
  if (overdueMarkets > 0) {
    status =
      oldestOverdueSeconds !== null && oldestOverdueSeconds >= stalledSeconds
        ? "stalled"
        : "delayed";
  }

  return {
    status,
    overdueMarkets,
    oldestOverdueSeconds,
    delayedMarketIds: rows.map((r) => Number(r.id)),
    graceSeconds,
    checkedAt: new Date(nowSeconds * 1000).toISOString(),
  };
}

// ── Unmappable-market sweep (issue #745) ─────────────────────────────────────
//
// A market whose question no adapter can map is unresolvable by construction.
// Today that is discovered at expiry, when resolution is already urgent. The
// backend cannot run the oracle's mappability rules, so what it can do is
// hand out the *candidate set* — open markets, soonest to expire first — and
// let the oracle classify it. Splitting it this way keeps the category rules
// in one place instead of duplicating an adapter list into SQL.

/** A market the sweep should classify. Carries no symbol — the DB has none. */
export type UnmappableCandidate = {
  id: string;
  question: string;
  /** Stored category, e.g. "Crypto". Adapters use the lowercase form. */
  category: string;
  end_time: string;
};

export type UnmappableCandidateResult = {
  candidates: UnmappableCandidate[];
  /** Markets within `withinSeconds` of expiry, plus `includePastExpiry` ones. */
  checked: number;
  windowSeconds: number;
  includePastExpiry: boolean;
  checkedAt: string;
};

export async function getUnmappableCandidates(
  db: Queryable = getDefaultDb(),
  opts: {
    withinSeconds?: number;
    limit?: number;
    includePastExpiry?: boolean;
    now?: number;
  } = {},
): Promise<UnmappableCandidateResult> {
  const withinSeconds = opts.withinSeconds ?? Number(process.env.UNMAPPABLE_SWEEP_WINDOW_SECONDS ?? 30 * 24 * 3600);
  const limit = opts.limit ?? Number(process.env.UNMAPPABLE_SWEEP_LIMIT ?? 100);
  const includePastExpiry = opts.includePastExpiry ?? true;
  const nowSeconds = Math.floor((opts.now ?? Date.now()) / 1000);
  const cutoff = nowSeconds + withinSeconds;

  // `end_time` is a past deadline for markets that expired but have not been
  // resolved. Those are the most urgent of all, so they lead the list.
  const { rows } = await db.query<UnmappableCandidate>(
    `SELECT id::TEXT, question, category, end_time::TEXT
       FROM markets
      WHERE resolved = false
        AND cancelled = false
        AND ($1 OR end_time <= $2)
      ORDER BY end_time ASC
      LIMIT $3`,
    [includePastExpiry, cutoff, limit],
  );

  return {
    candidates: rows,
    checked: rows.length,
    windowSeconds: withinSeconds,
    includePastExpiry,
    checkedAt: new Date(nowSeconds * 1000).toISOString(),
  };
}

// ── Full-text search over market questions (issue #1169) ─────────────────────
//
// Users can filter markets by category and status but not by keyword, so
// finding one question out of thousands means scrolling. Search runs against
// the generated `search_vector` column (migration 0032) through a GIN index,
// ranked with `ts_rank` so the closest textual match leads the page.

/** Maximum accepted length, in characters, of a search query. */
export const MARKET_SEARCH_MAX_QUERY_LENGTH = 100;

/** Hard cap on results per search, matched to MAX_PAGINATION_LIMIT. */
export const MARKET_SEARCH_MAX_LIMIT = 100;

export type MarketSearchInput = {
  query: string;
  page?: number;
  limit?: number;
};

export type MarketSearchResult = GetMarketsResult;

/**
 * Normalises raw user input into a bounded, single-line query string:
 * trimmed, whitespace-collapsed, and capped at
 * {@link MARKET_SEARCH_MAX_QUERY_LENGTH} characters. Returns `null` when
 * nothing searchable remains.
 */
export function normaliseSearchQuery(raw: string): string | null {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.slice(0, MARKET_SEARCH_MAX_QUERY_LENGTH);
}

export async function searchMarkets(
  { query, page = 1, limit = 20 }: MarketSearchInput,
  db: Queryable = getDefaultDb(),
): Promise<MarketSearchResult> {
  const normalised = normaliseSearchQuery(query) ?? "";
  if (!Number.isInteger(page) || page < 1) {
    throw new Error("page must be a positive integer");
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("limit must be a positive integer");
  }

  // `plainto_tsquery` builds a safe tsquery from plain text — operators in
  // the input are treated as literals, never as tsquery syntax — so the
  // sanitised query goes straight into the parameterised call.
  const { rows } = await db.query<MarketRow & { total_count: number }>(
    `SELECT
       ${MARKET_COLUMNS},
       COUNT(*) OVER ()::INT AS total_count
     FROM markets
     WHERE search_vector @@ plainto_tsquery('english', $1)
     ORDER BY ts_rank(search_vector, plainto_tsquery('english', $1)) DESC,
              created_at DESC,
              id DESC
     LIMIT $2 OFFSET $3`,
    [normalised, Math.min(limit, MARKET_SEARCH_MAX_LIMIT), (page - 1) * limit],
  );

  const total = rows.length > 0 ? Number(rows[0].total_count) : 0;
  return {
    rows: rows.map(({ total_count: _total_count, ...row }) => row as MarketRow),
    total,
    page,
    limit,
  };
}

// ── Categories (#1174) ──────────────────────────────────────────────────────

export interface CategoryCount {
  /** Category name exactly as stored on-chain and in `markets.category`. */
  name: string;
  /** Markets still taking bets: not resolved, not cancelled, not past end time. */
  openMarkets: number;
  /** Every indexed market in the category, whatever its state. */
  totalMarkets: number;
}

/**
 * Every market category with its open and total market counts.
 *
 * The list starts from the contract's category enum (`MARKET_CATEGORIES`, the
 * registry's defaults) so a category with no markets yet is still listed, then
 * appends any other category the indexer has stored on a market. Counts come
 * from one grouped scan over `markets`, served by `idx_markets_category`.
 */
export async function getCategoryCounts(
  db: Queryable = getDefaultDb(),
): Promise<CategoryCount[]> {
  const { rows } = await db.query<{ name: string; open_markets: number; total_markets: number }>(
    `SELECT category AS name,
            COUNT(*) FILTER (WHERE ${ACTIVE_CLAUSE})::INT AS open_markets,
            COUNT(*)::INT AS total_markets
       FROM markets
      GROUP BY category`,
  );

  const counted = new Map(
    rows.map((row) => [
      row.name.trim(),
      { openMarkets: Number(row.open_markets), totalMarkets: Number(row.total_markets) },
    ]),
  );

  const canonical: string[] = [...MARKET_CATEGORIES];
  const discovered = [...counted.keys()]
    .filter((name) => name.length > 0 && !canonical.includes(name))
    .sort((a, b) => a.localeCompare(b));

  return [...canonical, ...discovered].map((name) => ({
    name,
    openMarkets: counted.get(name)?.openMarkets ?? 0,
    totalMarkets: counted.get(name)?.totalMarkets ?? 0,
  }));
}
