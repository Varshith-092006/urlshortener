// URL-SERVICE: creates short links (the "write path").
// Traffic: low (about 1 in 100 requests). Run 2 copies for safety.
//
//   POST /shorten  { originalUrl, customCode? }  ->  201 { shortUrl, shortCode, originalUrl }

import { config } from "../../shared/config.js";
import { connectMongo, disconnectMongo, isMongoReady } from "../../shared/mongo.js";
import { connectRedis } from "../../shared/redis.js";
import { rateLimit } from "../../shared/rateLimit.js";
import { addErrorHandlers, createApp, startServer } from "../../shared/server.js";
import { createIdGenerator } from "./idGenerator.js";
import { createShortenHandler } from "./shortenController.js";

// 1. Connect to the things we depend on
await connectMongo(); // MONGO_URI -> the "links" database
const redis = await connectRedis();
const idGenerator = createIdGenerator(redis, config.idBlockSize);

// 2. Build the web app
const app = createApp({ isReady: async () => isMongoReady() && (await redis.ping()) === "PONG" });

app.post(
  "/shorten",
  rateLimit(redis, "shorten", config.shortenLimitPerMinute), // max N new links per minute per IP
  createShortenHandler({ redis, idGenerator }),
);

addErrorHandlers(app);

// 3. Start, and close connections cleanly on shutdown
startServer(app, {
  onShutdown: async () => {
    await redis.close();
    await disconnectMongo();
  },
});
