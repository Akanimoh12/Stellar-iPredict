# iPredict Backend API

REST API that serves market, bet, leaderboard, and stats data to the frontend —
reading from an indexed PostgreSQL copy of on-chain state (written by the
[`indexer/`](../indexer)) with a Redis cache in front, instead of hitting Soroban
RPC directly on every request.

> **Branch:** all work happens on `implementation-drips`. Open PRs against that
> branch, **not** `main`.

## Why this exists

The frontend currently reads markets directly from Soroban RPC. That works for
<100 markets but throttles and slows badly past ~500. This service is the
scalable read path. See [`docs/ORACLE_AND_BACKEND.md`](../docs/ORACLE_AND_BACKEND.md)
for the full design.

## Stack

- **Runtime:** Node.js 22+, TypeScript
- **HTTP:** Fastify
- **DB:** PostgreSQL 16 (shared with the indexer)
- **Cache:** Redis 7
- **Validation:** Zod
- **Stellar:** `@stellar/stellar-sdk`

## Layout

```
backend/
  src/
    api/         route handlers and colocated tests (*.test.ts)
    db/          query layer and colocated tests (*.test.ts)
    cache/       Redis client, cache helpers and colocated tests (*.test.ts)
    config/      env loading, validation and colocated tests (*.test.ts)
    lib/         shared utilities and colocated tests (*.test.ts)
    server.ts    Fastify bootstrap and colocated test
    index.ts     entrypoint
  test/          shared test setup, helpers (setup.ts, db.ts, contract-helpers.ts) & load testing
  package.json
  tsconfig.json
  .env.example
```

## Testing Convention

All backend tests follow a single, unified convention:
- **Colocation beside sources**: Tests live directly beside the modules they verify in `src/**/*.test.ts` (e.g. `src/api/markets.test.ts`, `src/db/markets.test.ts`, `src/lib/pagination.test.ts`).
- **No separate `__tests__` directories**: Standalone test folders like `src/__tests__/` and `src/db/__tests__/` are deprecated and consolidated into colocated `*.test.ts` files.
- **Shared test doubles & harnesses**: Global setup and database/bootstrap fixtures live in `src/test/` (e.g., `fakePool.ts`, `fakeRedis.ts`, `vitest.setup.ts`) and `test/` (e.g., `setup.ts`, `db.ts`).
- **Vitest configuration**: Vitest is configured to run `include: ["src/**/*.test.ts"]`.


## Getting started

```bash
cd backend
cp .env.example .env        # fill in DATABASE_URL, REDIS_URL, contract IDs
npm install
npm run dev                 # starts the API on :4000
```

You need Postgres and Redis running locally (see
[`infra/`](../infra) for a docker-compose that starts both).

Worked client examples (listing markets, paging, ETags, rate limits, errors) live in
[`../docs/API_EXAMPLES.md`](../docs/API_EXAMPLES.md). They are verified against a running instance with
`IPREDICT_API_URL=http://127.0.0.1:4000 npm run examples:verify`.

## Endpoints

