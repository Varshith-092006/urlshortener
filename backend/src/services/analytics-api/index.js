// ANALYTICS-API: read-only stats for the dashboard.
// It only READS what analytics-worker wrote, so it can never slow down redirects.
//
//   GET /analytics/top/:range    range = today | week | month
//   GET /analytics/:shortCode

import { connectMongo, disconnectMongo, isMongoReady } from "../../shared/mongo.js";
import { connectRedis } from "../../shared/redis.js";
import { addErrorHandlers, createApp, startServer } from "../../shared/server.js";
import { createTopLinksHandler, getLinkStats } from "./statsController.js";

await connectMongo(); // MONGO_URI -> the "analytics" database
const redis = await connectRedis();

const app = createApp({ isReady: async () => isMongoReady() && (await redis.ping()) === "PONG" });

app.get("/analytics/top/:range", createTopLinksHandler(redis));
app.get("/analytics/:shortCode", getLinkStats);

addErrorHandlers(app);

startServer(app, {
  onShutdown: async () => {
    await redis.close();
    await disconnectMongo();
  },
});
