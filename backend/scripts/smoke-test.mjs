// End-to-end check of the running system, through the gateway.
// Start everything first (docker compose up --build), then:   node backend/scripts/smoke-test.mjs
const BASE = process.env.BASE_URL || "http://localhost:8080";
const CLICKS = 5;

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
}
const post = (path, body) =>
  fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// 1. Create a link
const target = `https://example.com/smoke/${Date.now()}`;
const created = await post("/shorten", { originalUrl: target });
const link = await created.json();
check("POST /shorten creates a link", created.status === 201, link.shortUrl);
const code = link.shortCode;

// 2. Open it a few times
for (let i = 0; i < CLICKS; i++) {
  const r = await fetch(`${BASE}/${code}`, { redirect: "manual" });
  if (i === 0) check("GET /:code redirects with 302", r.status === 302 && r.headers.get("location") === target, `${r.status} -> ${r.headers.get("location")}`);
}

// 3. Custom codes and errors
const custom = `smoke-${Date.now().toString(36)}`;
check("custom code is accepted", (await post("/shorten", { originalUrl: target, customCode: custom })).status === 201);
check("duplicate custom code is refused (409)", (await post("/shorten", { originalUrl: target, customCode: custom })).status === 409);
check("reserved code is refused (400)", (await post("/shorten", { originalUrl: target, customCode: "analytics" })).status === 400);
check("javascript: URL is refused (400)", (await post("/shorten", { originalUrl: "javascript:alert(1)" })).status === 400);
check("unknown code returns 404", (await fetch(`${BASE}/doesNotExist123`, { redirect: "manual" })).status === 404);

// 4. Wait for the analytics worker to count the clicks
let stats;
for (let i = 0; i < 20; i++) {
  const r = await fetch(`${BASE}/analytics/${code}`);
  stats = r.ok ? (await r.json()).analytics : null;
  if (stats?.visitCount === CLICKS && stats.originalUrl) break;
  await new Promise((res) => setTimeout(res, 500));
}
check(`analytics counted ${CLICKS} clicks`, stats?.visitCount === CLICKS, `visitCount=${stats?.visitCount}`);
check("analytics knows the original URL", stats?.originalUrl === target);

// 5. Leaderboard
for (const range of ["today", "week", "month"]) {
  const top = await (await fetch(`${BASE}/analytics/top/${range}`)).json();
  check(`top/${range} includes the link`, top.topUrls?.some((u) => u.shortCode === code));
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
