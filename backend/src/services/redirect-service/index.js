// REDIRECT-SERVICE: opens short links (the "read path", the hot path).
// Traffic: ~99% of all requests, so this is the service we run the most copies of.
//
//   GET /:code  ->  302 Location: <original URL>

import { config } from "../../shared/config.js";
import { connectMongo, disconnectMongo, isMongoReady } from "../../shared/mongo.js";
import { connectRedis } from "../../shared/redis.js";
import { rateLimit } from "../../shared/rateLimit.js";
import { addErrorHandlers, createApp, startServer } from "../../shared/server.js";
import { createClickPublisher } from "./clickPublisher.js";
import { createLinkLookup } from "./linkLookup.js";
import { createRedirectHandler } from "./redirectController.js";

// 1. Connect
await connectMongo(); // MONGO_URI -> the "links" database (read-only use here)
const redis = await connectRedis();

const linkLookup = createLinkLookup({ redis });
const clickPublisher = createClickPublisher(redis);

// 2. Build the web app
const app = createApp({ isReady: async () => isMongoReady() && (await redis.ping()) === "PONG" });

app.get("/", (req, res) => res.send("ScaleURL redirect service is running"));

app.get(
  "/:code",
  rateLimit(redis, "redirect", config.redirectLimitPerMinute), // loose limit: stops bots, not people
  createRedirectHandler({ linkLookup, clickPublisher }),
);

addErrorHandlers(app);

// 3. Start
startServer(app, {
  onShutdown: async () => {
    await redis.close();
    await disconnectMongo();
  },
});
