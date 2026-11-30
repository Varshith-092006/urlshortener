import { ClickBucket } from "../../models/ClickBucket.js";
import { config } from "../../shared/config.js";
import { keys } from "../../shared/keys.js";
import { countClicks } from "./countClicks.js";

// Handles one batch of clicks:
//   1. count them in memory               (500 clicks -> a few totals)
//   2. ONE bulkWrite to MongoDB           (one upsert per link per hour)
//   3. update the daily leaderboards in Redis (sorted sets)
export function createClickSaver(redis) {
  return async function saveClicks(clicks) {
    const { hourly, daily } = countClicks(clicks);

    // UPSERT = update the row if it exists, create it if it doesn't.
    // $inc adds to the number that's already there.
    await ClickBucket.bulkWrite(
      hourly.map(({ shortCode, hour, clicks: count }) => ({
        updateOne: {
          filter: { shortCode, hour },
          update: { $inc: { clicks: count } },
          upsert: true,
        },
      })),
      { ordered: false }, // independent writes: let MongoDB run them in any order
    );

    // SORTED SET: Redis keeps members ordered by score, so "top 10 today" is instant.
    // multi() sends all the commands in one round trip.
    const tx = redis.multi();
    for (const { day, shortCode, clicks: count } of daily) {
      tx.zIncrBy(keys.leaderboard(day), count, shortCode);
      tx.expire(keys.leaderboard(day), config.leaderboardDays * 24 * 60 * 60);
    }
    await tx.exec();
  };
}
