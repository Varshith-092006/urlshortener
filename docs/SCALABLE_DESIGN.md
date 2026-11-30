# ScaleURL: a scalable design, learned in phases

This is a roadmap for taking the current two-service URL shortener and growing it
into a horizontally scalable system. Each phase covers **one group of concepts**:
what to learn, why this project needs it, what to change in the code, and how to
tell you're done. Do the phases in order. Each one builds on the last, and the
app keeps working after every phase.

---

## 1. Where the project is today

```
Browser ──► url-service (Express :8000) ──► MongoDB  (urls collection)
                 │  ▲                         ▲
                 │  └── Redis (cache, rate)   │ $inc visitCount (one write per click)
                 └──► Redis LIST "visitQueue" ──► analytics-service (BLPOP loop + API :8002)
```

What already works: cache-aside reads through Redis, an async queue that keeps
redirects off the database write path, and a separate analytics service. That's a
good start.

### Problems to fix (each one is a lesson)

| # | Where | Problem | Why it matters at scale | Fixed in |
|---|-------|---------|-------------------------|---------|
| 1 | `controller/shorten.js` | `findOne` then `create`, i.e. check-then-insert | Race condition: two instances can both pass the check. Rely on the unique index and catch error `E11000` instead. | Phase 2 |
| 2 | `controller/shorten.js` | `shortid` (deprecated) with random IDs | Collisions grow with volume (the birthday paradox) | Phase 2 |
| 3 | `controller/shorten.js` | Rate limit key is `rate:${code}` | This limits *popular links*, not *abusive clients*. A viral link breaks after 100 clicks/min. It should be per IP or per API key. | Phase 7 |
| 4 | redirect | 4–5 sequential Redis round trips (INCR, EXPIRE, TTL, GET, RPUSH) | Latency adds up with each trip. Use pipelining, or one Lua script. | Phase 3 |
| 5 | redirect | No negative caching | Requests for codes that don't exist (bots, scanners) all reach MongoDB: *cache penetration* | Phase 3 |
| 6 | `visitQueue` | Redis LIST + BLPOP | When a worker crashes after popping, the event is **lost**. There's no replay and only one effective consumer. | Phase 4 |
| 7 | analytics worker | One MongoDB `$inc` per click | 10k clicks/s means 10k writes/s on the same documents (hot keys) | Phase 5 |
| 8 | both services | Both read and write the **same** `Url` collection | Shared database anti-pattern: the services can't scale or change their schemas independently | Phase 5 |
| 9 | `/analytics/top/today` | Filters by `createdAt` | Returns "most clicked links *created* today", not "most clicked *today*". You need time-bucketed click data. | Phase 5 |
| 10 | services | No health endpoints, no graceful shutdown, Redis connects at import time | Load balancers and orchestrators can't manage the instances safely | Phase 0 |
| 11 | `frontend/src/api1.js` | Defaults to port `8001`, but analytics runs on `8002` | Small config bug | Phase 0 |

---

## 2. Target architecture

