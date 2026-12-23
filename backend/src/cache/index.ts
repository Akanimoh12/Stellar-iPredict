/**
 * Cache module barrel export.
 *
 * Re-exports every public API from the cache sub-modules so consumers can
 * import from `../cache/index.js` (or just `../cache/`) without knowing the
 * internal file layout.
 */

export {
  CACHE_NAMESPACE,
  getVersion,
  bumpVersion,
  resetVersion,
  cacheKey,
  cacheKeyPattern,
  marketKey,
  marketsAllKey,
  marketsActiveKey,
  marketsListKey,
  leaderboardKey,
  statsKey,
  betsKey,
  oddsKey,
  CACHE_TTLS,
  CACHE_TTL_MS,
  CACHE_KEYS,
  CACHE_REGISTRY,
  CACHE_ENTITIES,
  cacheNamespaceOf,
  type CacheEntity,
  type CacheNamespace,
} from "./cacheKeys.js";

export {
  cacheControlPublic,
  cacheControlPrivate,
  cacheControlNoStore,
  ROUTE_CACHE_POLICIES,
  getRouteCacheControl,
  registerCacheControlHook,
  type RouteCachePolicy,
} from "./cacheControl.js";

export {
  RedisCircuitBreaker,
  DEFAULT_CIRCUIT_OPTIONS,
  getCircuitBreaker,
  resetCircuitBreaker,
  serializeCircuitMetrics,
  type CircuitBreakerOptions,
  type CircuitMetrics,
  type CircuitState,
} from "./circuitBreaker.js";

export {
    SlidingWindowStore,
  resolveRateLimit,
  registerRateLimiter,
    RATE_LIMITS,
  RATE_LIMITS_AUTHENTICATED,
  RATE_LIMITS_ANONYMOUS,
    RATE_LIMITS_PUBLIC_API,
  type RateLimitConfig,
  type RateLimitStore,
  type RateLimitResult,
} from "./rateLimiter.js";

export { RedisSlidingWindowStore } from "./rateLimiterRedis.js";
export {
  NegativeCache,
  NEGATIVE_CACHE_TTL_MS,
  computeNegativeHitRate,
  getNegativeCacheHitRate,
  getNegativeCacheStats,
  recordNegativeCacheHit,
  recordNegativeCacheMiss,
  resetNegativeCacheStats,
  serializeNegativeCacheMetrics,
  type NegativeCacheCounts,
  type NegativeCacheStatsSnapshot,
} from "./negativeCache.js";
export { getOrSet, warmCacheKey, withSingleFlight } from "./cacheAside.js";
export {
  CACHE_NAMESPACES,
  computeHitRate,
  getCacheHitRate,
  getCacheStats,
  recordCacheHit,
  recordCacheMiss,
  resetCacheStats,
  serializeCacheMetrics,
  type CacheCounts,
  type CacheStatsSnapshot,
} from "./hitRate.js";
export {
  invalidate,
  invalidateOnMarketCreated,
  invalidateOnBetPlaced,
  invalidateOnMarketResolved,
  invalidateOnMarketCancelled,
} from "./invalidate.js";
