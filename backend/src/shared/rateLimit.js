import { keys } from "./keys.js";
import { logger } from "./logger.js";

// TOKEN BUCKET, run inside Redis as one atomic Lua script.
// Each client has a bucket of `capacity` tokens. Every request takes one token.
// Tokens refill at a steady rate. Empty bucket = request refused (HTTP 429).
//
// Why Lua? "read the bucket, then write it back" must happen in one step.
// Otherwise two service copies could both read "1 token left" and both let a request through.
export const TOKEN_BUCKET_SCRIPT = `
local bucket   = redis.call("HMGET", KEYS[1], "tokens", "updatedAt")
local capacity = tonumber(ARGV[1])
local perMs    = tonumber(ARGV[2])          -- tokens added per millisecond
local now      = tonumber(ARGV[3])

local tokens    = tonumber(bucket[1]) or capacity   -- new client starts with a full bucket
local updatedAt = tonumber(bucket[2]) or now

-- add the tokens earned since the last request (never more than capacity)
tokens = math.min(capacity, tokens + (now - updatedAt) * perMs)

local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end

redis.call("HSET", KEYS[1], "tokens", tokens, "updatedAt", now)
redis.call("PEXPIRE", KEYS[1], math.ceil(capacity / perMs))   -- forget idle clients
return allowed
`;

// Returns Express middleware. Example: rateLimit(redis, "shorten", 20) = 20 requests per minute per IP.
export function rateLimit(redis, routeName, perMinute) {
  const perMs = perMinute / 60_000;

  return async (req, res, next) => {
    try {
      const allowed = await redis.eval(TOKEN_BUCKET_SCRIPT, {
        keys: [keys.rateLimit(routeName, req.ip)],
        arguments: [String(perMinute), String(perMs), String(Date.now())],
      });
      if (allowed === 1) return next();

      res.set("Retry-After", String(Math.ceil(60 / perMinute)));
      return res.status(429).json({ error: "Too many requests. Please slow down." });
    } catch (err) {
      // If Redis is down we "fail open": serving users matters more than limiting them.
      logger.warn({ err: err.message }, "rate limiter unavailable, allowing request");
      return next();
    }
  };
}