```
                         ┌───────────────┐
   Users ──► CDN/Edge ──►│  API Gateway  │  (Nginx / Traefik: TLS, per-IP rate limit, routing)
                         └──────┬────────┘
             GET /:code         │          POST /api/shorten, /api/analytics/*
        ┌───────────────────────┼──────────────────────────────┐
        ▼                       ▼                              ▼
┌────────────────┐     ┌────────────────┐            ┌───────────────────┐
│ redirect-svc×N │     │  url-svc ×N    │            │ analytics-api ×N  │
│ (read path,    │     │ (write path:   │            │ (read-only stats) │
│  stateless)    │     │  create links) │            └─────────┬─────────┘
└──┬───────┬─────┘     └───┬────────┬───┘                      │
   │       │ L1 LRU        │        │ ID block (INCRBY)        │
   │       ▼               │        ▼                          ▼
   │   ┌──────────────────────────────┐              ┌──────────────────┐
   │   │ Redis Cluster                │              │ Analytics DB     │
   │   │  - url cache (+ negative)    │              │ (Mongo time-     │
   │   │  - rate-limit buckets        │              │  buckets or      │
   │   │  - leaderboards (ZSET)       │              │  ClickHouse)     │
   │   └──────────────────────────────┘              └────────▲─────────┘
   │                       │                                  │ bulkWrite batches
   │                       ▼                                  │
   │              ┌──────────────────┐              ┌──────────────────┐
   │              │ URL DB (MongoDB  │              │ analytics-worker │
   │              │ replica set →    │              │ ×N (consumer     │
   │              │ sharded by code) │              │  group)          │
   │              └──────────────────┘              └────────▲─────────┘
   │  click event (fire & forget)                            │
   └──────────────────► Redis Streams ─► Kafka (later) ──────┘

   Cross-cutting: Prometheus + Grafana (metrics), OpenTelemetry + Jaeger (traces),
                  pino JSON logs, Docker Compose → Kubernetes (HPA autoscaling)
```

**Key ideas:**
- **Separate the read and write paths (CQRS-lite).** Redirects outnumber creates
  by about 100:1, so they get their own service and scale on their own.
- **Keep every service stateless.** All state lives in Redis, MongoDB, or the
  stream, so you can run N copies behind a load balancer.
- **Database per service.** The analytics service owns its own data, built from
  click events, and never touches the URL collection.
- **Make everything async off the hot path.** A redirect does one cache lookup
  plus one fire-and-forget event, and nothing else.

---

## 3. Back-of-envelope sizing (learn this first)

Do this calculation before designing anything. It tells you which components need
to scale.

Assume 1M new links a day and 100M redirects a day.

- Writes: 1M / 86,400 ≈ **12 creates/s** (peak ×10 ≈ 120/s). This load is tiny.
- Reads: 100M / 86,400 ≈ **1,160 redirects/s** (peak ≈ 12k/s). This is what you scale.
- Storage: ~500 bytes/link × 1M/day × 365 × 5 years ≈ **~900 GB** of links.
- Cache: links follow a power law (20% of links get 80% of clicks). Caching the
  hot 20% of one day's active links fits in a few GB of Redis.
- Code length: base62 with 7 characters gives 62⁷ ≈ **3.5 trillion** codes.
  That's plenty.

The conclusion: **reads, caching, and the click-event pipeline are the hard
parts**. Link creation is not.

---

## Phase 0: Containerize and make services production-shaped

**Concepts:** Docker, Docker Compose, 12-factor config, health and readiness
probes, graceful shutdown, structured logging.

**Do:**
1. Add a `Dockerfile` to each service (use a multi-stage build with `node:22-alpine`).
2. Add a root `docker-compose.yml` with `mongo`, `redis`, `url-service`,
   `analytics-service`, and `frontend`.
3. Add `GET /healthz` (process is alive) and `GET /readyz` (Mongo and Redis are
   reachable) to each service.
4. Handle graceful shutdown: on `SIGTERM`, stop accepting connections, finish
   in-flight requests, then close Mongo and Redis.
5. Replace `console.log` with `pino` so logs come out as JSON with a request ID.
6. Fix the port mismatch in `api1.js`.

```js
// graceful shutdown sketch
const server = app.listen(PORT);
process.on("SIGTERM", async () => {
  server.close(async () => {          // stop new connections, wait for in-flight
    await redisClient.quit();
    await mongoose.disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref(); // hard deadline
});
```

**Done when:** `docker compose up` starts the whole system from one command.

---

## Phase 1: Horizontal scaling and an API gateway

**Concepts:** load balancing (round-robin, least-connections), statelessness,
reverse proxy, API gateway, separating the read and write paths.

**Do:**
1. Put Nginx in front of the services. Route `GET /:code` to the redirect
   upstream, and send `/api/*` to `url-service` or `analytics-service`.
