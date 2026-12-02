# Backend walkthrough: every file, in the order to read it

The backend is about **1,200 lines** in 30 small files. This guide goes through
them in the order that makes the most sense to a beginner:

1. **The big picture**: what runs and how the pieces connect
2. **The folder map**: where each file lives
3. **Every file, in reading order**: what it does, the important lines, and who uses it
4. **Code flows**: following real requests through the files, function by function
5. **What was tested**, and what broke during testing

> How to read it: open each file next to this guide. The files have plenty of
> comments, so this guide tells you *why* each file exists and *what to look for*.

---

## 1. The big picture

```
                       ┌────────────────────────────── docker-compose.yml starts all of this ───────────────────────────┐
 Browser / React app   │                                                                                                 │
        │              │   gateway (Nginx)  backend/gateway/nginx.conf                                                   │
        ▼              │      │                                                                                          │
  localhost:8080 ──────┼──────┤ POST /shorten ─────► url-service ×2 ─────────► Mongo "links"   (Url)                    │
                       │      │                       │  └─ Redis: id counter, cache, stream:links ──┐                   │
                       │      │                                                                      │                   │
                       │      │ GET /:code ────────► redirect-service ×3 ──► own memory → Redis → Mongo "links"         │
                       │      │                       └─ Redis: stream:clicks ───────────────────────┤                   │
                       │      │                                                                      ▼                   │
                       │      │                                                     analytics-worker ×2 ──► Mongo "analytics"
                       │      │                                                       (ClickBucket, LinkInfo) + Redis top:{day}
                       │      │ GET /analytics/* ──► analytics-api ×1 ──────────────► reads Mongo "analytics" + Redis top:{day}
                       └─────────────────────────────────────────────────────────────────────────────────────────────────┘
```

**Important idea: one codebase, four programs.** All four services live in one
`backend/` folder, share one `package.json`, and build into **one Docker image**.
Each container runs a different entry file:

| Container | Runs | Database |
|-----------|------|----------|
| url-service | `src/services/url-service/index.js` | `links` |
| redirect-service | `src/services/redirect-service/index.js` | `links` |
| analytics-worker | `src/services/analytics-worker/index.js` | `analytics` |
| analytics-api | `src/services/analytics-api/index.js` | `analytics` |

They are still separate services: separate processes, scaled separately, with
separate databases, and they **never call each other**. They only communicate
through Redis Streams. Sharing one codebase just means the shared helpers aren't
copied four times. Big companies call this a *monorepo*.

---

## 2. The folder map

```
urlshortener/
├── docker-compose.yml            ← starts EVERYTHING (read 3rd)
├── backend/
│   ├── package.json              ← dependencies + "npm run url-service" etc.
│   ├── Dockerfile                ← how the one image is built
│   ├── .env.example              ← settings, for running without Docker
│   ├── gateway/nginx.conf        ← the front door: routing + load balancing (read 4th)
│   ├── monitoring/prometheus.yml ← optional metrics collection
│   │
│   ├── src/
│   │   ├── shared/               ← building blocks EVERY service uses (read 5th)
│   │   │   ├── config.js           settings from environment variables
│   │   │   ├── keys.js             every Redis key and stream name
│   │   │   ├── logger.js           JSON logs + request IDs
│   │   │   ├── redis.js            connect to Redis
│   │   │   ├── mongo.js            connect to MongoDB
│   │   │   ├── metrics.js          Prometheus numbers
│   │   │   ├── server.js           Express app + health checks + graceful shutdown
│   │   │   ├── shortCode.js        what a valid short code looks like
│   │   │   ├── rateLimit.js        token bucket (Lua, in Redis)
│   │   │   └── circuitBreaker.js   stop calling a failing database
│   │   │
│   │   ├── models/               ← MongoDB document shapes (read 6th)
│   │   │   ├── Url.js              links db: code → original URL
│   │   │   ├── ClickBucket.js      analytics db: clicks per link per hour
│   │   │   └── LinkInfo.js         analytics db: its own copy of link details
│   │   │
│   │   └── services/             ← the four programs (read 7th–10th)
│   │       ├── url-service/        index · validation · idGenerator · shortenController
│   │       ├── redirect-service/   index · redirectController · linkLookup · clickPublisher
│   │       ├── analytics-worker/   index · streamConsumer · messages · countClicks · saveClicks · saveLinks
│   │       └── analytics-api/      index · statsController · dateRanges
│   │
│   ├── test/logic.test.js        ← unit tests (npm test)
│   ├── scripts/smoke-test.mjs    ← end-to-end test through the gateway
│   └── loadtest/redirect.js      ← k6 load test
└── frontend/                     ← React app; now points at the gateway (:8080)
```