See [`docs/ORACLE_AND_BACKEND.md`](../docs/ORACLE_AND_BACKEND.md#api-endpoints) for the architecture specification.
Each endpoint is tracked as its own issue.

Feature routes are served under `/api/v1`, mounted from the route index in
[`src/api/index.ts`](src/api/index.ts) — route files declare paths relative to
the version (`/profile/:address`), never the full `/api/v1/...`. A breaking
change means mounting a `v2` beside `v1`, not rewriting every route file.
Operational endpoints (`/healthz`, `/readyz`, `/api/docs`) stay unversioned: they are
infrastructure, not part of the contract clients code against.

### Summary Table

#### Live Endpoints

| Endpoint | Method | Category | Description | Cache / TTL |
| --- | --- | --- | --- | --- |
| `/healthz` | `GET` | System | Liveness probe (returns `{ "status": "ok" }`) | No cache |
| `/readyz` | `GET` | System | Readiness probe verifying DB (`pingDb`) & Redis (`pingRedis`) connectivity | No cache |
| `/api/docs` | `GET` | System | OpenAPI 3.1 specification JSON generated via `@fastify/swagger` | Dynamic |
| `/api/v1/profile/:address` | `GET` | Feature | User's bet history and leaderboard totals (`points`, `won_bets`, `lost_bets`) | DB query |
| `/api/v1/profile/:address/claimable` | `GET` | Feature | Unclaimed winnings, rewards-only claims and cancelled-market refunds for an address (#1172) | Redis cache per address (60s), evicted by the indexer on claim events |
| `/api/v1/profile/:address/referrals` | `GET` | Feature | Referral count, lifetime earnings and a page of referred addresses, matching the registry getters (#1173) | DB query (no-store) |
| `/api/v1/markets` | `GET` | Feature | List markets with status filter, category filter, sorting, and pagination | Redis cache (15s active / 30s default) |
| `/api/v1/markets/:id` | `GET` | Feature | Market details by positive integer ID | Redis cache (30s) |
| `/api/v1/leaderboard` | `GET` | Feature | Ranked player leaderboard sorted by points or bets with pagination | Redis cache (60s) |
| `/api/v1/stats` | `GET` | Feature | Global platform aggregate statistics (`totalMarkets`, `totalVolume`, `totalUsers`, `totalBets`) | Redis cache (60s) |
| `/api/v1/categories` | `GET` | Feature | Every market category with open and total market counts (#1174) | Redis cache (300s), evicted on market create/resolve/cancel |

The unversioned `/api/markets*`, `/api/leaderboard`, `/api/stats` and
`/api/categories` paths still answer as **deprecated aliases** until
2027-06-30: identical bodies plus `Deprecation`, `Sunset` and
`Link: <…>; rel="successor-version"` headers (#1175, `src/api/versioning.ts`).

#### Target / Planned Endpoints (Phase 2 & Oracle Workflows)

| Endpoint | Method | Category | Description | Auth / Security |
| --- | --- | --- | --- | --- |
| `/api/v1/markets/:id/bets` | `GET` | Feature | Paginated list of bets placed on a specific market | Public |
| `/api/oracle/submit` | `GET` / `POST` | Oracle | Outcome submission by authorized oracle providers | Bearer Token (`oracleApiKey`) |

---

### Endpoint Reference & Specifications

#### 1. Liveness Probe
- **Route**: `GET /healthz`
- **Description**: Lightweight health check for container orchestrators (Kubernetes / Docker).
- **Time Complexity**: $O(1)$
- **Response `200 OK`**:
  ```json
  { "status": "ok" }
  ```

#### 2. Readiness Probe
- **Route**: `GET /readyz`
- **Description**: Verifies active connectivity and latency for PostgreSQL database pool and Redis cache.
- **Time Complexity**: $O(1)$ ping operations.
- **Response `200 OK`** (Ready):
  ```json
  {
    "status": "ready",
    "checks": {
      "db": { "ok": true, "latencyMs": 2.4 },
      "redis": { "ok": true, "latencyMs": 1.1 }
    }
  }
  ```
- **Response `503 Service Unavailable`** (Not Ready):
  ```json
  {
    "status": "not ready",
    "checks": {
      "db": { "ok": false, "error": "Connection refused" },
      "redis": { "ok": true, "latencyMs": 1.0 }
    }
  }
  ```

#### 3. OpenAPI Documentation Spec
- **Route**: `GET /api/docs`
- **Description**: Serves the auto-generated OpenAPI 3.1.0 specification document for all registered schemas.
- **Time Complexity**: $O(1)$ schema serialization.
- **Response `200 OK`**: JSON OpenAPI 3.1.0 specification object.

#### 4. User Profile
- **Route**: `GET /api/v1/profile/:address`
- **Description**: Retrieves a user's bet history and leaderboard aggregates by Stellar public key address.
- **Parameters**:
  - `address` (path, string): Valid 56-character Stellar public key matching `/^G[A-Z2-7]{55}$/`.
- **Time Complexity**: $O(K + \log N)$ where $K$ is user's bet count and $N$ is leaderboard rows (indexed B-tree lookup).
- **Response `200 OK`**:
  ```json
  {
    "bets": [
      {
        "market_id": "1",
        "bettor": "GDHQ6TNWZ4V2JVCDWEUVW7YKFBXCOQZRRUCT27LAKES3PGOE6JSZMSMD",
        "net_amount": "98.0000000",
        "gross_amount": "100.0000000",
        "is_yes": true,
        "claimed": false,
        "created_at": "2026-07-27T10:00:00.000Z"
      }
    ],
    "points": "83",
    "won_bets": 2,
    "lost_bets": 0
  }
  ```
- **Response `400 Bad Request`**:
  ```json
  {
    "error": "Bad Request",
    "message": "Invalid Stellar address format"
  }
  ```

#### 5. List Markets
- **Route**: `GET /api/v1/markets`
- **Description**: Fetch prediction markets with query filtering, sorting, and pagination. Served via cache-aside Redis.
- **Query Parameters**:
  - `filter` (enum: `active` | `resolved` | `ended` | `cancelled` | `all`, default: `all`)
  - `category` (enum: `Crypto` | `Sports` | `Politics` | `Entertainment` | `Science`, optional)
  - `sort` (enum: `newest` | `volume` | `ending_soon` | `bettors`, default: `newest`)
  - `page` (integer $\ge 1$, default: `1`)
  - `limit` (integer $1..100$, default: `20`)
- **Time Complexity**: $O(1)$ on Redis cache hit; $O(M \log M)$ DB index scan on cache miss bounded by `limit`.
- **Response `200 OK`**:
  ```json
  {
    "markets": [
      {
        "id": 1,
        "question": "Will XLM exceed $0.50 by end of Q2 2026?",
        "image_url": "https://ipredict.app/images/xlm.png",
        "category": "Crypto",
        "end_time": "1775000000",
        "total_yes": "500.0000000",
        "total_no": "300.0000000",
        "resolved": false,
        "outcome": null,
        "cancelled": false,
        "creator": "GDHQ6TNWZ4V2JVCDWEUVW7YKFBXCOQZRRUCT27LAKES3PGOE6JSZMSMD",
        "bet_count": 12,
        "created_at": "2026-02-01T00:00:00.000Z",
        "updated_at": "2026-02-01T00:00:00.000Z"
      }
    ],
    "total": 1,
    "page": 1,
    "limit": 20
  }
  ```

#### 6. Market Detail
- **Route**: `GET /api/v1/markets/:id`
- **Description**: Retrieves single market record by positive integer ID.
- **Parameters**:
  - `id` (path, string): Positive integer market ID.
- **Time Complexity**: $O(1)$ Redis cache hit / DB primary key lookup.
- **Response `200 OK`**: Market object.
- **Response `404 Not Found`**:
  ```json
  {
    "error": {
      "code": "NOT_FOUND",
      "message": "Market not found"
    }
  }
  ```

#### 7. Leaderboard Rankings
- **Route**: `GET /api/v1/leaderboard`
- **Description**: Paginated list of top players ranked by points or bet count.
- **Query Parameters**:
  - `offset` (integer $\ge 0$, default: `0`)
  - `limit` (integer $1..100$, default: `20`)
  - `sort` (enum: `points` | `bets`, default: `points`)
- **Time Complexity**: $O(1)$ on Redis cache hit; $O(\log N + K)$ indexed scan.
- **Response `200 OK`**:
  ```json
  {
    "players": [
      {
        "address": "GDHQ6TNWZ4V2JVCDWEUVW7YKFBXCOQZRRUCT27LAKES3PGOE6JSZMSMD",
        "display_name": "CryptoKing",
        "points": "83",
        "won_bets": 5,
        "lost_bets": 1
      }
    ],
    "total": 31
  }
  ```

#### 8. Global Platform Statistics
- **Route**: `GET /api/v1/stats`
- **Description**: Aggregate platform metrics including total markets, volume, distinct users, and bets.
- **Time Complexity**: $O(1)$ on Redis cache hit; aggregate DB query (60s TTL).
- **Response `200 OK`**:
  ```json
  {
    "totalMarkets": 15,
    "totalVolume": "12500.5000000",
    "totalUsers": 31,
    "totalBets": 142
  }
  ```

#### 9. Market Bets (Target / Planned)
- **Route**: `GET /api/v1/markets/:id/bets`
- **Description**: Paginated list of bets placed on a specific market.
- **Query Parameters**: `page`, `limit`.

#### 10. Oracle Resolution Submission (Target / Planned)
- **Route**: `POST /api/oracle/submit`
- **Description**: Post outcome submissions signed by authorized oracle providers.
- **Authentication**: Bearer API key (`oracleApiKey`).
- **Body**: `{ "marketId": 1, "outcome": true, "signature": "...", "provider": "..." }`

## API hardening

- **CORS** — allowlist only, from `CORS_ORIGINS` (comma-separated). Unset falls
  back to `http://localhost:3000`; an empty value allows no browser origin.
  Requests without an `Origin` header (curl, health checks, service-to-service)
  are unaffected. A disallowed origin gets a normal response with no CORS
  headers, which is what makes the browser block the read.
- **Security headers** — `@fastify/helmet` with a locked-down CSP (`default-src
  'none'`), `frame-ancestors 'none'`, HSTS and `Referrer-Policy: no-referrer`.
- **Request logging** — one structured line per request carrying a correlation
  id, echoed back in the `x-request-id` response header. A valid inbound
  `x-request-id` is reused so a trace survives the frontend → API hop.
- **OpenAPI** — adding a `schema` to a route documents it automatically; there
  is no separate spec file to keep in sync.
- **Errors** — every failure, including unknown routes, is one envelope:
  `{ "error": { "code": "...", "message": "..." } }`. An unknown path is a `404`
  (`NOT_FOUND`); a known path called with the wrong method is a `405`
  (`METHOD_NOT_ALLOWED`) carrying an `Allow` header, rather than Fastify's
  default 404 that reads as "this resource does not exist" when it does.

## Testing

Most of `npm test` is unit tests against a stubbed `Queryable`/`Pool`, so it
runs with no external services. A smaller set of **integration** tests in
[`test/setup.test.ts`](test/setup.test.ts) boots the real app (`buildServer`,
no mocked query layer) against an actual Postgres instance:

```bash
cd ../infra && docker compose -f docker-compose.dev.yml up -d postgres
cd ../backend
psql "postgres://ipredict:ipredict@localhost:5432/postgres" -c "CREATE DATABASE ipredict_test"
npm test
```

[`test/setup.ts`](test/setup.ts) applies `db/migrations` to whatever database
`TEST_DATABASE_URL` (or `DATABASE_URL`) points at — defaulting to
`postgres://ipredict:ipredict@localhost:5432/ipredict_test` — and truncates
the managed tables between tests. If that database isn't reachable, the
integration suite skips itself instead of failing, so `npm test` still passes
on a machine with no Postgres running (there's no CI wired up yet — see
`CONTRIBUTING.md`).

## Contributing

1. Pick an open issue labelled `area:backend` (or `area:api`).
2. Comment to claim it.
3. Branch off `implementation-drips`, implement, open a PR back to
   `implementation-drips`.

## OpenAPI contract snapshot

The generated spec is snapshotted in `src/api/__snapshots__/openapi.spec.json`
and checked by `src/api/openapi.test.ts`. Keys are sorted and the file is
pretty-printed, so a changed route schema shows up as an ordinary line diff in
the pull request — read it: that diff *is* the change to the contract clients
depend on.

If the test fails and the change is unintended, fix the route schema. If the
change is intentional:

```bash
cd backend
npm run test:openapi:update   # regenerates the snapshot
git diff src/api/__snapshots__/openapi.spec.json   # review the contract change
```

Commit the updated snapshot with the schema change, and call out breaking
changes (removed paths/fields, tightened types) in the PR description.

## OpenAPI response contracts

Run from the repository root after `npm ci` and
`npm run build --workspace=@ipredict/shared`:

```bash
npm run test:contract --workspace=ipredict-backend
```

The suite uses the production `buildServer` and generated OpenAPI 3.1 document.
All 16 documented operations have a response validated with AJV 2020, including
oracle authentication failures. Database queries and dependency probes use test
doubles; route handlers, query modules, serialization, and error handling remain
real. The route inventory assertion requires a new case whenever an operation is
added. Existing frontend shape contracts remain in `src/api/frontend-contract.test.ts`.

Every exercised response is compared recursively with its handler payload captured
before serialization. Mutation tests add an undeclared field to market and bet rows
and prove the preservation check fails when Fastify strips it. Additional helper
tests cover nested references, missing fields, invalid types, nulls, and nested arrays.
Validators are cached per immutable specification. These checks do not replace
PostgreSQL/Redis integration tests or establish performance/memory guarantees.