2. Run the URL service as 3 replicas (`docker compose up --scale url-service=3`).
3. Split `redirectToOriginal` into its own `redirect-service`, or at least its
   own entrypoint, so the read path scales separately.

```nginx
upstream redirect { least_conn; server redirect-service:8000; }   # Docker DNS resolves all replicas
upstream urlapi   { server url-service:8000; }
upstream stats    { server analytics-service:8002; }

server {
  listen 80;
  location /api/analytics/ { proxy_pass http://stats/analytics/; }
  location /api/           { proxy_pass http://urlapi/; }
  location /               { proxy_pass http://redirect; }
}
```

**Done when:** you can kill one replica during a load test and see no errors.

---

## Phase 2: Distributed ID generation

**Concepts:** collision probability, base62 encoding, counter-range allocation,
Snowflake IDs, enumeration attacks, idempotency.

Random IDs need a database check for every insert and collide more often as the
table grows. A **counter** never collides, but every instance has to share it.
The standard fix is **range allocation**: each instance takes a block of 1,000
IDs from Redis in one `INCRBY` call, then hands them out locally from memory.

```js
// idAllocator.js
const BLOCK = 1000;
let next = 0, max = 0;

export async function nextId(redis) {
  if (next >= max) {                       // block exhausted → grab a new one
    max  = await redis.incrBy("url:id:counter", BLOCK);
    next = max - BLOCK;
  }
  return next++;
}

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
export function toBase62(n) {
  let s = "";
  do { s = ALPHABET[n % 62] + s; n = Math.floor(n / 62); } while (n > 0);
  return s;
}
```

- **Enumeration:** sequential codes (`a1`, `a2`, …) let anyone crawl every link.
  Scramble the counter with a reversible bijection before encoding it, for
  example a multiply-by-a-large-prime-mod-62⁷ or a small Feistel cipher, or use
  the `sqids` library.
- **Custom codes:** skip the `findOne` check. Just `create`, and on Mongo error
  code `11000` return `409`. The unique index is the only guard that holds under
  concurrency.
- **Idempotency (optional):** accept an `Idempotency-Key` header so client
  retries don't create duplicate links.
- **Alternative to compare:** Snowflake IDs (timestamp + machine ID + sequence)
  need no coordinator at all.

**Done when:** creating 100k links from 3 replicas in parallel produces zero
duplicate-key retries.

---

## Phase 3: Caching in depth

**Concepts:** cache-aside, TTL with jitter, negative caching, Bloom filters,
cache stampede (thundering herd) and request coalescing, multi-level caching
(L1 in-process + L2 Redis), eviction policies (LRU and LFU), pipelining.

**Do:**
1. **Pipeline the redirect.** One round trip instead of five:
   ```js
   const [cached] = await redisClient.multi()
     .get(`url:${code}`)
     .xAdd("clicks", "*", { code, ts: Date.now().toString(), ip, ua, ref })
     .exec();
   ```
2. **Negative caching:** when a code doesn't exist, store `url:${code} = "__nf__"`
   for 60s so repeat misses stop reaching Mongo.
3. **Bloom filter (stretch goal):** use RedisBloom `BF.EXISTS urls <code>` to
   reject codes that were never created before touching Redis or Mongo.
4. **TTL jitter:** `24h ± random(0–1h)` so keys don't all expire at the same
   moment.
5. **Stampede protection:** when a hot key expires, only one request should
   refill it. In-process, keep a `Map<code, Promise>` (singleflight). Across
   instances, use `SET lock:code 1 NX PX 2000`.
6. **L1 cache:** add `lru-cache` (about 10k entries, 30s TTL) inside each
   redirect instance. The hottest links never leave process memory.
7. Configure Redis with `maxmemory-policy allkeys-lfu`.
8. Use namespaced keys: `url:{code}`, `rl:{ip}`, `top:{date}`.

**Done when:** you measure a cache hit ratio above 95% and p99 redirect latency
below 10ms locally (measure it in Phase 8).

