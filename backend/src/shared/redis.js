import { createClient } from "redis";
import { config } from "./config.js";
import { logger } from "./logger.js";

// Opens a connection to Redis and waits until it is ready.
// `name` only shows up in logs, so you can tell connections apart.
export async function connectRedis(name = "main") {
  const client = createClient({
    url: config.redisUrl,
    socket: { connectTimeout: 2000 }, // give up a connection attempt after 2 s (it retries automatically)

    // While Redis is unreachable, make commands FAIL IMMEDIATELY instead of queueing
    // until it comes back. Without this, every request would hang during an outage,
    // and our fallbacks (read MongoDB, skip the rate limit) would never get a chance to run.
    disableOfflineQueue: true,
  });

  // Without this listener, a Redis error would crash the whole process.
  client.on("error", (err) => logger.error({ err: err.message, conn: name }, "redis error"));

  await client.connect();
  logger.info({ conn: name }, "connected to redis");
  return client;
}
