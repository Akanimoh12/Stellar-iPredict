# iPredict — Oracle & Backend Architecture

> **Status:** Mixed implementation and design document.
> The optimistic-oracle contract, backend cache utilities, and oracle routes are implemented;
> the decentralized provider network remains Phase 2 design work. Current contract
> resolution remains admin/resolver-controlled where optimistic resolution is not used.

---

## Part 1 — Oracle Architecture

### Why This Matters

The current contract uses a single admin or registered resolver to call `resolve_market(caller, market_id, outcome)`. This is a **trusted-party model** — if the resolver lies, users lose funds. For markets with real stakes, this is acceptable only as a transitional model. The oracle layer replaces or constrains this.

---

### Option A — Decentralized Oracle Network (Recommended for Phase 2)

**Model:** Multiple independent data providers submit outcomes. The contract accepts a resolution only when a threshold of providers agrees.

#### Contract Changes Required

```rust
// New DataKey variants
Submission(u64, Address),    // market_id → submitter → outcome
SubmissionCount(u64),        // how many submissions for market_id
OracleProvider(Address),     // registered oracle providers

// New functions
fn register_oracle(env, admin, oracle: Address)
fn submit_outcome(env, oracle: Address, market_id: u64, outcome: bool)
fn finalize_market(env, market_id: u64)  // callable by anyone once threshold met
```

#### Resolution Flow

```
1. Market expires (end_time passed)
2. N oracle providers independently query their data sources
3. Each provider calls submit_outcome(market_id, outcome)
4. When ≥ THRESHOLD providers agree (e.g. 3-of-5):
   - finalize_market() can be called by anyone
   - market.resolved = true, market.outcome = majority_vote
5. If threshold not met within DISPUTE_WINDOW:
   - Market enters dispute state
   - Admin can force-resolve or cancel
```

#### THRESHOLD and DISPUTE_WINDOW constants

```rust
const ORACLE_THRESHOLD: u32 = 3;     // minimum agreements required
const ORACLE_WINDOW: u64 = 86400;    // 24 hours after expiry to submit
const DISPUTE_WINDOW: u64 = 172800;  // 48 hours to dispute
```

#### Data Sources per Category

| Category | Primary Source | Secondary | Tertiary |
|---|---|---|---|
| Crypto | CoinGecko API | Binance API | CoinMarketCap |
| Sports | SportDataAPI | TheOddsAPI | ESPN Feed |
| Politics | Metaculus API | PolyMarket feed | Reuters |
| Science | Custom committee | Research publication | Admin override |

---

### Option B — Optimistic Oracle (For Binary Markets)

> **Implemented** in `contracts/prediction_market/src/lib.rs`. The contract
> entrypoints are `submit_outcome`, `challenge`, `finalize_outcome` and
> `resolve_challenge`; see "Optimistic Oracle Contract API" below.

**Model:** Anyone can submit an outcome. There is a challenge period. If unchallenged, it finalizes. If challenged, escalates to a dispute council.

#### States

```
OPEN → SUBMITTED (anyone posts outcome + bond)
     → CHALLENGED (disputer posts larger bond within 24h)
       → ESCALATED (council vote within 72h)
         → FINALIZED (council decision, bonds distributed)
     → FINALIZED (unchallenged after 24h)
```

#### Bond Mechanics

```rust
const SUBMITTER_BOND: i128 = 100_0000000;  // 100 XLM
const DISPUTER_BOND:  i128 = 200_0000000;  // 200 XLM (must exceed submitter)

// If submitter is correct: submitter gets bond back + half of disputer bond
// If disputer is correct: disputer gets both bonds
// Council fee: 10% of loser's bond
```

#### Front-running analysis (issue #604): accepted risk, no commit-reveal

**The concern.** `submit_outcome` is permissionless and the contract accepts
one submission per market (`SubmissionExists`). An observer who sees an
honest submission forming, either in the transaction queue or through the
off-chain intake, can send the same outcome first and become the submitter
of record.

**What the front-runner gains**, from the payout paths in
`contracts/prediction_market/src/lib.rs`:

| Path | Front-runner receives | Net gain |
|---|---|---|
| Unchallenged → `finalize_outcome` (the normal case) | own bond back, in full | **0**, minus tx fees and 24h of locked capital |
| Challenged, council upholds the outcome → `resolve_dispute` | own bond + half the challenger's bond | **+½ × DISPUTER_BOND**, i.e. +100 XLM at the 200 XLM floor |
| Challenged, council overturns | nothing | **−SUBMITTER_BOND**, i.e. −100 XLM |
| Council misses its window → `finalize_challenge_timeout` | own bond back | **0** |

The only case that pays requires (a) a third party to challenge a **correct**
outcome and (b) the council to rule against that challenger. A challenger
who knowingly disputes a correct outcome is giving away half their bond, so
this case is rare by design. The front-runner's expected value is roughly
`P(frivolous challenge) × 100 XLM − tx fees − cost of locking ≥100 XLM for 24h`.
For an uncontroversial market that probability is close to zero.

**What the honest submitter loses.** Almost nothing. The bond transfer runs
after the `SubmissionExists` check and a failed Soroban transaction is atomic,
so a front-run submission escrows nothing and costs only the transaction fee
(the aggregator sets a 0.01 XLM max). `OffChainSubmitter` also simulates
`get_oracle_submission` before sending, so in most races it never sends.

