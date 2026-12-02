// ANALYTICS-WORKER: a background process with no public API.
// It reads two streams and writes the analytics database:
//
//   stream:clicks  (from redirect-service) -> ClickBucket (hourly counts) + top:{day} leaderboards
//   stream:links   (from url-service)      -> LinkInfo (analytics' own copy of link details)
//
// Run several copies: the consumer group shares messages between them automatically.
// It still runs a tiny HTTP server, only for /healthz, /readyz and /metrics.

import { hostname } from "node:os";
import { config } from "../../shared/config.js";
import { streams } from "../../shared/keys.js";
import { logger } from "../../shared/logger.js";
import { connectMongo, disconnectMongo, isMongoReady } from "../../shared/mongo.js";
import { connectRedis } from "../../shared/redis.js";
import { addErrorHandlers, createApp, startServer } from "../../shared/server.js";
import { parseClick, parseLink } from "./messages.js";
import { createClickSaver } from "./saveClicks.js";
import { saveLinks } from "./saveLinks.js";
import { createStreamConsumer } from "./streamConsumer.js";

await connectMongo(); // MONGO_URI -> the "analytics" database

// One normal connection, plus one per stream: a blocking XREADGROUP occupies its connection.
const redis = await connectRedis("main");
const clicksConnection = await connectRedis("clicks-reader");
const linksConnection = await connectRedis("links-reader");

const workerName = `worker-${hostname()}-${process.pid}`; // must be unique per copy

const clickConsumer = createStreamConsumer({
  redis: clicksConnection,
  stream: streams.clicks,
  consumerName: workerName,
  batchSize: config.batchSize,
  parse: parseClick,
  handleBatch: createClickSaver(redis),
});

const linkConsumer = createStreamConsumer({
  redis: linksConnection,
  stream: streams.links,
  consumerName: workerName,
  batchSize: config.batchSize,
  parse: parseLink,
  handleBatch: saveLinks,
});

await clickConsumer.start();
await linkConsumer.start();

// Every 30 s, take over messages that a crashed (or failed) worker left unfinished.
const rescueTimer = setInterval(() => {
  clickConsumer.rescueStuckMessages();
  linkConsumer.rescueStuckMessages();
}, 30_000);

// Small HTTP server for health checks and metrics
const app = createApp({ isReady: async () => isMongoReady() && (await redis.ping()) === "PONG" });
addErrorHandlers(app);

startServer(app, {
  onShutdown: async () => {
    clearInterval(rescueTimer);
    await Promise.all([clickConsumer.stop(), linkConsumer.stop()]); // finish the current batch
    await Promise.all([redis.close(), clicksConnection.close(), linksConnection.close()]);
    await disconnectMongo();
  },
});

logger.info({ workerName }, "analytics worker started");