---

## 3. Every file, in reading order

### Step 1: `backend/package.json`

- `"type": "module"` means we use `import`/`export` instead of `require`.
- `dependencies`: `express` (web server), `mongoose` (MongoDB), `redis` (Redis
  client), `lru-cache` (in-memory cache), `sqids` (short codes), `pino` (logs),
  `prom-client` (metrics), `cors`.
- `scripts`: `npm run redirect-service` starts one service without Docker.
  `--env-file-if-exists=.env` loads `.env` when it exists. `npm test` runs the
  unit tests.

### Step 2: `backend/Dockerfile`

It builds **one image** for all four services:
`COPY package.json → npm install → COPY src`. Dependencies are copied and
installed *before* the code, so Docker caches that slow step. After a code
change, rebuilding takes seconds. `USER node` means the container doesn't run
as root.

### Step 3: `docker-compose.yml` (repo root)

This file describes the whole system. Read it top to bottom:

- `x-node-service: &node-service` is a **YAML anchor**: settings written once and
  reused by each service with `<<: *node-service`. It holds the image, the
  `depends_on` rule (wait until Mongo and Redis are *healthy*), and the
  `healthcheck` (calls `/readyz`).
- `mongo` and `redis` are the data stores, each with a healthcheck. Redis is
  started with `allkeys-lfu`: when memory is full, it evicts the links clicked
  least often.
- The four services use the **same image** with a different `command`, and a
  different `MONGO_URI`: `/links` or `/analytics`. That's *database per
  service*.
- `deploy: { replicas: 3 }` runs 3 copies of redirect-service. Change the
  number to scale.
- `gateway` starts only after the services are healthy, and maps your port
  `8080` to Nginx's port `80`.
- `prometheus` sits under `profiles: [monitoring]`, so it only starts with
  `--profile monitoring`.

### Step 4: `backend/gateway/nginx.conf`

This is the front door. Three things to understand:

1. **Routing**: `location = /shorten` goes to url-service,
   `location /analytics/` to analytics-api, and `location /` (everything else)
   to redirect-service. Nginx always picks the most specific match.
2. **Load balancing**: `upstream redirect_service { least_conn; server redirect-service:8000 resolve; }`.
   Docker's DNS returns the IP of every copy, and `least_conn` sends each request
   to the least busy one.
3. **`resolver 127.0.0.11 valid=5s` and `resolve`**: containers get *new* IPs
   when they restart. Without these lines, Nginx keeps using the IPs it looked
   up at startup. We hit exactly this bug in testing; see section 5.

It also passes on the real client IP (`X-Forwarded-For`), adds a request ID
(`X-Request-Id`), and applies a coarse limit of 100 requests per second per IP
(`limit_req`).

### Step 5: `src/shared/` (the building blocks)

Read these in this order. Each one is small.

