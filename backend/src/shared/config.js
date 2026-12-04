// All settings come from environment variables, so the same code runs on your
// laptop, in Docker and in the cloud. Only the values change.

function number(name, fallback) {
  const value = process.env[name];
  return value === undefined ? fallback : Number(value);
}

export const config = {
  // Which service is running (used in logs and metrics)
  serviceName: process.env.SERVICE_NAME || "scaleurl",
  port: number("PORT", 8000),

  // Each service points at its OWN database (database-per-service):
  //   url-service + redirect-service -> .../links
  //   analytics-worker + analytics-api -> .../analytics
  mongoUri: process.env.MONGO_URI || "mongodb://localhost:27017/links",
  redisUrl: process.env.REDIS_URL || "redis://localhost:6379",

  // What the short links look like to users, e.g. http://localhost:8080/aB3xYz
  publicBaseUrl: process.env.PUBLIC_BASE_URL || "http://localhost:8080",
  frontendUrl: process.env.FRONTEND_URL || "http://localhost:5173",

  // Caching
  cacheTtlSeconds: number("CACHE_TTL_SECONDS", 24 * 60 * 60), // Redis keeps a link for ~1 day
  notFoundTtlSeconds: number("NOT_FOUND_TTL_SECONDS", 60), // remembers "no such code" for 1 min
  localCacheSize: number("LOCAL_CACHE_SIZE", 10_000), // links kept in each copy's own memory
  localCacheTtlMs: number("LOCAL_CACHE_TTL_MS", 30_000),

  // Rate limits, per client IP, per minute
  shortenLimitPerMinute: number("SHORTEN_LIMIT_PER_MINUTE", 20),
  redirectLimitPerMinute: number("REDIRECT_LIMIT_PER_MINUTE", 600),

  // How many IDs a url-service copy reserves at once
  idBlockSize: number("ID_BLOCK_SIZE", 1000),

  // Max click messages kept in stream:clicks (~100 bytes each). Lower it on small Redis plans.
  streamMaxClicks: number("STREAM_MAX_CLICKS", 1_000_000),

  // Analytics worker
  batchSize: number("BATCH_SIZE", 500),
  leaderboardDays: number("LEADERBOARD_DAYS", 40), // how long daily top lists are kept
};
