// Which days (UTC, "YYYY-MM-DD") belong to "today", "week" or "month"?
// Pure function, so it's easy to test. Returns null for an unknown range.
//
//   today -> just today
//   week  -> Monday of this week ... today
//   month -> the 1st of this month ... today

const DAY_MS = 24 * 60 * 60 * 1000;

export function daysInRange(range, now = new Date()) {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

  let first;
  if (range === "today") {
    first = today;
  } else if (range === "week") {
    const daysSinceMonday = (now.getUTCDay() + 6) % 7; // Monday = 0 ... Sunday = 6
    first = today - daysSinceMonday * DAY_MS;
  } else if (range === "month") {
    first = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  } else {
    return null;
  }

  const days = [];
  for (let t = first; t <= today; t += DAY_MS) days.push(new Date(t).toISOString().slice(0, 10));
  return days;
}
