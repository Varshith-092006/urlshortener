// LOAD TEST with k6: how many redirects per second can the system handle?
//
// Run it with Docker (no install needed), while the stack is up:
//   docker run --rm -i --network host grafana/k6 run - < backend/loadtest/redirect.js
//
// Note: every request comes from one IP, so raise the per-IP limits first, e.g. set
// REDIRECT_LIMIT_PER_MINUTE=1000000 on redirect-service and the limit_req rate in nginx.conf.
import http from "k6/http";
import { check } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:8080";

export const options = {
  stages: [
    { duration: "20s", target: 100 }, // ramp up to 100 virtual users
    { duration: "40s", target: 100 }, // hold
    { duration: "10s", target: 0 }, // ramp down
  ],
  thresholds: {
    http_req_duration: ["p(99)<50"], // 99% of redirects under 50 ms
    http_req_failed: ["rate<0.01"], // under 1% errors
  },
};

// Runs once before the test: create 50 links to click on
export function setup() {
  const codes = [];
  for (let i = 0; i < 50; i++) {
    const res = http.post(`${BASE}/shorten`, JSON.stringify({ originalUrl: `https://example.com/load/${i}` }), {
      headers: { "Content-Type": "application/json" },
    });
    if (res.status === 201) codes.push(res.json("shortCode"));
  }
  return { codes };
}

export default function ({ codes }) {
  // Popular links get most clicks (like real traffic): low indexes are picked far more often.
  const code = codes[Math.floor(Math.random() ** 3 * codes.length)];
  const res = http.get(`${BASE}/${code}`, { redirects: 0 });
  check(res, { "is 302": (r) => r.status === 302 });
}