---

## Phase 4: Reliable event streaming

**Concepts:** message queue vs. log, consumer groups, acknowledgements,
at-least-once delivery, idempotent consumers, dead-letter queues, partitioning,
backpressure.

**Step A: Redis Streams** (small change, big reliability win)

```js
// producer (redirect path): fire-and-forget, don't await on the hot path
redisClient.xAdd("clicks", "*", { code, ts, ip, ua, ref }, {
  TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: 1_000_000 },
}).catch(log.error);

// consumer (analytics-worker): run N copies, all in group "analytics"
await redis.xGroupCreate("clicks", "analytics", "0", { MKSTREAM: true }).catch(() => {});
while (running) {
  const res = await redis.xReadGroup("analytics", WORKER_ID,
    { key: "clicks", id: ">" }, { COUNT: 500, BLOCK: 5000 });
  if (!res) continue;
  const msgs = res[0].messages;
  await aggregateAndWrite(msgs);                 // Phase 5
  await redis.xAck("clicks", "analytics", msgs.map(m => m.id));  // ack only AFTER the write
}
// Recovery: XAUTOCLAIM takes over messages left pending by crashed workers;
// after 5 failed attempts, move a message to a "clicks:dlq" stream.
```

**Step B: Kafka** (the industry standard; learn it once Streams makes sense)
- Topic `click-events` with 12 partitions, keyed by `shortCode`, so all events
  for one link go to the same partition in order.
- Consumer group `analytics-workers`. Kafka spreads partitions across workers,
  and adding workers scales out consumption.
- Commit offsets after the DB write. That gives at-least-once delivery, so make
  writes idempotent, for example by storing each `eventId` or using upserts.
- Use the `kafkajs` client, and run Kafka in KRaft mode in Compose (no ZooKeeper).

**Enrich events:** add IP → country (`geoip-lite`), user agent → device and
browser (`ua-parser-js`, already installed), and referrer.

**Done when:** you can kill a worker mid-batch and the final counts still match
the number of clicks sent.

---

## Phase 5: Analytics data modeling

**Concepts:** database per service, pre-aggregation, time-bucketing,
write batching, leaderboards with sorted sets, OLTP vs. OLAP.

**Do:**
1. **Stop writing `visitCount` into the URL collection.** Analytics owns its own
   collections.
2. **Batch and aggregate in memory before writing.** 500 click events for 40
   distinct links become 40 upserts:
   ```js
   const counts = new Map();                  // key: code|hourBucket
   for (const m of msgs) {
     const hour = new Date(Math.floor(+m.message.ts / 3.6e6) * 3.6e6);
     const k = `${m.message.code}|${hour.toISOString()}`;
     counts.set(k, (counts.get(k) || 0) + 1);
   }
   await ClickBucket.bulkWrite([...counts].map(([k, n]) => {
     const [code, hour] = k.split("|");
     return { updateOne: {
       filter: { code, hour: new Date(hour) },
       update: { $inc: { clicks: n } },
       upsert: true,
     }};
   }), { ordered: false });
   ```
   Schema: `click_buckets { code, hour, clicks, byCountry:{}, byDevice:{} }`,
   with a unique index on `{code:1, hour:1}`. Daily totals are a sum over 24
   buckets.
3. **Leaderboards in Redis.** In the same worker, run
   `ZINCRBY top:2026-11-30 n code` with `EXPIRE` set to 8 days. Then "top
   today" is `ZREVRANGE top:<today> 0 9 WITHSCORES`, and "top this week" is
   `ZUNIONSTORE` over 7 daily keys. This also fixes bug #9.
4. **Stretch goal:** send raw events to **ClickHouse** (a columnar OLAP
   database) and compare query speed against Mongo for "clicks by country over
   the last 30 days".

**Done when:** the analytics database does at most one write per link per batch,
and "top today" returns the links clicked most today.

---

## Phase 6: Scaling the database