| File | What it does | Look for |
|------|--------------|----------|
| `config.js` | Reads every setting from environment variables, with sensible defaults | Nothing is hard-coded. The same code runs locally, in Docker and in the cloud. |
| `keys.js` | Names every Redis key and stream in one place | `url:{code}`, `url:id:counter`, `rl:{route}:{ip}`, `top:{day}`, `stream:clicks`, `stream:links`. Open this whenever you wonder "what's in Redis?" |
| `logger.js` | `pino` JSON logger + `requestLogger` middleware | One line per request with `reqId`, `status` and `ms`. Health-check noise is skipped. |
| `redis.js` | `connectRedis(name)` | `disableOfflineQueue: true`: while Redis is down, commands **fail immediately** instead of waiting. That's what lets the fallbacks run (section 5). |
| `mongo.js` | `connectMongo()`, `isMongoReady()` | `serverSelectionTimeoutMS: 5000`: fail fast if MongoDB can't be found. |
| `metrics.js` | Prometheus counters and histograms | `httpDuration` (latency → p99) and `linkLookups{source}` (how often each cache layer answers). |
| `server.js` | `createApp`, `addErrorHandlers`, `startServer`. **Every service is built from this.** | `trust proxy` (real client IP behind Nginx), `/healthz`, `/readyz`, `/metrics`, the error handler, and **graceful shutdown** on SIGTERM. |
| `shortCode.js` | The rule for valid codes: `^[A-Za-z0-9_-]{3,30}$` + reserved words | Used both when creating and when redirecting. |
| `rateLimit.js` | **Token bucket**, as a Lua script that Redis runs atomically | The Lua script refills tokens based on elapsed time, takes 1 token, or refuses. The middleware returns 429 with `Retry-After`. If Redis is down it **fails open**. |
| `circuitBreaker.js` | `CircuitBreaker` class: CLOSED → OPEN → HALF_OPEN | `call(fn)`: while OPEN it throws immediately, and `withTimeout` counts slow calls as failures. The unit tests show each state. |

### Step 6: `src/models/` (the shape of the data)

| File | Database | Document | Why |
|------|----------|----------|-----|
| `Url.js` | links | `{ shortCode, originalUrl, createdAt }` | `unique: true` on shortCode **is** the duplicate protection. No "check first" query is needed. |
| `ClickBucket.js` | analytics | `{ shortCode, hour, clicks }` | **Time buckets**: one row per link per hour. Unique index on `(shortCode, hour)`. |
| `LinkInfo.js` | analytics | `{ shortCode, originalUrl, createdAt }` | Analytics' **own copy** of link details, filled from `stream:links`, because it's not allowed to read the links database. |

Notice what's missing compared with your old code: there's **no `visitCount` on
`Url`**. Clicks belong to analytics.

### Step 7: `src/services/url-service/` (creating links)

Read `index.js` first. It's the "table of contents" for the service:

```js
await connectMongo();                                   // links db
const redis = await connectRedis();
const idGenerator = createIdGenerator(redis, config.idBlockSize);
const app = createApp({ isReady: ... });
app.post("/shorten", rateLimit(redis, "shorten", 20), createShortenHandler({ redis, idGenerator }));
startServer(app, { onShutdown: ... });
```

Every `index.js` in this project has this same shape: **connect → build
helpers → createApp → add routes → startServer**. Once you've read one, you can
read them all.

Then read these:

- **`validation.js`**: `checkOriginalUrl` (uses `new URL()`, allows only
  http/https, max 2048 characters) and `checkCustomCode`. These are pure
  functions, so they're unit-tested.
- **`idGenerator.js`**: `createIdGenerator` returns `{ nextCode() }`.
  - `reserveBlock()` calls `INCRBY url:id:counter 1000`. Redis does this
    atomically, so each copy gets a different block of 1000 numbers.
  - `nextNumber()` hands numbers out from memory. Look at the `refill ??= ...`
    line: if 10 requests arrive while a new block is being fetched, they all
    wait for the same fetch.
  - `sqids.encode([n])` turns 1125 into a code like `"UkLWZg"`: short, and not
    guessable.
- **`shortenController.js`**: the request handler. Read it as 4 numbered steps:
  1. validate → 400
  2. save: a custom code uses `Url.create`, and duplicate-key error **11000**
     returns 409. A generated code goes through `saveWithGeneratedCode`, which
     retries with the next number in the rare case a custom code already took it.
  3. **warm the cache**: `SETEX url:{code}`. It's wrapped in try/catch because
     the link is already saved.
  4. `announceNewLink` → `XADD stream:links`, so analytics learns the link exists.

### Step 8: `src/services/redirect-service/` (opening links, the hot path)

- **`index.js`**: same shape as above. The route is `GET /:code` with a loose
  rate limit.
