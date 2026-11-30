import { LRUCache } from "lru-cache";
import { Url } from "../../models/Url.js";
import { CircuitBreaker } from "../../shared/circuitBreaker.js";
import { config } from "../../shared/config.js";
import { keys } from "../../shared/keys.js";
import { logger } from "../../shared/logger.js";
import { linkLookups } from "../../shared/metrics.js";

// Value we store in Redis to remember "this code does not exist" (negative caching).
const NOT_FOUND = "__not_found__";

// Finds the original URL for a short code, checking the fastest places first:
//
//   1. L1  - this copy's own memory      (~0.001 ms, 10k hottest links, 30 s)
//   2. L2  - Redis, shared by all copies (~0.5 ms)
//   3. DB  - MongoDB, only if both miss  (~2-5 ms)
//
// find(code) returns the URL, or null if the code doesn't exist.
// It throws if the answer isn't cached and the database is unavailable.
export function createLinkLookup({ redis }) {
  const localCache = new LRUCache({ max: config.localCacheSize, ttl: config.localCacheTtlMs });

  // REQUEST COALESCING: if 1,000 requests for the same uncached code arrive at once,
  // only the first one queries MongoDB; the other 999 wait for that same answer.
  const dbReadsInProgress = new Map(); // code -> Promise

  // CIRCUIT BREAKER: if MongoDB fails 5 times in a row, stop calling it for 30 s.
  // Cached links keep working; uncached ones get a fast 503 instead of a slow timeout.
  const dbBreaker = new CircuitBreaker({
    name: "mongodb",
    failureThreshold: 5,
    resetAfterMs: 30_000,
    timeoutMs: 1000,
    onStateChange: (state) => logger.warn({ state }, "mongodb circuit breaker changed state"),
  });

  function readFromDatabase(code) {
    if (!dbReadsInProgress.has(code)) {
      const promise = dbBreaker
        .call(() => Url.findOne({ shortCode: code }, { originalUrl: 1 }).lean())
        .finally(() => dbReadsInProgress.delete(code));
      dbReadsInProgress.set(code, promise);
    }
    return dbReadsInProgress.get(code);
  }

  async function readFromRedis(code) {
    try {
      return await redis.get(keys.url(code));
    } catch (err) {
      // Redis down? Not fatal: fall through to the database.
      logger.warn({ err: err.message }, "redis read failed, falling back to database");
      return null;
    }
  }

  function saveToRedis(code, value, ttlSeconds) {
    // Not awaited: the user shouldn't wait for us to update the cache.
    redis.setEx(keys.url(code), ttlSeconds, value).catch(() => {});
  }

  async function find(code) {
    // 1. L1: own memory
    const local = localCache.get(code);
    if (local) {
      linkLookups.inc({ source: "l1" });
      return local;
    }

    // 2. L2: Redis
    const cached = await readFromRedis(code);
    if (cached === NOT_FOUND) {
      linkLookups.inc({ source: "not_found" });
      return null;
    }
    if (cached) {
      localCache.set(code, cached);
      linkLookups.inc({ source: "redis" });
      return cached;
    }

    // 3. Database
    const doc = await readFromDatabase(code);
    if (!doc) {
      // Remember "doesn't exist" for a short time, so bots guessing codes can't hammer MongoDB.
      // (We don't put this in L1: if the link is created a moment later, url-service
      //  overwrites the Redis entry, but it can't reach every copy's memory.)
      saveToRedis(code, NOT_FOUND, config.notFoundTtlSeconds);
      linkLookups.inc({ source: "not_found" });
      return null;
    }

    // Fill both caches for next time. TTL JITTER (+0-60 min) spreads expiry times,
    // so thousands of keys don't all expire in the same second.
    const ttl = config.cacheTtlSeconds + Math.floor(Math.random() * 3600);
    saveToRedis(code, doc.originalUrl, ttl);
    localCache.set(code, doc.originalUrl);
    linkLookups.inc({ source: "db" });
    return doc.originalUrl;
  }

  return { find };
}