**Concepts:** indexing and `explain()`, replica sets and read preference,
replication lag, sharding and shard keys, TTL indexes.

**Do:**
1. Run MongoDB as a 3-node replica set in Compose. You need this for failover
   and for change streams.
2. Send redirect cache-miss reads to secondaries with
   `readPreference: "secondaryPreferred"`. Think about what happens when you read
   a link that was created 5ms ago: that's replication lag. The fix is to warm
   the cache on create, which the code already does.
3. **Sharding (theory, plus a lab if you're curious):** shard `urls` on
   `{ shortCode: "hashed" }`. Lookups are always by code, so a hashed key spreads
   writes evenly and routes each read to one shard.
4. **Link expiry:** add an `expiresAt` field with a TTL index
   `{ expiresAt: 1 }, { expireAfterSeconds: 0 }`. Delete the Redis key too, or
   cap the cache TTL at `expiresAt`.
5. Run `explain("executionStats")` on every query and confirm `IXSCAN`, never
   `COLLSCAN`.

---

## Phase 7: Resilience and abuse protection

**Concepts:** rate-limiting algorithms (fixed window, sliding window, token
bucket), atomicity with Lua, timeouts, retries with exponential backoff and
jitter, circuit breakers, bulkheads, graceful degradation.

**Do:**
1. **Per-IP token bucket in one atomic Lua script.** Use it for `POST /shorten`
   (strict, e.g. 10/min) and a loose limit on redirects (e.g. 300/min per IP).
   Remove the per-code limit.
   ```lua
   -- KEYS[1]=bucket key  ARGV: capacity, refill_per_sec, now_ms
   local b = redis.call("HMGET", KEYS[1], "tokens", "ts")
   local cap, rate, now = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
   local tokens = tonumber(b[1]) or cap
   local ts     = tonumber(b[2]) or now
   tokens = math.min(cap, tokens + (now - ts) / 1000 * rate)
   local allowed = tokens >= 1
   if allowed then tokens = tokens - 1 end
   redis.call("HSET", KEYS[1], "tokens", tokens, "ts", now)
   redis.call("PEXPIRE", KEYS[1], math.ceil(cap / rate * 1000))
   return allowed and 1 or 0
   ```
   Return `429` with a `Retry-After` header. Also set coarse limits at the
   gateway with Nginx `limit_req`.
2. **Timeouts everywhere:** Redis `socket.connectTimeout` and command timeouts,
   Mongo `serverSelectionTimeoutMS`, and HTTP client timeouts.
3. **Circuit breaker** (the `opossum` library) around Mongo calls in the redirect
   path. When it's open, serve from cache only and fail fast.
4. **Graceful degradation:** if Redis is down, read from Mongo and skip analytics.
   If the stream is down, buffer up to N events in memory, then drop them and
   count the drops. **Redirects always win over analytics.**
5. **URL safety:** validate with `new URL()`, block `javascript:` and private-IP
   targets, and optionally check links against Google Safe Browsing.

---

## Phase 8: Observability

**Concepts:** the three pillars (metrics, logs, traces), RED metrics (Rate,
Errors, Duration), histograms and percentiles, SLIs and SLOs, distributed
tracing and context propagation.

**Do:**
1. Use `prom-client` to expose `GET /metrics`:
   - `http_request_duration_seconds` (histogram, labeled by route and status)
   - `cache_requests_total{result="hit|miss|negative"}`
   - `click_stream_lag` (pending messages in the consumer group, from `XPENDING`
     or Kafka consumer lag)
   - `events_dropped_total`
2. Run Prometheus and Grafana in Compose. Build a dashboard showing p50/p95/p99
   redirect latency, hit ratio, stream lag, and error rate.
3. Use OpenTelemetry auto-instrumentation (`@opentelemetry/auto-instrumentations-node`)
   with Jaeger, so you can follow one request from the gateway through the
   service to Redis and Mongo.
4. Define SLOs, for example: 99.9% of redirects succeed, p99 under 50ms, and
   analytics are no more than 60s behind.

---

## Phase 9: Load testing and capacity planning

**Concepts:** load vs. stress vs. soak testing, latency under load, finding the
bottleneck, Little's Law.

```js
// k6 script: redirect.js   (run with: k6 run redirect.js)
import http from "k6/http";
export const options = {
  scenarios: { ramp: { executor: "ramping-arrival-rate", startRate: 100,
    timeUnit: "1s", preAllocatedVUs: 500,
    stages: [{ target: 5000, duration: "2m" }, { target: 5000, duration: "3m" }] } },
  thresholds: { http_req_duration: ["p(99)<50"], http_req_failed: ["rate<0.001"] },
};
const codes = JSON.parse(open("./codes.json"));   // pre-created, Zipf-ish distribution
export default () => http.get(`http://localhost/${codes[Math.floor(Math.random()**3 * codes.length)]}`,
  { redirects: 0 });