- **`redirectController.js`**: short and readable:
  1. reject a badly formatted code → 404 (no cache or database touched)
  2. `linkLookup.find(code)`. If it throws → **503**.
  3. `null` → 404
  4. `clickPublisher.publish(code)`, **not awaited**
  5. `302` redirect with `Cache-Control: private, max-age=0`
- **`linkLookup.js`**: **the most important file in the project.** Read `find()`
  slowly:
  1. **L1**: `localCache.get(code)` (an LRU in this process, 10k entries, 30 s)
  2. **L2**: `readFromRedis(code)`. If the value is `__not_found__`, return null
     (**negative cache**). If Redis errors, it returns null and we carry on.
  3. **Database**: `readFromDatabase(code)`, which has two protections:
     - `dbReadsInProgress` Map = **request coalescing** (1,000 identical misses
       → 1 query)
     - `dbBreaker.call(...)` = **circuit breaker** (5 failures → stop for 30 s)
  4. Fill both caches. The Redis TTL is `1 day + random(0–60 min)` (**TTL
     jitter**).
  5. `linkLookups.inc({ source })` records which layer answered (in metrics).
- **`clickPublisher.js`**: `XADD stream:clicks * shortCode … ts …` with
  `MAXLEN ~1,000,000`, and a `.catch` so a failure can never crash the process.

### Step 9: `src/services/analytics-worker/` (counting in the background)

- **`index.js`**: connects to the **analytics** database, then opens **three
  Redis connections**: one normal one, and one for each stream reader (a
  blocking `XREADGROUP` occupies its connection). It creates two consumers, one
  per stream, and runs `rescueStuckMessages` every 30 s. It also starts a small
  HTTP server, only for health checks and metrics.
- **`streamConsumer.js`**: **the reliability engine.** Generic: it doesn't know
  about clicks or links.
  - `createGroupIfMissing`: `XGROUP CREATE … MKSTREAM`, ignoring `BUSYGROUP`
    (the group already exists).
  - `loop()`: `XREADGROUP … COUNT 500 BLOCK 2000` → `processMessages`. If the
    batch throws, it **doesn't ack**, logs, and waits 1 s.
  - `processMessages`: `parse` each message. Broken ones go to
    `stream:dead-letters`. Then `handleBatch(valid)`, **then** `XACK`. The order
    is the whole point: acknowledge only after the work succeeded.
  - `rescueStuckMessages`: `XAUTOCLAIM … 60000` takes over messages that another
    worker took over 60 s ago and never acknowledged.
- **`messages.js`**: `parseClick` and `parseLink` turn string fields into clean
  objects, or return `null` if a message is broken.
- **`countClicks.js`**: pure function: 500 clicks become `hourly[]` and
  `daily[]` totals. Unit-tested.
- **`saveClicks.js`**: one `ClickBucket.bulkWrite` (upsert + `$inc`), then one
  Redis `multi()` with `ZINCRBY top:{day}` + `EXPIRE 40 days`.
