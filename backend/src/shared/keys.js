// Every Redis key and stream name lives here, so you can see at a glance
// what the system stores in Redis. The "prefix:" style stops names clashing.

export const keys = {
  // Cache: short code -> original URL           e.g. "url:aB3xYz"
  url: (code) => `url:${code}`,

  // Shared counter used to hand out unique IDs
  idCounter: "url:id:counter",

  // Token bucket for one client on one route    e.g. "rl:shorten:203.0.113.5"
  rateLimit: (route, ip) => `rl:${route}:${ip}`,

  // Today's most clicked links (sorted set)     e.g. "top:2026-11-30"
  leaderboard: (day) => `top:${day}`,
  leaderboardCache: (range, firstDay) => `top:cache:${range}:${firstDay}`,
};

export const streams = {
  clicks: "stream:clicks", // one message per click (written by redirect-service)
  links: "stream:links", // one message per new link (written by url-service)
  deadLetters: "stream:dead-letters", // messages that kept failing
};

// Name of the team of workers that reads the streams
export const consumerGroup = "analytics";
