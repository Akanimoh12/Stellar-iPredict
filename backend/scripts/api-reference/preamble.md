# iPredict Backend API Reference

> **Branch:** all work happens on `implementation-drips`. Open PRs against that
> branch, **not** `main`.

> This reference is generated from the backend source on `implementation-drips`
> (mostly `backend/src/api/*` and `backend/src/server.ts`). It is machine-checked
> against the route registrations in `backend/src`. A live, always-current
> OpenAPI 3.1 document is served by the API itself at `GET /api/docs`.

## Overview

The API is a **Fastify** service (`backend/src/server.ts`) that serves market,
bet, leaderboard, and stats data to the frontend. It reads from an indexed
PostgreSQL copy of on-chain state (written by the
[`indexer/`](../indexer)) with an optional Redis cache-aside layer in front.

### Base URL

- Default local port: **`4000`** (`PORT` env, see
  [`backend/.env.example`](../backend/.env.example)).
- Listen host: `0.0.0.0` (`HOST` env).
- Example: `http://localhost:4000/api/v1/markets`

### Versioning

- Operational endpoints (`/healthz`, `/readyz`, `/status`, `/api/docs`) are **unversioned**.
- Feature routes are served under **`/api/v1`** (mounted in
  `backend/src/api/index.ts` as `API_PREFIX = /api/v1`). Route files declare
  paths relative to the version, so `profile/:address` resolves to
  `/api/v1/profile/:address`.
- Markets (`/api/v1/markets*`), leaderboard, stats and categories are also
  served under `/api/v1` (#1175). Their historical unversioned paths
  (`/api/markets*`, `/api/leaderboard`, `/api/stats`, `/api/categories`)
  remain as **deprecated aliases**: same handlers, same caches, byte-identical
  bodies, plus the deprecation headers below. Both spellings share one
  rate-limit bucket and one cache policy. See `backend/src/api/versioning.ts`.

#### Versioning and compatibility policy

How a breaking change is shipped and announced, and how releases are versioned,
is in [Releasing and Versioning](RELEASING.md#api-versioning-and-breaking-changes).

- The version in the URL is the API's major version. New versioned feature
  routes use `/api/vN`; the OpenAPI `info.version` value describes the
  specification and is not a substitute for the URL version.
- Backward-compatible additions, such as new endpoints and optional request or
  response fields, stay in the current version. Clients should ignore unknown
  response fields.
- Removing or renaming an endpoint or field, changing a field's type or
  meaning, making an optional input required, or otherwise changing existing
  behavior incompatibly requires a new major version. A new version is mounted
  alongside the old one; existing versioned paths are not silently redirected
  to or changed into the new version.
- The unversioned aliases are retired on their Sunset date (below); new code
  should call the `/api/v1` paths only.

#### Deprecation policy

- A version or endpoint will be deprecated only after its replacement is
  available. The deprecation notice will identify the affected routes, the
  replacement, migration guidance, and the planned retirement date in this
  reference and the generated OpenAPI document.
- Deprecated responses will include the standard `Deprecation` and `Sunset`
  headers, and a `Link` header pointing to the successor when one is available.
- At least **six months' notice** will be given between the replacement becoming
  available and the planned retirement. A security, legal, or data-integrity
  issue may require a shorter period; in that case, notice and migration
  guidance will be provided as early as practical.
- **Currently deprecated:** the unversioned `/api/markets*`, `/api/leaderboard`,
  `/api/stats` and `/api/categories` aliases, deprecated on 2026-12-18 and
  retired on **2027-06-30**. Their responses carry
  `Deprecation: @1797552000`, `Sunset: Wed, 30 Jun 2027 00:00:00 GMT` and
  `Link: </api/v1/...>; rel="successor-version"`, and the OpenAPI document
  marks those operations `deprecated: true`. Migrate by prefixing the path with
  `/api/v1` (for example `/api/markets/42` → `/api/v1/markets/42`); request
  parameters and response bodies are unchanged.

### Authentication

There is **no authentication** on the read endpoints documented here. The
OpenAPI document defines an `oracleApiKey` bearer security scheme intended for
the not-yet-registered oracle submission endpoints (`POST /api/oracle/*`), but
no such route is currently registered, so no endpoint requires a token today.

### General conventions

- **Errors** use a single envelope for the framework-handled routes:
  `{ "error": { "code": "...", "message": "..." } }`. (Some routes return a
  flatter shape — noted per endpoint below.)
- **Unknown paths** → `404` `NOT_FOUND`; a known path called with the wrong
  method → `405` `METHOD_NOT_ALLOWED` with an `Allow` header.
- **Rate limiting** is enforced per route (see
  [Rate limiting](#rate-limiting)). When exceeded, a `429` is returned with a
  `Retry-After` header.
- **CORS:** responses carry CORS headers only for origins in the allowlist
  (`CORS_ORIGINS`); requests with no `Origin` header are unaffected.
- **Request ID:** every request is logged with a correlation id, echoed back in
  the `x-request-id` response header (configurable via
  `REQUEST_ID_HEADER`). A valid inbound `x-request-id` is reused.
- **Numeric amounts** (`total_yes`, `total_no`) are returned as **strings**
  because PostgreSQL `NUMERIC` values are serialised as strings.