```

Run the test after each phase and record the results in a table: phase, max
RPS, p99, and bottleneck. That table shows how much each phase actually helped.

---

## Phase 10: Kubernetes and the edge (final stretch)

**Concepts:** Deployments, Services, ConfigMaps and Secrets, liveness and
readiness probes, the Horizontal Pod Autoscaler, Ingress, CDN caching,
301 vs. 302 redirects.

- Deploy to a local cluster (`kind` or `minikube`) with one Deployment per
  service, and an HPA on `redirect-service` that targets 60% CPU.
- Point `livenessProbe` at `/healthz` and `readinessProbe` at `/readyz`. These
  endpoints come from Phase 0.
- Analytics workers should scale on stream lag, not CPU. Use KEDA for this.
- **CDN caching:** a `301` (permanent) redirect can be cached by browsers and
  CDNs, which is fastest, but you lose click tracking and can't change the
  destination. A `302` with `Cache-Control: private, max-age=0` keeps analytics
  accurate. Many shorteners use `302` for this reason. Write down which one you
  chose and why.

---

## 4. Suggested repo layout after the refactor

```
urlshortener/
├── docker-compose.yml
├── gateway/nginx.conf
├── infra/ (prometheus.yml, grafana/, k8s/)
├── loadtest/redirect.js
├── packages/common/         # shared: logger, redis client, metrics, config, graceful shutdown
├── services/
│   ├── url-service/         # POST /shorten  (write path, ID allocator)
│   ├── redirect-service/    # GET /:code     (read path, L1+L2 cache, emits events)
│   ├── analytics-worker/    # consumer group → bulkWrite + leaderboards
│   └── analytics-api/       # GET /analytics/*
└── frontend/
```

## 5. Learning checklist

| Phase | Core concept | Skill to practise | Est. effort |
|-------|--------------|-------------------|-------------|
| 0 | Containers, 12-factor | Docker, Compose, graceful shutdown | 1–2 days |
| 1 | Horizontal scaling | Nginx, load balancing, stateless design | 1 day |
| 2 | Distributed IDs | base62, range allocation, race conditions | 1 day |
| 3 | Caching patterns | negative cache, stampede, L1/L2, pipelining | 2 days |
| 4 | Event streaming | Redis Streams → Kafka, consumer groups, at-least-once | 3–4 days |
| 5 | Analytics modeling | pre-aggregation, bulkWrite, sorted sets | 2 days |
| 6 | DB scaling | replica sets, read preference, sharding | 2 days |
| 7 | Resilience | token bucket (Lua), circuit breaker, degradation | 2 days |
| 8 | Observability | Prometheus, Grafana, OpenTelemetry | 2 days |
| 9 | Load testing | k6, bottleneck analysis | 1 day + after every phase |
| 10 | Orchestration | Kubernetes, HPA, KEDA, CDN | 3+ days |

**Interview angle:** after Phases 0–5 and 9 you can explain the whole "design a
URL shortener" interview question with numbers you measured yourself.
