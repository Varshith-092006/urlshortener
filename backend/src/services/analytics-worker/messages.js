// Turn raw stream messages (all values are strings) into clean objects.
// Return null for a broken message; the consumer moves it to the dead-letter stream.

// Written by redirect-service: { shortCode: "aB3xYz", ts: "1764511320000" }
export function parseClick(message) {
  const ts = Number(message.ts);
  if (!message.shortCode || !Number.isFinite(ts)) return null;
  return { shortCode: message.shortCode, ts };
}

// Written by url-service: { shortCode, originalUrl, createdAt: "2026-11-30T14:02:00.000Z" }
export function parseLink(message) {
  const createdAt = new Date(message.createdAt);
  if (!message.shortCode || !message.originalUrl || Number.isNaN(createdAt.getTime())) return null;
  return { shortCode: message.shortCode, originalUrl: message.originalUrl, createdAt };
}