- **`saveLinks.js`**: `LinkInfo.bulkWrite` with `$setOnInsert`, so handling the
  same event twice changes nothing (it's **idempotent**).

### Step 10: `src/services/analytics-api/` (stats for the dashboard)

- **`index.js`**: two routes. It's read-only and never writes anything.
- **`dateRanges.js`**: `daysInRange("week")` returns
  `["2026-11-23", …, "2026-11-29"]`, in UTC. Pure and unit-tested.
- **`statsController.js`**:
  - `getLinkStats`: **3 queries in parallel** with `Promise.all`: LinkInfo, the
    total (`$sum`), and the last 24 hourly buckets. Returns the same
    `{ analytics: {...} }` shape your React app already expects, plus
    `last24Hours`.
  - `createTopLinksHandler`: for `today` it reads `top:{day}` directly. For
    `week` or `month` it runs `ZUNIONSTORE` over the daily sets into
    `top:cache:...`, keeps the result 30 s, and reads it with
    `ZRANGE … REV WITHSCORES`. Then it adds link details from `LinkInfo` with
    one `$in` query.

### Step 11: tests and tools

- `test/logic.test.js`: 7 unit tests (validation, countClicks, message parsing,
  date ranges, circuit breaker). `npm test`.
- `scripts/smoke-test.mjs`: 12 end-to-end checks through the gateway.
- `loadtest/redirect.js`: k6. Creates 50 links, then clicks them with
  "popular links get more clicks" traffic.

### Frontend changes (3 small edits)

- `frontend/src/api.js`: one API client for everything (the old `api1.js` is merged into it); the default URL is now
  `http://localhost:8080` (the gateway).
- `frontend/src/components/UrlForm.jsx`: shows `res.data.shortUrl` from the
  backend instead of building the URL itself.

---

## 4. Code flows: requests followed through the files

### Flow A: creating a link (`POST /shorten`)

```
React UrlForm.jsx  api.post("/shorten", { originalUrl })
  │
  ▼ nginx.conf               location = /shorten → upstream url_service (one of 2 copies)
  ▼ shared/server.js         trust proxy → cors → express.json → requestLogger → metricsMiddleware
  ▼ shared/rateLimit.js      EVAL token-bucket on rl:shorten:<ip>      → 429 if empty
  ▼ url-service/shortenController.js  shorten()
      ├─ validation.js        checkOriginalUrl / checkCustomCode       → 400 if bad
      ├─ idGenerator.js       nextCode() → (INCRBY url:id:counter 1000 when the block runs out) → sqids
      ├─ models/Url.js        Url.create({ shortCode, originalUrl })   → 409 on error 11000
      ├─ Redis                SETEX url:<code> 86400 <originalUrl>     (cache warm-up)
      └─ Redis                XADD stream:links * shortCode … originalUrl … createdAt …
  ◄── 201 { shortUrl: "http://localhost:8080/UkLWZg", shortCode, originalUrl }

  …a moment later, in analytics-worker:
  streamConsumer.js (links)  XREADGROUP → messages.js parseLink → saveLinks.js LinkInfo.bulkWrite → XACK
```

### Flow B: opening a link (`GET /UkLWZg`)

```
Browser
  ▼ nginx.conf                    location / → upstream redirect_service (least_conn picks 1 of 3)
  ▼ shared/server.js              middlewares
  ▼ shared/rateLimit.js           rl:redirect:<ip>
  ▼ redirect-service/redirectController.js  redirect()
      ├─ shortCode.js             isValidCodeFormat → 404 for junk
      ├─ linkLookup.js find()
      │     1. localCache.get                         hit? → done   (~0.001 ms)
      │     2. GET url:UkLWZg                         hit? → also save in L1 → done   (~0.5 ms)
      │        "__not_found__"?                       → null → 404
      │     3. readFromDatabase (coalesced + circuit breaker, 1 s timeout)
      │          Url.findOne(...)  none? → SETEX url:<code> 60 "__not_found__" → 404
      │     4. SETEX url:<code> (1 day + jitter); localCache.set
      ├─ clickPublisher.js        XADD stream:clicks * shortCode UkLWZg ts 1764…   (NOT awaited)
      └─ res.redirect(302, originalUrl)
```

### Flow C: counting clicks (inside analytics-worker)

```
streamConsumer.js loop()
  XREADGROUP GROUP analytics worker-<host>-<pid> COUNT 500 BLOCK 2000 STREAMS stream:clicks >
  ▼ processMessages(messages)
      ├─ messages.js parseClick           broken → XADD stream:dead-letters
      ├─ saveClicks.js
      │     countClicks.js                500 clicks → [{UkLWZg, 14:00, 312}, …] + [{2026-11-30, UkLWZg, 312}, …]
      │     ClickBucket.bulkWrite         updateOne {shortCode, hour} $inc clicks, upsert
      │     Redis multi                   ZINCRBY top:2026-11-30 312 UkLWZg ; EXPIRE …
      └─ XACK stream:clicks analytics <ids>        ← only after both writes succeeded

every 30 s: rescueStuckMessages()  XAUTOCLAIM … 60000 0-0 → processMessages(the rescued ones)
```

### Flow D: the dashboard

```
React TopToday.jsx  api.get("/analytics/top/today")
  ▼ nginx.conf  location /analytics/ → analytics-api
  ▼ statsController.js getTopLinks
      dateRanges.js daysInRange("today") → ["2026-11-30"]
      ZRANGE top:2026-11-30 0 9 REV WITHSCORES   (week/month: ZUNIONSTORE into top:cache:… first)
      LinkInfo.find({ shortCode: { $in: [...] } })
  ◄── { topUrls: [{ shortCode, visitCount, originalUrl, createdAt }, …] }

React Analytics.jsx  api.get("/analytics/UkLWZg")
  ▼ statsController.js getLinkStats → Promise.all(LinkInfo.findOne, ClickBucket $sum, last 24 buckets)
```

### Flow E: shutting down (`docker compose stop` or a deploy)

```
SIGTERM → server.js shutdown()
  server.close()        stop accepting requests, finish the ones in progress
  onShutdown()          (worker: stop the consumer loops and let the current batch finish)
                        close Redis, close MongoDB
  exit(0)               (or exit(1) after 10 s if something hangs)
```

---

## 5. What was tested (in Docker, 11 containers)

| Test | Result |
|------|--------|
| Unit tests (`npm test`) | 7/7 pass |
| Smoke test through the gateway | 12/12 checks pass (create, 302, 409, 400s, 404, click counts, top today/week/month) |
| Load spread over 3 redirect copies | 60 clicks → 19 / 19 / 22 requests |
| Cache layers | 59 of 60 repeat clicks answered from each copy's own memory |
| Rate limit | 20 creates allowed, then 429. A faked `X-Forwarded-For` header doesn't get around it. A real second IP has its own bucket. |
| **Redis stopped** | Links still open (302 in 2–20 ms, from L1/MongoDB). Creating returns a clear 503. Everything recovers automatically when Redis returns. |
| **MongoDB stopped** | Cached links still open (~5 ms). Uncached ones return 503 after 1 s, then the breaker **opens** on all 3 copies and replies take ~4 ms. |
| **Worker crash** (messages taken, never acked) | Rescued after ~65 s. All 10 clicks counted, 0 left pending. |
| Graceful shutdown | Logs show "shutting down gracefully" → "bye" |
| Load test (k6, 100 virtual users) | ~1,770 redirects/s, **0 errors** in 62,788 requests, 99.5% answered from L1. Latency missed the p99 < 50 ms target, because k6 and all 11 containers shared 4 CPUs in the test machine. |
| React frontend | Creating a link, the Top 10, and per-link analytics all work against the gateway. |

**Two real bugs were found by these tests, and fixed.** Both make good lessons:

1. **Redirects hung while Redis was down.** The Redis client *queues* commands
   while disconnected and waits for Redis to come back, so the fallbacks never
   ran. Fix: `disableOfflineQueue: true` in `shared/redis.js`.
   *Lesson: a fallback only works if the failing call fails **fast**.*
2. **After containers restarted, `POST /shorten` returned 404.** Nginx had
   looked up the service IPs only once, at startup. The restarted containers had
   new IPs, and an old url-service IP now belonged to a redirect-service copy.
   Fix: `resolver` + `resolve` in `nginx.conf`.
   *Lesson: in container systems, addresses change. Always look services up by
   name, and look them up again regularly.*

---

## 6. What to try next (to learn by changing things)

1. Change `replicas` in `docker-compose.yml`, run `docker compose up -d`, and
   watch the logs to see the traffic spread.
2. Set `LOCAL_CACHE_SIZE: 0` on redirect-service and compare the `link_lookups_total`
   metric before and after.
3. Run `docker compose stop analytics-worker`, click some links, then
   `docker compose start analytics-worker`, and watch the counts catch up.
4. In `redis-cli`, run `XINFO GROUPS stream:clicks` and `ZRANGE top:<today> 0 -1 WITHSCORES`.
5. Next steps from the design: a MongoDB replica set
   (`SCALABLE_DESIGN.md` phase 6), OpenTelemetry tracing (phase 8), Kafka
   (phase 4B).
