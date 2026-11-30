import { ClickBucket } from "../../models/ClickBucket.js";
import { LinkInfo } from "../../models/LinkInfo.js";
import { keys } from "../../shared/keys.js";
import { daysInRange } from "./dateRanges.js";

// GET /analytics/:shortCode  ->  total clicks, link details and the last 24 hours, hour by hour
export async function getLinkStats(req, res) {
  const { shortCode } = req.params;
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Three independent queries: run them at the same time.
  const [info, totals, lastDay] = await Promise.all([
    LinkInfo.findOne({ shortCode }).lean(),
    ClickBucket.aggregate([
      { $match: { shortCode } },
      { $group: { _id: null, clicks: { $sum: "$clicks" } } },
    ]),
    ClickBucket.find({ shortCode, hour: { $gte: since24h } }, { _id: 0, hour: 1, clicks: 1 })
      .sort({ hour: 1 })
      .lean(),
  ]);

  const visitCount = totals[0]?.clicks ?? 0;
  if (!info && visitCount === 0) return res.status(404).json({ error: "Short URL not found" });

  return res.json({
    success: true,
    analytics: {
      shortCode,
      originalUrl: info?.originalUrl ?? null,
      createdAt: info?.createdAt ?? null,
      visitCount,
      last24Hours: lastDay,
    },
  });
}

// GET /analytics/top/:range   (range = today | week | month)  ->  the 10 most clicked links
export function createTopLinksHandler(redis) {
  return async function getTopLinks(req, res) {
    const { range } = req.params;
    const days = daysInRange(range);
    if (!days) return res.status(400).json({ error: "range must be today, week or month" });

    // Each day has its own sorted set: top:2026-11-30 = { aB3: 4812, xY9: 2950, ... }.
    // For a week or month, ZUNIONSTORE adds the daily sets together. We keep the result
    // for 30 s, so the dashboard refreshing doesn't redo that work on every request.
    let leaderboardKey = keys.leaderboard(days[0]);
    if (days.length > 1) {
      leaderboardKey = keys.leaderboardCache(range, days[0]);
      if (!(await redis.exists(leaderboardKey))) {
        await redis.zUnionStore(leaderboardKey, days.map(keys.leaderboard));
        await redis.expire(leaderboardKey, 30);
      }
    }

    // Highest scores first
    const top = await redis.zRangeWithScores(leaderboardKey, 0, 9, { REV: true });

    // Add each link's details from analytics' own LinkInfo collection
    const infos = await LinkInfo.find({ shortCode: { $in: top.map((t) => t.value) } }).lean();
    const infoByCode = new Map(infos.map((i) => [i.shortCode, i]));

    const topUrls = top.map(({ value: shortCode, score }) => ({
      shortCode,
      visitCount: score,
      originalUrl: infoByCode.get(shortCode)?.originalUrl ?? null,
      createdAt: infoByCode.get(shortCode)?.createdAt ?? null,
    }));

    return res.json({ success: true, range, count: topUrls.length, topUrls });
  };
}