**What the protocol loses.** Nothing. A front-runner copying the correct
outcome resolves the market exactly as the honest submitter would have. The
real threat is a **wrong** outcome landing first, and that is not front-running.
It is a false submission, already handled by the 24h challenge window and the
challenge bot (`oracle/src/aggregator/challenge-bot.ts`).

**Why not commit-reveal.** Commit-reveal needs two transactions (commit a
hash of `outcome‖salt‖submitter`, then reveal) and a reveal window long enough
for honest submitters to land the reveal under congestion:

- Minimum added latency: one ledger close (~5–6 s) between commit and reveal.
  A safe reveal window of about 10 ledgers (~1 min) is still under 0.1% of the
  24h challenge window that dominates time to finalization. So latency is
  **not** the cost that matters.
- The real costs are a second transaction fee per submission, new contract
  state (pending commits plus a reveal deadline), and a new liveness failure:
  a committer who never reveals blocks the market until a timeout clears the
  commit. That needs new finalizer logic and more bond-stranding cases, which
  is the class of bug the finalizers exist to prevent.

Adding that complexity to protect a prize that is zero in the normal case is
a poor trade.

**Decision.** Accepted risk. No commit-reveal.

**Residual risk.**

- A front-runner can capture the bond-plus-half payout in the rare
  frivolous-challenge case. That value comes out of the frivolous challenger's
  bond, not out of user funds or the honest submitter.
- The honest submitter's bond return is not "stolen", since it was never
  escrowed. The protocol does not pay submitters for work, so there is no
  work reward to steal.
- **Revisit this decision** if any of these change: a submitter reward or
  fee share is added to the unchallenged path; `DISPUTER_BOND` grows enough
  that ½ of it is a meaningful prize; or the off-chain intake starts
  publishing pending outcomes before they are on-chain.

#### Why Optimistic Works for iPredict

- Most markets are uncontroversial (BTC price, sports scores)
- Fast resolution for obvious outcomes (bond posted, no challenge → auto-finalize in 24h)
- Challenge mechanism adds security for disputed outcomes
- No oracle providers need to be registered in advance

---

### Optimistic Oracle Contract API

Constants as deployed (`contracts/prediction_market/src/lib.rs`):

```rust
const SUBMITTER_BOND:  i128 = 100_0000000; // 100 XLM — minimum submitter bond
const DISPUTER_BOND:   i128 = 200_0000000; // 200 XLM — minimum disputer bond
const CHALLENGE_WINDOW: u64 = 86_400;      // 24h to challenge a submission
const COUNCIL_WINDOW:   u64 = 259_200;     // 72h for the council to rule
const COUNCIL_FEE_BPS: i128 = 1_000;       // 10% of the loser's bond
```

