import { config } from "../../shared/config.js";
import { streams } from "../../shared/keys.js";
import { logger } from "../../shared/logger.js";

// Writes one small "click note" to a Redis Stream for every redirect.
// The analytics worker reads these notes later. The redirect never waits for analytics.
//
// Why a stream instead of a list (RPUSH/BLPOP)? A stream KEEPS each message until a worker
// confirms it is done (XACK). If a worker crashes mid-way, nothing is lost.
export function createClickPublisher(redis) {
  return {
    publish(shortCode) {
      redis
        .xAdd(
          streams.clicks,
          "*", // let Redis create the message ID (it's a timestamp)
          { shortCode, ts: String(Date.now()) }, // stream values must be strings
          // Cap the stream (default ~1M messages) so Redis memory can't grow forever.
          { TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: config.streamMaxClicks } },
        )
        // Fire-and-forget: we don't `await`, but we must still catch errors,
        // or an unhandled rejection would crash Node.
        .catch((err) => logger.warn({ err: err.message, shortCode }, "could not record click"));
    },
  };
}
