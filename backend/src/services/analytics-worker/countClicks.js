// BATCHING: turn many clicks into a few totals, in memory, before touching the database.
//
//   input:  500 clicks like { shortCode: "aB3", ts: 1764511320000 }
//   output: hourly: [{ shortCode: "aB3", hour: 2026-11-30T14:00Z, clicks: 312 }, ...]
//           daily:  [{ day: "2026-11-30", shortCode: "aB3", clicks: 312 }, ...]
//
// A pure function (no database, no network), so it's easy to test.

const HOUR_MS = 60 * 60 * 1000;

export function countClicks(clicks) {
  const perHour = new Map(); // "aB3|1764511200000" -> 312
  const perDay = new Map(); // "2026-11-30|aB3" -> 312

  for (const { shortCode, ts } of clicks) {
    const hourStart = Math.floor(ts / HOUR_MS) * HOUR_MS;
    const day = new Date(ts).toISOString().slice(0, 10); // days are in UTC

    addOne(perHour, `${shortCode}|${hourStart}`);
    addOne(perDay, `${day}|${shortCode}`);
  }

  const hourly = [...perHour].map(([key, clicks]) => {
    const [shortCode, hourStart] = key.split("|");
    return { shortCode, hour: new Date(Number(hourStart)), clicks };
  });

  const daily = [...perDay].map(([key, clicks]) => {
    const [day, shortCode] = key.split("|");
    return { day, shortCode, clicks };
  });

  return { hourly, daily };
}

function addOne(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}