| Function | Caller | Effect |
|---|---|---|
| `submit_outcome(submitter, market_id, outcome, bond)` | anyone | Escrows `bond` (≥ `SUBMITTER_BOND`), records the submission in state `Submitted`, starts the challenge window. Market must be expired, unresolved and not cancelled; one submission per market. |
| `challenge(challenger, market_id, bond)` | anyone | Escrows `bond` (≥ `DISPUTER_BOND` **and** strictly greater than the submitter's bond) inside the window, asserts the opposite outcome, moves the submission to `Escalated`. |
| `finalize_outcome(market_id)` | anyone | After the challenge window with no challenge: returns the bond in full and resolves the market with the submitted outcome. |
| `resolve_challenge(caller, market_id, outcome)` | admin or registered resolver (the council) | Rules on an escalated market, distributes the bonds and resolves the market. |
| `get_oracle_submission(market_id)` | view | Returns the full `OracleSubmission` record. |

Bond settlement on a council ruling (escrow always nets to zero):

| Ruling | Winner receives | Credited to `AccumulatedFees` |
|---|---|---|
| Submitter correct | own bond + ½ of the disputer bond | remainder of the disputer bond (includes the 10% council fee) |
| Disputer correct | both bonds, less the 10% council fee | 10% council fee on the submitter bond |

An unchallenged finalization takes no fee — the bond is returned whole.

If a market is cancelled or force-resolved (via `resolve_market`) while an
oracle submission is open, the finalizers still run so bonds are never stranded
in escrow — they simply skip the resolution step and leave the market as it is.

Oracle-specific contract errors: `21` submission exists, `22` submission not
found, `23` already challenged, `24` challenge window not elapsed, `25` challenge
window closed, `26` invalid state transition, `27` bond too small. These errors
are reachable and documented at their definition site in the contract source.

---

### Oracle Event Topics

Every state transition publishes one typed event. Topics are
`(Symbol "oracle", Symbol <action>)` — the same domain/action shape the indexer
already routes on for `mkt` and `referral`. Event data is a map keyed by the
field names below, so handlers read `payload.market_id`, `payload.outcome`, …
exactly as `market_resolved` does.

| Topics | Emitted by | Data fields |
|---|---|---|
| `["oracle", "submitted"]` | `submit_outcome` | `market_id: u64`, `submitter: Address`, `outcome: bool`, `bond: i128`, `submitted_at: u64`, `challenge_deadline: u64` |
| `["oracle", "challenged"]` | `challenge` | `market_id: u64`, `challenger: Address`, `outcome: bool` (challenger's side), `bond: i128`, `submitter: Address`, `submitter_bond: i128`, `challenged_at: u64` |
| `["oracle", "escalated"]` | `challenge` | `market_id: u64`, `submitter: Address`, `challenger: Address`, `outcome: bool` (disputed submission), `total_bond: i128`, `escalated_at: u64`, `council_deadline: u64` |
| `["oracle", "finalized"]` | `finalize_outcome`, `resolve_challenge` | `market_id: u64`, `outcome: bool`, `challenged: bool`, `submitter: Address`, `challenger: Option<Address>`, `submitter_payout: i128`, `challenger_payout: i128`, `council_fee: i128`, `protocol_credit: i128`, `finalized_at: u64` |

Notes for indexer handlers:

- `challenge` emits `challenged` **and** `escalated` in that order, in one
  transaction — the `Challenged` state is never observable on-chain.
- `finalized.challenged` distinguishes the two paths: `false` for an
  unchallenged auto-finalization (all payout/fee fields are the returned bond
  and zeros), `true` for a council ruling.
- `protocol_credit` is the total added to `AccumulatedFees`; `council_fee` is
  the 10% share of the loser's bond within it.
- A `finalized` event normally means the market is now resolved, so it should
  invalidate the same caches as `market_resolved`. The exception is a market
  cancelled or force-resolved out of band — there the event only settles bonds,
  so handlers should read market state rather than assume the outcome.

---

### Option C — Resolution Council (Multisig Governance)

**Model:** A council of N addresses votes on market outcomes. Requires M-of-N approval. Has timelocks.

```rust
const COUNCIL_SIZE: u32 = 7;
const COUNCIL_THRESHOLD: u32 = 4;   // 4-of-7
const TIMELOCK: u64 = 43200;        // 12 hours after threshold before finalization
```

This is the **simplest to implement** and the right choice for Phase 1.5 (before full oracle). The current single-admin resolver can be upgraded to a 4-of-7 council by:

1. Deploying a governance contract
2. Adding 7 trusted addresses as council members via `add_resolver()`
3. Requiring all 7 to submit their `resolve_market()` calls
4. Using an off-chain aggregator to detect when 4 agree and submit the final resolution

This requires **zero contract changes** to the current implementation.

---

### Hybrid Architecture (Final Recommendation)

```
Phase 1 (Now):        Admin + Trusted Resolvers (current)
Phase 1.5 (3 months): 4-of-7 Council Multisig (zero contract changes needed)
Phase 2 (6 months):   Optimistic Oracle with dispute window
Phase 3 (12 months):  Full DNN with on-chain consensus
```

---

### Oracle Monitoring Requirements

When the oracle layer is implemented, every submission must be monitored:

```typescript
// Events to watch for
interface OracleEvent {
  type: "submission" | "challenge" | "finalization" | "dispute"
  marketId: number
  submitter: string
  outcome: boolean
  timestamp: number
  bond?: number
}

// Alerting thresholds
const ALERTS = {
  marketUnresolvedHoursAfterExpiry: 6,
  conflictingSubmissions: true,
  bondBelowMinimum: true,
  councilInactivity: 48, // hours
}
```

---

## Part 2 — Backend Architecture

### Caching Strategy

**Status: Implemented.** The backend uses cache-aside reads through
[`getOrSet`](../backend/src/cache/cacheAside.ts), with versioned keys from
[`cacheKeys.ts`](../backend/src/cache/cacheKeys.ts). Cache misses fall back to
the database; Redis failures degrade to the loader instead of failing requests.

| Resource | TTL | Client staleness bound |
| --- | ---: | ---: |
| Active markets and status feed | 15 seconds | 15 seconds plus request time |
| Market detail, market lists, bets, and odds | 30 seconds | 30 seconds plus request time |
| Leaderboard and global stats | 60 seconds | 60 seconds plus request time |

Market mutations clear the affected market, list, bet, and odds keys via
[`invalidate.ts`](../backend/src/cache/invalidate.ts). Not-found results are
negative-cached for 30 seconds to protect the database from repeated misses.
During a Redis outage, an entry can remain stale only until its existing TTL
expires; subsequent reads use the database directly.

> **Not implemented.** The current frontend reads directly from Soroban RPC.
> This is fine for <100 markets but will not scale beyond ~500 markets.

---

### Why a Backend Is Needed

The current `getMarkets()` function calls `get_market_count`, then fires N parallel RPC calls (batch of 5). At:

- 50 markets: ~2 seconds load time ✓
- 500 markets: ~20 seconds ✗
- 5,000 markets: ~200 seconds ✗✗✗
- 10,000 markets: unusable

The Soroban RPC endpoint also has rate limits (~50 req/s per IP on public nodes). At launch with 10,000 users all loading the markets page simultaneously, **the public RPC will throttle you.**

---

### Backend Stack

```
┌──────────────────────────────────────────────────┐
│                   Next.js Frontend               │
│  (reads from Backend API, not directly from RPC) │
└────────────────────┬─────────────────────────────┘
                     │  REST / GraphQL
┌────────────────────▼─────────────────────────────┐
│               Backend API (Node.js)              │
│  - GET /markets?filter=active&page=1&limit=20    │
│  - GET /markets/:id                              │
│  - GET /markets/:id/bets                         │
│  - GET /leaderboard?offset=0&limit=20            │
│  - POST /markets/:id/resolve  (oracle trigger)   │
└────────────────────┬─────────────────────────────┘
                     │
        ┌────────────┴────────────┐
        │                         │
┌───────▼────────┐    ┌───────────▼──────────┐
│  PostgreSQL DB │    │  Redis Cache         │
│  (indexed      │    │  (30s TTL for        │
│   market data) │    │   market data)       │
└───────┬────────┘    └───────────┬──────────┘
        │                         │
        └────────────┬────────────┘
                     │
┌────────────────────▼─────────────────────────────┐
│          Soroban Event Indexer                   │
│  - Polls getEvents() every 5 seconds             │
│  - Writes new markets/bets/claims to PostgreSQL  │
│  - Invalidates Redis cache on updates            │
└──────────────────────────────────────────────────┘
```

---

### Database Schema

```sql
-- Markets table (indexed copy of on-chain data)
CREATE TABLE markets (
  id            BIGINT PRIMARY KEY,
  question      TEXT NOT NULL,
  image_url     TEXT,
  category      VARCHAR(20) NOT NULL,
  end_time      BIGINT NOT NULL,
  total_yes     NUMERIC(30,7) NOT NULL DEFAULT 0,
  total_no      NUMERIC(30,7) NOT NULL DEFAULT 0,
  resolved      BOOLEAN NOT NULL DEFAULT FALSE,
  outcome       BOOLEAN,
  cancelled     BOOLEAN NOT NULL DEFAULT FALSE,
  creator       CHAR(56) NOT NULL,
  bet_count     INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMP DEFAULT NOW(),
  updated_at    TIMESTAMP DEFAULT NOW()
);

CREATE INDEX idx_markets_category ON markets(category);
CREATE INDEX idx_markets_resolved  ON markets(resolved, end_time);
CREATE INDEX idx_markets_active    ON markets(resolved, cancelled, end_time);

-- Bets table
CREATE TABLE bets (
  market_id   BIGINT REFERENCES markets(id),
  bettor      CHAR(56) NOT NULL,
  net_amount  NUMERIC(30,7) NOT NULL,
  gross_amount NUMERIC(30,7) NOT NULL,
  is_yes      BOOLEAN NOT NULL,
  claimed     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMP DEFAULT NOW(),
  PRIMARY KEY (market_id, bettor)
);

CREATE INDEX idx_bets_bettor ON bets(bettor);

-- Leaderboard (snapshot cache, rebuilt from events)
CREATE TABLE leaderboard (
  address     CHAR(56) PRIMARY KEY,
  display_name VARCHAR(50),
  points      BIGINT NOT NULL DEFAULT 0,
  won_bets    INTEGER NOT NULL DEFAULT 0,
  lost_bets   INTEGER NOT NULL DEFAULT 0,
  updated_at  TIMESTAMP DEFAULT NOW()
);

CREATE INDEX idx_lb_points ON leaderboard(points DESC);

-- Events log (raw on-chain events for audit trail)
CREATE TABLE events (
  id          BIGSERIAL PRIMARY KEY,
  ledger_seq  BIGINT NOT NULL,
  tx_hash     CHAR(64) NOT NULL,
  event_type  VARCHAR(50) NOT NULL,
  market_id   BIGINT,
  actor       CHAR(56),
  payload     JSONB,
  created_at  TIMESTAMP DEFAULT NOW()
);

CREATE INDEX idx_events_market   ON events(market_id);
CREATE INDEX idx_events_type     ON events(event_type);
CREATE INDEX idx_events_ledger   ON events(ledger_seq DESC);
```

---

### Soroban Event Indexer

```typescript
// indexer/src/index.ts
import { rpc, xdr, scValToNative } from "@stellar/stellar-sdk";

const POLL_INTERVAL_MS = 5_000;
// Capped at 1000 (MAX_EVENTS_PER_PAGE) to bound backfill memory usage.
const EVENTS_PER_PAGE = 200;

async function indexEvents(fromLedger: number): Promise<number> {
  const server = new rpc.Server(process.env.SOROBAN_RPC_URL!);

  const response = await server.getEvents({
    startLedger: fromLedger,
    filters: [
      { type: "contract", contractIds: [process.env.MARKET_CONTRACT_ID!] }
    ],
    limit: EVENTS_PER_PAGE
  });

  // Process in chunks to bound memory and yield to the event loop.
  const CHUNK_SIZE = 50;
  for (let i = 0; i < response.events.length; i += CHUNK_SIZE) {
    const chunk = response.events.slice(i, i + CHUNK_SIZE);
    for (const event of chunk) {
      const topics = event.topic.map(t => scValToNative(t));
      const data = scValToNative(event.value);
      await writeEventToDb(event.ledger, event.txHash, topics, data);
    }
    await new Promise(resolve => setImmediate(resolve));
  }

  return response.latestLedger;
}

async function writeEventToDb(ledger, txHash, topics, data) {
  const type = topics[0] as string;

  switch (type) {
    case "mkt": {
      if (topics[1] === "created") {
        await db.query(
          `INSERT INTO markets (id, question, category, end_time, creator)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (id) DO NOTHING`,
          [data[0], data[1], data[2], data[3], data[4]]
        );
      }
      if (topics[1] === "resolved") {
        await db.query(
          `UPDATE markets SET resolved=true, outcome=$2, updated_at=NOW()
           WHERE id=$1`,
          [data.market_id, data.outcome]
        );
        await redis.del(`market:${data.market_id}`);
        await redis.del("markets:active");
      }
      break;
    }
    case "bet": {
      await db.query(
        `INSERT INTO bets (market_id, bettor, net_amount, is_yes)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (market_id, bettor) DO UPDATE
         SET net_amount = bets.net_amount + EXCLUDED.net_amount`,
        [data.market_id, data.user, data.net, data.is_yes]
      );
      break;
    }
  }
}

// Main polling loop
let lastLedger = await getCheckpoint();
while (true) {
  lastLedger = await indexEvents(lastLedger);
  await saveCheckpoint(lastLedger);
  await sleep(POLL_INTERVAL_MS);
}
```

### Leaderboard Rebuild Job

When the `events` table needs a clean backfill, rebuild the leaderboard snapshot
from the raw event log with the standalone job in `indexer/src/`.

Runbook:

1. Export `DATABASE_URL` for the Postgres database that stores `events` and `leaderboard`.
2. From `indexer/`, run `npm run rebuild:leaderboard`.
3. Use `npm run rebuild:leaderboard -- --dry-run` first if you want to validate the replay without mutating the table.
4. If you only want to replay from a specific ledger onward, pass `--since-ledger <number>`.

The job replays claim and referral-style events, clears `leaderboard`, and
re-inserts the derived rows in score order.

Set `LOG_LEVEL=debug|info|warn|error` to control how much JSON output the job
emits while it runs. Each pass logs a structured summary with the number of
events processed and the current ledger lag.

### bet_count Backfill Job

`markets.bet_count` is maintained incrementally as bet events are indexed, so it
can drift if events are reprocessed, dropped to the dead-letter queue, or the
`bets` table is repaired out of band. This job recomputes `bet_count` for every
market directly from the authoritative `bets` table (which is keyed on
`(market_id, bettor)`, so the count is the number of bettors per market).

Runbook:

1. Export `DATABASE_URL` for the Postgres database that stores `markets` and `bets`.
2. From `indexer/`, run `npm run backfill:bet-count`.
3. Use `npm run backfill:bet-count -- --dry-run` first to report drift without writing (the recompute runs inside a transaction that is rolled back).

The job recomputes counts for all markets — including resetting markets with no
bets back to `0` — and only writes rows whose stored value actually differs. It
logs a structured summary with the number of markets checked and corrected.

The same recompute also runs automatically after each poll iteration when the
indexer runtime is started with `recomputeBetCounts` enabled (mirroring
`recomputeTotals`).

Set `LOG_LEVEL=debug|info|warn|error` to control the JSON output volume.

---

### API Endpoints

```
GET  /api/v1/markets
     ?filter=active|resolved|ended|cancelled
     &category=Crypto|Sports|Politics|Entertainment|Science
     &sort=newest|volume|ending_soon|bettors
     &page=1&limit=20
     Response: { markets: Market[], total: number, page: number }

GET  /api/v1/markets/:id
     Response: Market (with real-time data from DB, refreshed every 30s)

GET  /api/v1/markets/:id/bets
     ?page=1&limit=50
     Response: { bets: Bet[], total: number }

GET  /api/v1/leaderboard
     ?offset=0&limit=20&sort=points|bets
     Response: { players: PlayerStats[], total: number }

GET  /api/v1/stats
     Response: { totalMarkets, totalVolume, totalUsers, totalBets }

GET  /api/v1/categories
     Response: { categories: { name, openMarkets, totalMarkets }[] }   (#1174)

GET  /api/v1/profile/:address/claimable
     Response: { claimable: { market_id, question, kind, amount, resolved_at }[], total }   (#1172)

GET  /api/v1/profile/:address/referrals
     ?page=1&limit=20
     Response: { referralCount, totalEarnings, totalEarningsStroops, referrals: { address, joined_at }[], page, limit, totalPages }   (#1173)

# The unversioned /api/markets*, /api/leaderboard, /api/stats and /api/categories
# paths are deprecated aliases until 2027-06-30 (#1175); see docs/API.md.

POST /api/oracle/submit
     Body: { marketId, outcome, signature, provider }
     Auth: Bearer token (oracle provider API key)
     Response: { accepted: boolean, submissionsNeeded: number }
```

### Oracle submission signature (canonical message)

`/api/oracle/submit` (and its versioned `POST /api/v1/oracle/submit`) rejects
submissions whose `signature` does not verify against the claimed `provider`
keypair. The endpoint returns `401` and records nothing on failure, so the
shared API key alone cannot forge an outcome attributed to a provider.

The `signature` is the Stellar SDK ed25519 signature over the **exact** UTF-8
bytes of this canonical message (LF-separated, no trailing newline, fields in
this order):

```
ipredict-oracle-submit
market_id:<marketId>
outcome:<outcome>
provider:<provider>
timestamp:<timestamp>
nonce:<nonce>
```

Rules:
- `<marketId>` is the integer market id; `<outcome>` is the string form of the
  outcome (`"YES"` / `"NO"` or any other string value).
- `<provider>` is the uppercase Stellar public key (G…) claimed in the body.
- `<timestamp>` is the Unix timestamp in **seconds** from the body — `0` when
  the body omits it.
- `<nonce>` is the nonce string from the body — the empty string when omitted.
  Both timestamp and nonce make the signature non-replayable; providers should
  send at least one.
- No other field, whitespace or trailing newline is part of the message.

The endpoint reconstructs this exact message from the request and calls
`Keypair.fromPublicKey(provider).verify(message, signature)`. The signature is
the base64 output of `Keypair.sign(message)`.

Minimal signing implementation:

```typescript
import { Keypair } from "@stellar/stellar-sdk";

const message = [
  "ipredict-oracle-submit",
  `market_id:${marketId}`,
  `outcome:${outcome}`,
  `provider:${provider}`,
  `timestamp:${timestamp}`,
  `nonce:${nonce}`,
].join("\n");

const signature = kp.sign(Buffer.from(message, "utf8")).toString("base64");
```

Any change to field order or stringification invalidates existing signatures, so
keep this exact serialisation when implementing a signer.

---

### Caching Strategy

```typescript
// Redis cache keys and TTLs
const CACHE = {
  "markets:all":           30_000,   // 30s — full market list
  "markets:active":        15_000,   // 15s — active markets (changes more)
  "market:{id}":           30_000,   // 30s per market
  "leaderboard:top20":     60_000,   // 1 minute
  "stats:global":          60_000,   // 1 minute
  "bets:{market_id}":      30_000,   // 30s per market's bet list
};

// Cache invalidation on events
// - market created → invalidate markets:all, markets:active
// - bet placed     → invalidate market:{id}, markets:active
// - market resolved → invalidate all market caches, leaderboard
```

---

### Rate Limiting

```typescript
// Per-IP limits (using Redis sliding window)
const RATE_LIMITS = {
  "GET /api/markets":     { requests: 60,  window: 60 },   // 60 req/min
  "GET /api/markets/:id": { requests: 120, window: 60 },   // 120 req/min
  "POST /api/oracle/*":   { requests: 10,  window: 60 },   // 10 req/min
  "default":              { requests: 30,  window: 60 },   // 30 req/min
};
```

---

### Infrastructure

```yaml
# docker-compose.production.yml
services:
  api:
    image: ipredict-api:latest
    replicas: 3
    env:
      - SOROBAN_RPC_URL=https://mainnet.sorobanrpc.com
      - MARKET_CONTRACT_ID=${MARKET_CONTRACT_ID}
      - DATABASE_URL=${DATABASE_URL}
      - REDIS_URL=${REDIS_URL}

  indexer:
    image: ipredict-indexer:latest
    replicas: 1  # single indexer, writes to shared DB
    env:
      - SOROBAN_RPC_URL=https://mainnet.sorobanrpc.com

  postgres:
    image: postgres:16
    volumes:
      - pgdata:/var/lib/postgresql/data

  redis:
    image: redis:7-alpine
    volumes:
      - redisdata:/data
```

#### Indexer Image Runbook

Build the production indexer image from the `indexer/` directory. The Dockerfile
lives under `indexer/` so the build context can still include
`package-lock.json`, `tsconfig.json`, and the full source tree.

```bash
cd indexer
docker build -t ipredict-indexer:local .
```

Run the image with the same environment variables documented in
`indexer/.env.example`.

```bash
docker run --rm --env-file .env ipredict-indexer:local
```

---

### Monitoring

```typescript
// Key metrics to track (Prometheus + Grafana)
const METRICS = {
  // Blockchain health
  "indexer_lag_ledgers":      "gauge",   // how far behind the indexer is
  "rpc_errors_total":         "counter", // RPC call failures
  "events_processed_total":   "counter", // events indexed

  // Application health
  "api_request_duration_ms":  "histogram",
  "cache_hit_rate":           "gauge",    // whole cache, windowed in PromQL
  "cache_namespace_hit_rate": "gauge",    // per key namespace: market, bets, …
  "negative_cache_hit_rate":  "gauge",    // not-found lookups, counted apart
  "db_query_duration_ms":     "histogram", // the load cache misses create

  // Business metrics
  "markets_created_total":    "counter",
  "bets_placed_total":        "counter",
  "volume_xlm_total":         "counter",
  "markets_resolved_total":   "counter",

  // Oracle health (Phase 2)
  "oracle_submissions_total": "counter",
  "oracle_disputes_total":    "counter",
  "oracle_resolution_lag_h":  "gauge",
};

// Alerts
const ALERTS = [
  { name: "IndexerLagWarning",   condition: "indexer_lag_ledgers > 100 for 5m" },
  { name: "IndexerLagCritical",  condition: "indexer_lag_ledgers > 500 for 10m" },
  { name: "IndexerCursorStalled", condition: "time() - indexer_cursor_last_advanced_timestamp_seconds > 60 for 5m" },
  { name: "HighRPCErrorRate",   condition: "rpc_errors_total rate > 5/min" },
  { name: "MarketStuck",        condition: "market unresolved > 48h past expiry" },
  { name: "HighAPILatency",     condition: "api_p99 > 2000ms" },
  { name: "DatabaseSlow",       condition: "db_query_p99 > 500ms" },
  { name: "LowCacheHitRate",    condition: "cache hit rate < 50% over 10m" },
  { name: "CacheHitRateBelowBaseline",
    condition: "one namespace < 80% of its own 6h baseline, ≥100 lookups" },
];
```

Per-namespace hit rate is what makes a hit-rate alert actionable: the
aggregate tells you *something* changed, while `market` vs `bets` vs
`leaderboard` tells you which key structure broke. `CacheHitRateBelowBaseline`
compares each namespace against its own recent history rather than a fixed
number, so a namespace that normally runs cold does not page and one that
normally runs hot does not hide a regression behind an absolute floor.
Negative-cache lookups (answers of "this does not exist") are a separate
metric family: folding them into `cache_hit_rate` would let a 404 storm prop
the hit rate up while Postgres ran the same zero-row query over and over.

The **Cache & Database Load** Grafana dashboard (`infra/grafana/cache.json`)
plots hit rate by namespace, misses falling through to the database, the
negative-cache hit rate, `db_query_duration_ms` rate and latency, pool
occupancy and API latency on one time axis with a shared crosshair, so a
hit-rate dip and the query spike it causes are read as one event.


---

### CI/CD Pipeline

```yaml
# .github/workflows/deploy.yml
name: Deploy to Production

on:
  push:
    branches: [main]

jobs:
  test:
    steps:
      - run: cd contracts && cargo test
      - run: cd frontend && npx tsc --noEmit
      - run: cd frontend && npx vitest run
      - run: cd frontend && npm run build

  security:
    steps:
      - run: cd contracts && cargo audit
      - run: npm audit --audit-level=high
      - name: Check for hardcoded secrets
        run: grep -rn "SBNZ\|seed_phrase" frontend/src/ contracts/ && exit 1 || exit 0

  deploy:
    needs: [test, security]
    steps:
      - name: Deploy contracts (manual gate)
        if: github.event.inputs.deploy_contracts == 'true'
        run: bash scripts/deploy-mainnet.sh

      - name: Deploy frontend
        run: vercel deploy --prod

      - name: Deploy backend
        run: docker-compose -f docker-compose.production.yml up -d
```

---

## Summary: Implementation Priority

| Component | Priority | Effort | Needed Before |
|---|---|---|---|
| 4-of-7 council resolvers | **P0** | 1 day | Any real-money launch |
| Backend API + DB indexer | **P0** | 2 weeks | >100 markets |
| Redis caching layer | P1 | 3 days | >1000 users |
| Optimistic oracle | P1 | 3 weeks | High-stakes markets |
| Prometheus + Grafana | P1 | 1 week | Production monitoring |
| Full DNN integration | P2 | 3 months | Phase 3 |
| Dispute mechanism | P2 | 6 weeks | Phase 2 |

---

## Part 5 — Oracle Provider Integration Contract

This contract specifies how an external oracle provider integrates with the iPredict backend submission API (`POST /api/v1/oracle/submit`).

### 1. Authentication & Credential Lifecycle

All requests to `/api/v1/oracle/submit` must be authenticated with a configured provider API key.

#### Header Formats
The API key may be passed via any of the following headers:
- `Authorization: Bearer <API_KEY>`
- `Authorization: API-Key <API_KEY>`
- `x-api-key: <API_KEY>`

#### Provider Identity Binding
Each API key is bound to a specific Stellar provider public key (`G...` address). When a submission is processed:
1. The server authenticates the key (401 if missing or invalid).
2. The server verifies that the key is authorized to submit for the `provider` address declared in the payload (403 `FORBIDDEN` if attempting to submit on behalf of an address the key does not own).

#### Credential Rotation
Multiple API keys can be bound to the same provider in backend configuration (`ORACLE_API_KEYS` in JSON array or comma-separated format, with optional ISO-8601 UTC expiry timestamps). To rotate credentials without downtime:
1. Operator adds the new key alongside the existing key and attaches an expiry timestamp (`@<ISO-8601-expiry>` or `"expiresAt"`) to the outgoing key, e.g.:
   `ORACLE_API_KEYS=<provider>:sha256$<old>@2026-06-01T00:00:00Z,<provider>:sha256$<new>`
2. Provider switches client requests to the new key while both keys remain valid during the overlap window.
3. Once the expiry timestamp passes, the old key is automatically rejected (401) and the operator removes the expired entry during routine cleanup.

---

### 2. Canonical Signing Payload Specification

Providers sign a canonical UTF-8 formatted string with their Ed25519 Stellar keypair. The signature is transmitted base64-encoded in the `signature` field.

#### Format Specification
The canonical message consists of 6 lines separated strictly by LF (`\n`, 0x0A) with no trailing newline:

```text
ipredict-oracle-submit
market_id:<marketId>
outcome:<outcome>
provider:<provider>
timestamp:<timestamp>
nonce:<nonce>
```

#### Field Rules
- Line 1: Constant literal `ipredict-oracle-submit`
- Line 2: `market_id:<marketId>` (integer ID, e.g. `42`)
- Line 3: `outcome:<outcome>` (canonical outcome: `YES` or `NO`)
- Line 4: `provider:<provider>` (56-character Stellar public key string `G...`)
- Line 5: `timestamp:<timestamp>` (Unix timestamp in seconds as integer, or `0` if omitted)
- Line 6: `nonce:<nonce>` (opaque string nonce, or empty string if omitted)

#### Worked Example (Reproducible)
Given:
- `marketId`: `42`
- `outcome`: `"YES"`
- `provider`: `"GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI"`
- `timestamp`: `1700000000`
- `nonce`: `"nonce-test-123"`

Canonical string:
```text
ipredict-oracle-submit
market_id:42
outcome:YES
provider:GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI
timestamp:1700000000
nonce:nonce-test-123
```

Hex representation of canonical UTF-8 bytes:
```text
69707265646963742d6f7261636c652d7375626d69740a6d61726b65745f69643a34320a6f7574636f6d653a5945530a70726f76696465723a47425a584e375049525a474e4d484741374d5555554634475750593541595056364c5934555632474c36564a474951525846444e4d4144490a74696d657374616d703a313730303030303030300a6e6f6e63653a6e6f6e63652d746573742d313233
```

Using Stellar Secret Key `SDN6XAY2H7G4QO3U7I5QW6T4D5J7E3W2Q1Z9X8C7V6B5N4M3L2K1J0I`:
- Sign the canonical string bytes via `Keypair.sign(Buffer.from(canonical, "utf8"))`.
- Base64-encode the resulting 64-byte signature and pass it in the `signature` field.

---

### 3. Outcome & Bond Specifications

#### Binary Outcome Encoding
- **Canonical values:** `"YES"` or `"NO"`.
- **Accepted aliases:** `"yes"`, `"true"`, `true`, `"1"`, `1` are normalized to `"YES"`. `"no"`, `"false"`, `false`, `"0"`, `0` are normalized to `"NO"`.
- Signature verification is always performed against the **canonical** outcome (`YES` or `NO`).

#### Submitter Bond
- Submissions require posting a bond specified in **stroops** (`1 XLM = 10,000,000 stroops`).
- `bondAmount` may be passed as a number or string (e.g. `1000000000` for 100 XLM).
- Must meet or exceed the backend's configured minimum `SUBMITTER_BOND_XLM * 10,000,000`.

---

### 4. API Endpoints and Schema

#### Request: `POST /api/v1/oracle/submit`
Headers:
```http
Content-Type: application/json
Authorization: Bearer <API_KEY>
Idempotency-Key: <UUID> (optional)
```

Body:
```json
{
  "marketId": 42,
  "outcome": "YES",
  "provider": "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
  "bondAmount": 1000000000,
  "signature": "<base64-signature>",
  "nonce": "unique-random-nonce-123",
  "timestamp": 1700000000
}
```

#### Successful Response: `200 OK`
```json
{
  "accepted": true,
  "count": 1,
  "threshold": 3,
  "submissionsNeeded": 2
}
```
- `accepted` (boolean): `true` if persisted.
- `count` (number): Current total of valid submissions recorded for this market (including this one).
- `threshold` (number): Configured threshold needed for aggregator consensus.
- `submissionsNeeded` (number): Remaining submissions needed (`max(0, threshold - count)`).

---

### 5. Error Code Enumeration & Remediation

| Status | Error Code | Cause | Remediation |
|---|---|---|---|
| `400` | `BAD_REQUEST` | Missing or invalid field in request body schema | Verify required fields: `marketId`, `outcome`, `provider`, `bondAmount`, `signature`. |
| `400` | `BAD_REQUEST` | Bond amount below minimum (`bondNumeric < minBondStroops`) | Increase `bondAmount` to match minimum (e.g. 100 XLM = `1000000000` stroops). |
| `400` | `BAD_REQUEST` | Timestamp outside acceptance window | Sync system clock using NTP; ensure `timestamp` is within `ORACLE_TIMESTAMP_WINDOW_SEC` (default 300s). |
| `400` | `BAD_REQUEST` | Nonce has already been used | Generate a unique cryptographic nonce or UUIDv4 for each request. |
| `401` | `UNAUTHORIZED` | Missing `Authorization` or `x-api-key` header | Provide the API key via `Authorization: Bearer <API_KEY>` or `x-api-key`. |
| `401` | `UNAUTHORIZED` | Invalid API key presented | Verify API key matches credentials provided by the platform operator. |
| `401` | `UNAUTHORIZED` | Invalid signature for provider | Rebuild canonical string byte-for-byte; ensure provider private key corresponds to `provider` public key. |
| `403` | `FORBIDDEN` | API key bound to another provider address | Use the API key assigned to the `provider` address declared in payload. |
| `409` | `CONFLICT` | Market already has an oracle submission | Market already recorded an outcome submission; duplicate submissions for the same market are rejected. |
| `409` | `CONFLICT` | Idempotency key reused with different payload | If retrying with the same idempotency key, the body must match identically. Otherwise, use a new key. |
| `500` | `INTERNAL_SERVER_ERROR` | Database or unhandled server exception | Retry with exponential backoff and provide `Idempotency-Key` to avoid double-processing. |

---

### 6. Minimal Working Client Example (TypeScript)

```typescript
import { Keypair } from "@stellar/stellar-sdk";

export interface SubmitOutcomeParams {
  apiUrl: string;
  apiKey: string;
  marketId: number;
  outcome: "YES" | "NO";
  keypair: Keypair;
  bondAmountStroops?: number;
}

export async function submitOracleOutcome(params: SubmitOutcomeParams) {
  const { apiUrl, apiKey, marketId, outcome, keypair, bondAmountStroops = 1_000_000_000 } = params;
  const provider = keypair.publicKey();
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomUUID();

  // 1. Build canonical signing message (LF-separated, no trailing newline)
  const canonicalMessage = [
    "ipredict-oracle-submit",
    `market_id:${marketId}`,
    `outcome:${outcome}`,
    `provider:${provider}`,
    `timestamp:${timestamp}`,
    `nonce:${nonce}`,
  ].join("\n");

  // 2. Sign canonical message with Ed25519 keypair
  const signature = keypair.sign(Buffer.from(canonicalMessage, "utf8")).toString("base64");

  // 3. Post to the API
  const response = await fetch(`${apiUrl}/api/v1/oracle/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`,
      "Idempotency-Key": nonce,
    },
    body: JSON.stringify({
      marketId,
      outcome,
      provider,
      bondAmount: bondAmountStroops,
      signature,
      timestamp,
      nonce,
    }),
  });

  const body = await response.json();
  if (!response.ok) {
    throw new Error(`Oracle submission failed (${response.status}): ${body.error?.message || JSON.stringify(body)}`);
  }

  return body; // { accepted: true, count: 1, threshold: 3, submissionsNeeded: 2 }
}
```

