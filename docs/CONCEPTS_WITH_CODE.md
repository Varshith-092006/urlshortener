# Every concept, explained with code

This guide covers every term in the ScaleURL design, in the order a request meets
them. Each concept has the same four parts:

- **What it is**: one plain sentence.
- **Everyday example**: a real-life comparison.
- **Where it sits in our flow**: which step uses it.
- **Code**: a small Node.js example that matches your project (Express 5,
  `redis` v5, `mongoose`), followed by what to notice in it.

The same example runs all the way through: the long URL
`https://example.com/blog/my-first-post` gets the short code `aB3`.

> Tip: don't read it all at once. Read one part, type the code into your
> project, run it, and move on only when it works.

---

## Contents

**Part A: Running many copies**
1. Service (microservice)
2. Instance / copy
3. Stateless
4. Docker and Docker Compose
5. Load balancer (Nginx)
6. Health check
7. Graceful shutdown

**Part B: Creating a link (Flow 1)**

8. Rate limiting (token bucket)
9. Race condition and unique index
10. Counter and ID blocks (`INCRBY`)
11. Base62

**Part C: Opening a link (Flow 2)**

12. Cache, hit and miss, cache-aside
13. TTL and TTL jitter
14. L1 in-memory cache (LRU)
15. Negative caching
16. Cache stampede and request coalescing
17. Pipelining
18. Redirect: 301 vs 302

**Part D: Counting clicks (Flow 3)**

19. Queue vs stream
20. Producer (`XADD`)
21. Consumer group, `XREADGROUP` and ACK
22. Recovering lost messages (`XAUTOCLAIM`) and the dead-letter queue
23. Batching, `bulkWrite` and upsert
24. Time buckets
25. Sorted set (leaderboard)
26. Database per service

**Part E: Databases at scale**

27. Replica set (primary and secondary)
28. Read preference and replication lag
29. Sharding
30. TTL index (links that expire)

**Part F: When things break**

31. Timeouts
32. Retries with backoff
33. Circuit breaker

**Part G: Seeing inside the system**

34. Logs (structured, with request ID)
35. Metrics, latency and p99
36. Tracing
37. Load testing (k6)

**Part H: Next level**

38. Kafka (topic, partition, offset)
39. Kubernetes and autoscaling

**Putting it all together**: the full redirect handler and the full worker.

---

# Part A: Running many copies

## 1. Service (microservice)

**What it is:** a small, separate program that does one job and talks to other
programs over HTTP.

**Everyday example:** in a restaurant, the cashier, the cook and the cleaner each
have one job. If the kitchen is busy, you hire another cook, not another cashier.

**Where it sits in our flow:** we have four services: `redirect-service`
(opens links), `url-service` (creates links), `analytics-worker` (counts clicks)
and `analytics-api` (shows stats).

**Code:** a service is just an Express app with a few routes.
```js
// services/url-service/src/index.js
import express from "express";
const app = express();
app.use(express.json());

app.post("/shorten", async (req, res) => { /* create a link */ });

app.listen(process.env.PORT || 8000);
```
**What to notice:** each service has its own `package.json`, runs on its own,
and can be restarted or copied without touching the others.

---

## 2. Instance / copy

**What it is:** the same service running more than once at the same time.

**Everyday example:** three cashiers doing the same job at three checkouts.

**Where it sits in our flow:** we run, say, 20 copies of `redirect-service`
because opening links is 99% of all traffic.

**Code:** you don't change your code at all. You just start it several times:
```bash
PORT=8001 node src/index.js &
PORT=8002 node src/index.js &
PORT=8003 node src/index.js &
```
With Docker Compose (see 4) it's a single flag: `--scale redirect-service=3`.

---

## 3. Stateless

**What it is:** a service that keeps no important data in its own memory, so any
copy can answer any request.

**Everyday example:** any cashier can serve you, because the prices are in the
shared system, not in one cashier's head.

**Where it sits in our flow:** this is what makes copies possible. Links live in
MongoDB and Redis, never only in one copy's memory.

**Code:**
```js
// ❌ STATEFUL: each copy has its own counter, so copies will give out the same number
let counter = 0;
app.post("/shorten", (req, res) => { counter++; /* ... */ });

// ✅ STATELESS: the counter lives in Redis, which every copy shares
app.post("/shorten", async (req, res) => {
  const id = await redis.incr("url:id:counter");
  /* ... */
});
```
**What to notice:** our L1 cache (14) *is* stored in a copy's memory, but that's
fine. It's only a copy of data that also lives elsewhere, so losing it loses
nothing.

---

## 4. Docker and Docker Compose

**What it is:** Docker packs a service and everything it needs into an
**image**. Docker Compose starts many containers together with one command.

**Everyday example:** a lunchbox. Everything the meal needs is inside, and it
works in any office.

**Where it sits in our flow:** it's how we run Redis, MongoDB, Nginx and every
service on your laptop exactly as they would run on a server.

**Code:**
```dockerfile
# services/redirect-service/Dockerfile
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
CMD ["node", "src/index.js"]
```
```yaml
# docker-compose.yml (at the repo root)
services:
  mongo:
    image: mongo:7
  redis:
    image: redis:7
    command: ["redis-server", "--maxmemory", "256mb", "--maxmemory-policy", "allkeys-lfu"]

  redirect-service:
    build: ./services/redirect-service
    environment:
      MONGO_URI: mongodb://mongo:27017/scaleurl   # "mongo" = the service name above
      REDIS_URL: redis://redis:6379
    depends_on: [mongo, redis]

  url-service:
    build: ./services/url-service
    environment:
      MONGO_URI: mongodb://mongo:27017/scaleurl
      REDIS_URL: redis://redis:6379

  gateway:
    image: nginx:1.27
    volumes: ["./gateway/nginx.conf:/etc/nginx/conf.d/default.conf:ro"]
    ports: ["80:80"]
    depends_on: [redirect-service, url-service]
```
```bash
docker compose up --build --scale redirect-service=3
```
**What to notice:** inside Compose, services find each other **by name**
(`mongo`, `redis`, `redirect-service`). You never hard-code IP addresses.

---

## 5. Load balancer (Nginx)

**What it is:** a program that sits in front of your copies and passes each
request to one of them.

**Everyday example:** the person at the supermarket entrance pointing you to the
shortest checkout line.

**Where it sits in our flow:** it's the first stop for every request. It also
chooses the *service* based on the URL path.

**Code:**
```nginx
# gateway/nginx.conf
resolver 127.0.0.11 valid=10s;                 # Docker's built-in DNS

upstream redirect_pool { least_conn; server redirect-service:8000; }
upstream url_pool      { server url-service:8000; }
upstream stats_pool    { server analytics-api:8002; }

server {
  listen 80;

  location /api/analytics/ { proxy_pass http://stats_pool/analytics/; }  # dashboard
  location /api/           { proxy_pass http://url_pool/; }              # create links
  location /               { proxy_pass http://redirect_pool; }          # open links
}
```
**What to notice:**
- `least_conn` sends each request to the copy with the fewest open requests.
  The default is round-robin: 1, 2, 3, 1, 2, 3…
- Nginx picks the **most specific** `location` first, so `/api/analytics/` wins
  over `/api/`, and `/api/` wins over `/`.
- When you scale to 3 copies, Docker's DNS returns all 3 addresses for
  `redirect-service`.

---

## 6. Health check

**What it is:** a URL that reports whether the service is OK, so the load
balancer (or Kubernetes) knows whether to send it traffic.

**Everyday example:** a cashier switching their checkout light off when they go
on break.

**Where it sits in our flow:** every service has two health endpoints.
- `/healthz` answers "is the process alive?"
- `/readyz` answers "can it do real work right now, with Mongo and Redis
  reachable?"

**Code:**
```js
app.get("/healthz", (req, res) => res.send("ok"));

app.get("/readyz", async (req, res) => {
  try {
    await redis.ping();                          // Redis answers?
    await mongoose.connection.db.admin().ping(); // Mongo answers?
    res.send("ready");
  } catch {
    res.status(503).send("not ready");           // 503 = don't send me traffic
  }
});
```

---

## 7. Graceful shutdown

**What it is:** when a copy is stopped, it finishes the requests it's already
working on before exiting.

**Everyday example:** a cashier closing their checkout finishes serving the
people already in line, but accepts nobody new.

**Where it sits in our flow:** used every time you deploy or scale down, so no
user gets an error halfway through a request.

**Code:**
```js
const server = app.listen(PORT);

process.on("SIGTERM", () => {             // Docker/Kubernetes send SIGTERM to stop you
  console.log("shutting down…");
  server.close(async () => {              // 1. stop accepting, wait for in-flight requests
    await redis.quit();                   // 2. close connections cleanly
    await mongoose.disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref(); // 3. give up after 10 s
});
```

---

# Part B: Creating a link (Flow 1)

## 8. Rate limiting (token bucket)

**What it is:** a cap on how many requests **one person** can make in a period
of time.

**Everyday example:** each person has a bucket of 10 tokens, and every request
costs 1 token. One token is added back every 6 seconds. With no tokens left, you
wait.

**Where it sits in our flow:** at the start of `/shorten` (strict, e.g. 10 per
minute) and on redirects (loose, e.g. 300 per minute).

**Why your current code is wrong:** it uses the key `rate:${code}`, so it limits
**a link**, not **a person**. One popular link gets blocked for everyone. The
key must be the person's IP: `rl:${req.ip}`.

**Why Lua:** the check-and-update has to happen in **one atomic step**.
Otherwise two copies can read "1 token left" at the same moment and both let a
request through. Redis runs a Lua script all at once, with nothing in between.

**Code:**
```js
// middleware/rateLimit.js
const TOKEN_BUCKET = `
local data   = redis.call("HMGET", KEYS[1], "tokens", "ts")
local cap    = tonumber(ARGV[1])        -- bucket size, e.g. 10
local rate   = tonumber(ARGV[2])        -- tokens added per second, e.g. 10/60
local now    = tonumber(ARGV[3])        -- current time in ms
local tokens = tonumber(data[1]) or cap -- new visitor starts with a full bucket
local ts     = tonumber(data[2]) or now

-- add back the tokens earned since the last request
tokens = math.min(cap, tokens + (now - ts) / 1000 * rate)

local allowed = 0
if tokens >= 1 then tokens = tokens - 1; allowed = 1 end

redis.call("HSET", KEYS[1], "tokens", tokens, "ts", now)
redis.call("PEXPIRE", KEYS[1], math.ceil(cap / rate * 1000)) -- clean up idle buckets
return allowed
`;

export const rateLimit = (redis, { capacity, perMinute }) => async (req, res, next) => {
  try {
    const allowed = await redis.eval(TOKEN_BUCKET, {
      keys: [`rl:${req.ip}`],
      arguments: [String(capacity), String(perMinute / 60), String(Date.now())],
    });
    if (allowed === 1) return next();
    res.set("Retry-After", "6").status(429).json({ error: "Too many requests" });
  } catch (err) {
    next(); // if Redis is down, let the request through ("fail open")
  }
};

// usage
app.post("/shorten", rateLimit(redis, { capacity: 10, perMinute: 10 }), shortenUrl);
```
**What to notice:** behind Nginx, `req.ip` is Nginx's IP, not the user's. Add
`app.set("trust proxy", 1)`, and in Nginx add
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`.

---

## 9. Race condition and unique index

**What it is:** a **race condition** happens when two things run at the same
time and the result depends on which finishes first. A **unique index** is a
database rule that refuses duplicate values.

**Everyday example:** two people check that a meeting room is free, and both
book it. The fix is a booking system that simply refuses a second booking.

**Where it sits in our flow:** saving a custom code, such as `my-blog`.

**Your current code has this bug:**
```js
// ❌ check, then insert: two copies can both pass the check
const existing = await Url.findOne({ shortCode });
if (existing) return res.status(409)...;
await Url.create({ originalUrl, shortCode });
```
Copy A checks (free), copy B checks (free), A saves, B saves. Now there are two
links with the same code.

**Code: let the database decide.**
```js
// model: unique: true creates a unique index in MongoDB
shortCode: { type: String, required: true, unique: true }

// controller: just insert, and handle the "duplicate" error
try {
  await Url.create({ originalUrl, shortCode });
} catch (err) {
  if (err.code === 11000) {                       // 11000 = duplicate key in MongoDB
    return res.status(409).json({ error: "Code already taken" });
  }
  throw err;
}
```
**What to notice:** the database checks and inserts in one step, so no other
request can sneak in between.

---

## 10. Counter and ID blocks (`INCRBY`)

**What it is:** every link gets a unique number from one shared counter. To
avoid calling Redis for every link, each copy grabs **1,000 numbers at once**.

**Everyday example:** each cashier takes a roll of 1,000 numbered tickets from
the office, instead of walking to the office for every customer.

**Where it sits in our flow:** step 4 of creating a link.

**Code:**
```js
// idAllocator.js
const BLOCK = 1000;
let next = 0;   // next number to hand out
let end = 0;    // first number we do NOT own

export async function nextId(redis) {
  if (next >= end) {
    // INCRBY is atomic: two copies can never get the same block
    end = await redis.incrBy("url:id:counter", BLOCK); // e.g. returns 2000
    next = end - BLOCK + 1;                            // so we own 1001..2000
    end = end + 1;
  }
  return next++;
}
```
Here's what three copies would get:
```
copy 1 → INCRBY → 1000  → owns 1–1000
copy 2 → INCRBY → 2000  → owns 1001–2000
copy 3 → INCRBY → 3000  → owns 2001–3000
copy 1 used all 1000   → INCRBY → 4000 → owns 3001–4000
```
**What to notice:** if a copy restarts, the rest of its block is never used.
That's fine, because we have trillions of numbers.

---

## 11. Base62

**What it is:** writing a number with 62 symbols (`0–9 a–z A–Z`) instead of 10,
so it's much shorter.

**Everyday example:** clocks use base 60 (60 seconds make a minute). Base62 is
the same idea with 62.

**Where it sits in our flow:** step 5 of creating a link, which turns the number
1125 into a short code.

**Code:**
```js
const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

export function toBase62(n) {
  let s = "";
  do {
    s = ALPHABET[n % 62] + s;   // last digit
    n = Math.floor(n / 62);     // move to the next digit
  } while (n > 0);
  return s;
}

toBase62(125);      // "21"   → 2×62 + 1 = 125
toBase62(1125);     // "i9"   → 18×62 + 9 = 1125  (i is the 18th symbol)
toBase62(1000000);  // "4c92"
```
**Hiding the order:** if codes go `1, 2, 3…`, anyone can guess the next link
and read other people's links. Use the `sqids` library to scramble them:
```js
import Sqids from "sqids";
const sqids = new Sqids({ minLength: 6 });
sqids.encode([1125]);   // a code like "x3Kd9p", always the same for 1125, but not guessable
```
**What to notice:** 7 base62 characters give 62⁷ ≈ 3.5 trillion codes.

---

# Part C: Opening a link (Flow 2)

## 12. Cache, hit and miss, cache-aside

**What it is:** a **cache** is a fast place to keep answers you'll need again.
A **hit** means the answer was there. A **miss** means you had to go to the slow
database. **Cache-aside** is the most common pattern: the code checks the cache
first, and on a miss it reads the database and then fills the cache.

**Everyday example:** a sticky note on your desk with the phone number you call
most, so you don't open the phone book every time.

**Where it sits in our flow:** step 4 of opening a link.

**Code:**
```js
async function findUrl(code) {
  // 1. check the cache
  const cached = await redis.get(`url:${code}`);
  if (cached) return cached;                         // HIT

  // 2. MISS → go to the database
  const doc = await Url.findOne({ shortCode: code }).lean();
  if (!doc) return null;

  // 3. save it in the cache for next time
  await redis.setEx(`url:${code}`, 86400, doc.originalUrl);
  return doc.originalUrl;
}
```
**What to notice:** keys use a prefix (`url:`) so different kinds of data
never clash (`url:aB3`, `rl:1.2.3.4`, `top:2026-11-30`).

---

## 13. TTL and TTL jitter

**What it is:** **TTL** ("time to live") is how long Redis keeps a key before
deleting it. **Jitter** adds a small random amount, so keys don't all expire at
the same moment.

**Everyday example:** milk with an expiry date. If every carton expired on the
same day, the shop would have to restock everything at once.

**Where it sits in our flow:** whenever we put a link in Redis.

**Code:**
```js
const DAY = 24 * 60 * 60;
const ttlWithJitter = () => DAY + Math.floor(Math.random() * 3600); // 24h + 0–60 min

await redis.setEx(`url:${code}`, ttlWithJitter(), originalUrl);
await redis.ttl(`url:${code}`);   // seconds left, e.g. 87012
```
**What to notice:** without jitter, if you load 1 million links into the cache
at startup, all 1 million expire at the same second and hit MongoDB together.

---

## 14. L1 in-memory cache (LRU)

**What it is:** a tiny cache **inside each copy's own memory**, checked even
before Redis. **LRU** ("least recently used") means that when it's full, it
throws out the item nobody has asked for in the longest time.

**Everyday example:** the note on your desk (L1) versus the team whiteboard
(Redis, L2). The desk is quicker, but it only holds a few things.

**Where it sits in our flow:** step 4a of opening a link.

**Code:**
```bash
npm install lru-cache
```
```js
import { LRUCache } from "lru-cache";

const l1 = new LRUCache({
  max: 10_000,      // keep at most 10k links
  ttl: 30_000,      // forget each one after 30 seconds
});

async function findUrl(code) {
  const local = l1.get(code);
  if (local) return local;                  // L1 HIT: about 0.001 ms

  const cached = await redis.get(`url:${code}`);
  if (cached) { l1.set(code, cached); return cached; }   // L2 HIT: about 0.5 ms

  // ... database, then fill both caches
}
```
**What to notice:** the short TTL (30 s) matters. If someone deletes a link,
copies may serve the old answer for up to 30 seconds. That's an acceptable
trade-off for this much speed.

---

## 15. Negative caching

**What it is:** also caching **"this doesn't exist"**, so repeated requests for
missing codes stop hitting the database.

**Everyday example:** writing "Bob doesn't work here" on the note, so you stop
searching the staff list every time someone asks for Bob.

**Where it sits in our flow:** step 4 of opening a link, when the code isn't
found.

**Code:**
```js
const NOT_FOUND = "__nf__";

async function findUrl(code) {
  const cached = await redis.get(`url:${code}`);
  if (cached === NOT_FOUND) return null;     // we already know it doesn't exist
  if (cached) return cached;

  const doc = await Url.findOne({ shortCode: code }).lean();
  if (!doc) {
    await redis.setEx(`url:${code}`, 60, NOT_FOUND);   // remember for 60 seconds only
    return null;
  }
  await redis.setEx(`url:${code}`, ttlWithJitter(), doc.originalUrl);
  return doc.originalUrl;
}
```
**What to notice:** keep the TTL short (60 s). If someone creates that code a
minute later, it starts working. In `/shorten` you can also run
`redis.del("url:" + code)` to clear any old "not found" entry immediately.

---

## 16. Cache stampede and request coalescing

**What it is:** a **stampede** happens when a popular cache entry expires and
1,000 requests miss at the same time, so all 1,000 query the database.
**Coalescing** means only the first request queries the database, and the
others wait for its answer.

**Everyday example:** 50 people ask the receptionist the same question. They ask
the manager once and tell everyone the answer, instead of sending 50 people to
the manager.

**Where it sits in our flow:** step 4c, the database lookup.

**Code:**
```js
const inFlight = new Map();   // code → Promise of the database lookup

function loadFromDbOnce(code) {
  if (inFlight.has(code)) return inFlight.get(code);   // someone is already asking: wait for them

  const p = Url.findOne({ shortCode: code }).lean()
    .finally(() => inFlight.delete(code));             // forget it when it's done
  inFlight.set(code, p);
  return p;
}
```
**What to notice:** this works inside one copy, so 20 copies send at most 20
queries instead of 1,000. That's good enough for most systems.

---

## 17. Pipelining

**What it is:** sending several Redis commands together in **one network round
trip** instead of one trip per command.

**Everyday example:** buying everything on your shopping list in one trip
instead of driving to the shop once per item.

**Where it sits in our flow:** the redirect. Your current code makes 4–5
separate trips (INCR, EXPIRE, TTL, GET, RPUSH).

**Code:**
```js
// ❌ 2 round trips
const url = await redis.get(`url:${code}`);
await redis.xAdd("clicks", "*", { code, ts: String(Date.now()) });

// ✅ 1 round trip: both commands go together, both replies come back together
const [url] = await redis.multi()
  .get(`url:${code}`)
  .xAdd("clicks", "*", { code, ts: String(Date.now()) })
  .exec();
```
**What to notice:** if Redis is 0.5 ms away, every round trip you save cuts 0.5
ms from every click.

---

## 18. Redirect: 301 vs 302

**What it is:** both tell the browser to go somewhere else.
- `301` means "moved permanently". The browser remembers it and won't ask you
  again.
- `302` means "found, but temporary". The browser asks you every time.

**Everyday example:**
- 301 is a change-of-address card: they'll go straight to the new house from now on.
- 302 is a "back in 5 minutes, go next door" sign: they'll check again next time.

**Where it sits in our flow:** step 6 of opening a link.

**Code:**
```js
res.redirect(302, url);                     // Express's default is already 302
res.set("Cache-Control", "private, max-age=0");
```
**What to notice:** with a `301`, repeat clicks never reach you, so **you can't
count them** and you can't change where the link points. That's why we use
`302`.

---

# Part D: Counting clicks (Flow 3)

## 19. Queue vs stream

**What it is:** both hold messages waiting to be processed.
- A **queue** (your current Redis list with `RPUSH` and `BLPOP`) **removes** a
  message as soon as someone takes it.
- A **stream** **keeps** the message until the reader says "done" (ACK).

**Everyday example:**
- A queue is like handing someone a letter. If they lose it, it's gone.
- A stream is like a slip pinned on the kitchen rail. It stays there until the
  cook says the dish is done.

**Where it sits in our flow:** between `redirect-service` and the analytics
workers.

**Code: the problem with your current version.**
```js
const data = await redis.blPop("visitQueue", 0);   // the message is now DELETED from Redis
await Url.findOneAndUpdate(...);                   // 💥 if the worker crashes here, the click is lost forever
```

---

## 20. Producer (`XADD`)

**What it is:** the **producer** is whoever writes messages into the stream. In
our system that's `redirect-service`.

**Where it sits in our flow:** step 5 of opening a link.

**Code:**
```js
// fire-and-forget: we do NOT await it, so the user never waits for analytics
redis.xAdd(
  "clicks",            // stream name
  "*",                 // "*" = let Redis create the ID (it's a timestamp, e.g. 1764511320000-0)
  {                    // the message: all values must be strings
    code: "aB3",
    ts: String(Date.now()),
    ip: req.ip,
    ua: req.get("user-agent") || "",
    ref: req.get("referer") || "",
  },
  { TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: 1_000_000 } } // keep at most ~1M messages
).catch(err => console.error("could not record click", err));
```
**What to notice:** the `.catch` matters. Without it, a Redis error becomes an
unhandled promise rejection and can crash Node.

---

## 21. Consumer group, `XREADGROUP` and ACK

**What it is:**
- A **consumer group** is a team of workers sharing one stream. Each message
  goes to **only one** of them.
- `XREADGROUP` means "give me messages nobody in my team has taken yet".
- `ACK` (acknowledge) means "I've finished this message, you can forget it".

**Everyday example:** a team of cooks sharing one order rail. Each slip is taken
by exactly one cook, and the slip is thrown away only once the dish is served.

**Where it sits in our flow:** Flow 3, inside `analytics-worker`.

**Code:**
```js
// analytics-worker/src/worker.js
import { createClient } from "redis";

const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();

const STREAM = "clicks";
const GROUP = "analytics";
const ME = `worker-${process.pid}`;          // each copy needs its own unique name

// create the group once; "0" = start from the oldest message. Fails if it exists → ignore.
try {
  await redis.xGroupCreate(STREAM, GROUP, "0", { MKSTREAM: true });
} catch (e) { /* BUSYGROUP: group already exists */ }

while (true) {
  const res = await redis.xReadGroup(
    GROUP, ME,
    { key: STREAM, id: ">" },          // ">" = only messages never given to anyone
    { COUNT: 500, BLOCK: 5000 }        // up to 500 at once; wait up to 5 s if empty
  );
  if (!res) continue;                  // nothing arrived in 5 s; ask again

  const messages = res[0].messages;    // [{ id: "1764…-0", message: { code: "aB3", ts: "…" } }, …]

  await saveCounts(messages);          // section 23: if this throws, we never reach XACK

  await redis.xAck(STREAM, GROUP, messages.map(m => m.id));   // only now are they "done"
}
```
**What to notice:**
- Run this file 3 times and you have 3 workers. Redis shares the messages out
  among them automatically.
- Blocking commands (`BLOCK`) hold their connection while they wait, so the
  worker needs its **own** Redis client. Don't share it with other code.
- This gives **at-least-once** delivery: if a worker crashes after saving but
  before `XACK`, the batch is processed again. Section 23 shows how to make that
  safe.

---

## 22. Recovering lost messages (`XAUTOCLAIM`) and the dead-letter queue

**What it is:**
- If a worker dies holding messages, they stay **pending**: taken but never
  ACKed. `XAUTOCLAIM` lets another worker take over messages that have been
  pending too long.
- A **dead-letter queue (DLQ)** is where you move a message that keeps failing,
  so it stops blocking everything else.

**Everyday example:** a cook goes home sick, so another cook takes over their
slips. A slip nobody can read goes in the "ask the manager" box.

**Code:**
```js
// run this every 30 seconds in each worker
async function rescueStuckMessages() {
  const { messages } = await redis.xAutoClaim(
    STREAM, GROUP, ME,
    60_000,     // only take messages pending for more than 60 s
    "0-0",      // scan from the start of the pending list
    { COUNT: 100 }
  );
  const good = messages.filter(Boolean);   // deleted messages come back as null
  if (good.length === 0) return;

  try {
    await saveCounts(good);
    await redis.xAck(STREAM, GROUP, good.map(m => m.id));
  } catch (err) {
    // still failing: move them to the DLQ so a human can look, then ACK them
    for (const m of good) await redis.xAdd("clicks:dlq", "*", m.message);
    await redis.xAck(STREAM, GROUP, good.map(m => m.id));
  }
}
setInterval(() => rescueStuckMessages().catch(console.error), 30_000);
```
**What to notice:** this example sends a batch to the DLQ the second time it
fails. A real system counts the attempts per message with `XPENDING`.

---

## 23. Batching, `bulkWrite` and upsert

**What it is:**
- **Batching** means doing many things in one go.
- `bulkWrite` sends many database operations in **one** request.
- **Upsert** means "update it if it exists, insert it if it doesn't".

**Everyday example:** making tally marks during the vote, then writing the total
into the official record once.

**Where it sits in our flow:** Flow 3, step 3.

**Code:**
```js
// analytics-worker/src/saveCounts.js
import ClickBucket from "./model/clickBucket.js";

export async function saveCounts(messages) {
  // 1. count in memory: 500 messages → a few totals
  const counts = new Map();                          // "aB3|2026-11-30T14:00" → 312
  for (const { message } of messages) {
    const hour = new Date(Math.floor(Number(message.ts) / 3_600_000) * 3_600_000);
    const key = `${message.code}|${hour.toISOString()}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  // 2. one database request for all of them
  const ops = [...counts].map(([key, n]) => {
    const [code, hour] = key.split("|");
    return {
      updateOne: {
        filter: { code, hour: new Date(hour) },
        update: { $inc: { clicks: n } },   // add n to the existing number
        upsert: true,                      // first click this hour → create the row
      },
    };
  });
  if (ops.length) await ClickBucket.bulkWrite(ops, { ordered: false });
}
```
**What to notice:** 500 clicks on 3 links become **3 operations in 1 request**,
instead of 500 requests.

Because delivery is at-least-once (21), a crash between `bulkWrite` and `XACK`
can count a batch twice. For click counts, that's usually acceptable. If you
need exact counts, store each batch's message IDs and skip batches you've
already saved.

---

## 24. Time buckets

**What it is:** instead of one total per link, keep **one row per link per
hour**. That lets you answer "clicks today", "clicks this week" and "clicks by
hour" easily.

**Everyday example:** a shop's sales book with one line per day, instead of one
grand total.

**Where it sits in our flow:** the schema the worker writes into (23), and what
`analytics-api` reads from.

**Code:**
```js
// model/clickBucket.js
import mongoose from "mongoose";

const clickBucketSchema = new mongoose.Schema({
  code:   { type: String, required: true },
  hour:   { type: Date,   required: true },   // 2026-11-30T14:00:00Z
  clicks: { type: Number, default: 0 },
});
clickBucketSchema.index({ code: 1, hour: 1 }, { unique: true });  // one row per link per hour
clickBucketSchema.index({ hour: 1 });                            // fast "everything today" queries

export default mongoose.model("ClickBucket", clickBucketSchema);
```
```js
// analytics-api: total clicks for aB3 today
const start = new Date(); start.setUTCHours(0, 0, 0, 0);
const [row] = await ClickBucket.aggregate([
  { $match: { code: "aB3", hour: { $gte: start } } },
  { $group: { _id: "$code", total: { $sum: "$clicks" } } },
]);
// row → { _id: "aB3", total: 4812 }
```

---

## 25. Sorted set (leaderboard)

**What it is:** a Redis list where each item has a score, and the list is
**always kept in order** by score.

**Everyday example:** the high-score table in an arcade game.

**Where it sits in our flow:** Flow 3, step 4 (the worker adds to it), and Flow
4 (the API reads it).

**Code:**
```js
// worker: after counting a batch
const today = new Date().toISOString().slice(0, 10);   // "2026-11-30"
const key = `top:${today}`;
for (const [code, n] of totalsPerCode) {
  await redis.zIncrBy(key, n, code);        // aB3's score += 312
}
await redis.expire(key, 8 * 24 * 3600);     // keep 8 days, then delete automatically

// analytics-api: top 10 today
const top = await redis.zRangeWithScores(key, 0, 9, { REV: true });
// → [ { value: "aB3", score: 4812 }, { value: "xY9", score: 2950 }, … ]

// top 10 this week: merge the last 7 daily sets
const days = [...Array(7)].map((_, i) =>
  `top:${new Date(Date.now() - i * 864e5).toISOString().slice(0, 10)}`);
await redis.zUnionStore("top:week", days);
const week = await redis.zRangeWithScores("top:week", 0, 9, { REV: true });
```
**What to notice:** this fixes your current bug. `/top/today` was ranking links
**created** today. This ranks links **clicked** today.

---

## 26. Database per service

**What it is:** each service owns its data, and no other service reads or writes
it directly.

**Everyday example:** the kitchen and the accounts office each keep their own
books. If accounts needs a number, they ask; they don't scribble in the kitchen
log.

**Where it sits in our flow:** today, `analytics-service` writes `visitCount`
directly into the **links** collection. In the new design, it only writes
`ClickBucket` and the `top:*` sets.

**Code:**
```js
// url-service / redirect-service .env
MONGO_URI=mongodb://mongo:27017/urls

// analytics-worker / analytics-api .env
MONGO_URI=mongodb://mongo:27017/analytics   // a different database
```
**What to notice:** now you can change, move or scale the analytics database
without any risk of breaking redirects.

---

# Part E: Databases at scale

## 27. Replica set (primary and secondary)

**What it is:** several MongoDB servers holding the **same data**.
- The **primary** takes all writes.
- The **secondaries** copy every change from it.
- If the primary dies, the remaining servers **elect** a new primary
  automatically.

**Everyday example:** one editor owns the master document, and every assistant
keeps an up-to-date copy. If the editor is ill, an assistant takes over.

**Code:**
```yaml
# docker-compose.yml (three MongoDB nodes)
  mongo1: { image: mongo:7, command: ["--replSet", "rs0", "--bind_ip_all"] }
  mongo2: { image: mongo:7, command: ["--replSet", "rs0", "--bind_ip_all"] }
  mongo3: { image: mongo:7, command: ["--replSet", "rs0", "--bind_ip_all"] }
```
```bash
# run once to link them together
docker compose exec mongo1 mongosh --eval '
rs.initiate({ _id: "rs0", members: [
  { _id: 0, host: "mongo1:27017" },
  { _id: 1, host: "mongo2:27017" },
  { _id: 2, host: "mongo3:27017" } ] })'
```
```js
// the app lists all three; the driver finds the primary by itself
mongoose.connect("mongodb://mongo1,mongo2,mongo3:27017/urls?replicaSet=rs0");
```

---

## 28. Read preference and replication lag

**What it is:**
- **Read preference** decides which server answers your reads.
- **Replication lag** is the short delay (usually milliseconds) before a
  secondary has a new write.

**Where it sits in our flow:** cache-miss reads in `redirect-service` can use
secondaries, which takes load off the primary.

**Code:**
```js
// only this query reads from a secondary (uses the primary if none is available)
const doc = await Url.findOne({ shortCode: code }).read("secondaryPreferred").lean();
```
**What to notice:** a link created 2 ms ago might not be on the secondary yet.
We handle this by **putting it in Redis at creation time** (Flow 1, step 7), so
the first clicks never need the secondary.

---

## 29. Sharding

**What it is:** splitting one big collection across several servers. Each server
(a **shard**) holds part of the data. The **shard key** decides which part goes
where.

**Everyday example:** a library with surnames A–H on floor 1, I–P on floor 2 and
Q–Z on floor 3.

**When:** only when one server can't hold the data or handle the writes. You
probably won't need it for a long time. Learn the idea now.

**Code:**
```js
// mongosh, on a sharded cluster
sh.enableSharding("urls")
sh.shardCollection("urls.urls", { shortCode: "hashed" })
```
**What to notice:** we use a **hashed** `shortCode` because every lookup is by
code (so it goes straight to one shard), and hashing spreads new links evenly
across the shards.

---

## 30. TTL index (links that expire)

**What it is:** a MongoDB index that **deletes documents automatically** once
their date has passed.

**Code:**
```js
const urlSchema = new mongoose.Schema({
  shortCode: { type: String, unique: true },
  originalUrl: String,
  expiresAt: Date,                         // leave empty for "never expires"
});
urlSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });  // delete when expiresAt passes

// when caching, never keep it in Redis longer than the link lives
const secondsLeft = doc.expiresAt
  ? Math.floor((doc.expiresAt - Date.now()) / 1000)
  : ttlWithJitter();
await redis.setEx(`url:${code}`, Math.max(1, Math.min(secondsLeft, ttlWithJitter())), doc.originalUrl);
```

---

# Part F: When things break

## 31. Timeouts

**What it is:** a limit on how long you wait for an answer before giving up.

**Everyday example:** if a shop doesn't answer the phone within 10 rings, you
hang up, rather than waiting all day.

**Why:** without timeouts, one slow database can make every request wait,
until the server runs out of memory.

**Code:**
```js
// Redis: give up connecting after 2 s
const redis = createClient({ url: process.env.REDIS_URL, socket: { connectTimeout: 2000 } });

// MongoDB: give up finding a server after 3 s, and on any query after 2 s
mongoose.connect(uri, { serverSelectionTimeoutMS: 3000, socketTimeoutMS: 2000 });

// any promise: wrap it
const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

await withTimeout(Url.findOne({ shortCode: code }).lean(), 300);
```

---

## 32. Retries with backoff

**What it is:** if something fails for a moment, try again, waiting a bit
**longer** each time (100 ms, 200 ms, 400 ms…). **Jitter** adds randomness so
all the copies don't retry at the same instant.

**Everyday example:** the line is busy, so you call back in 1 minute, then 2,
then 4, instead of redialling non-stop.

**Code:**
```js
async function retry(fn, tries = 3) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (err) {
      if (i >= tries - 1) throw err;                 // out of tries
      const wait = 100 * 2 ** i + Math.random() * 100;  // 100, 200, 400 ms + jitter
      await new Promise(r => setTimeout(r, wait));
    }
  }
}

await retry(() => ClickBucket.bulkWrite(ops));
```
**What to notice:** only retry things that are safe to repeat. Adding 312 clicks
twice is a problem, so pair retries with the duplicate-batch protection in 23.

---

## 33. Circuit breaker

**What it is:** if a service keeps failing, **stop calling it for a while** and
use a fallback instead. It has three states:
- **Closed:** calls go through normally.
- **Open:** too many failures, so calls are skipped and the fallback is used.
- **Half-open:** after a pause, one test call is allowed. If it works, the
  breaker goes back to closed.

**Everyday example:** the fuse box at home. It cuts power to one circuit so the
whole house doesn't burn, and you reset it later.

**Where it sits in our flow:** around the MongoDB lookup in `redirect-service`.

**Code:**
```bash
npm install opossum
```
```js
import CircuitBreaker from "opossum";

const dbLookup = code => Url.findOne({ shortCode: code }).lean();

const breaker = new CircuitBreaker(dbLookup, {
  timeout: 300,                  // a call slower than 300 ms counts as a failure
  errorThresholdPercentage: 50,  // open when half the calls fail…
  volumeThreshold: 20,           // …after at least 20 calls
  resetTimeout: 30_000,          // after 30 s, try one call (half-open)
});
breaker.fallback(() => null);    // while open: answer "not available" right away

breaker.on("open",  () => console.warn("DB circuit OPEN: serving cache only"));
breaker.on("close", () => console.info("DB circuit closed: back to normal"));

// in findUrl, replace the plain DB call with:
const doc = await breaker.fire(code);
```
**What to notice:** while it's open, cached links keep working, and uncached
links fail in about 1 ms instead of every user waiting 30 seconds for a timeout.

---

# Part G: Seeing inside the system

## 34. Logs (structured, with request ID)

**What it is:** one line per event, written as **JSON** so tools can search it.
Each line carries a **request ID**, so you can find every line belonging to one
request.

**Everyday example:** a ship's logbook, where every entry has a time and a
reference number.

**Code:**
```bash
npm install pino pino-http
```
```js
import pino from "pino";
import pinoHttp from "pino-http";
import { randomUUID } from "node:crypto";

export const log = pino();
app.use(pinoHttp({ logger: log, genReqId: req => req.get("x-request-id") || randomUUID() }));

// inside a handler
req.log.info({ code, cache: "hit" }, "redirect");
// → {"level":30,"time":1764511320000,"reqId":"7f3c…","code":"aB3","cache":"hit","msg":"redirect"}
```

---

## 35. Metrics, latency and p99

**What it is:**
- **Metrics** are numbers measured over time, such as requests per second or
  the cache hit rate.
- **Latency** is how long one request takes.
- **p99** is the time that 99% of requests beat. The slowest 1% are slower.
  It's a better measure than the average, because the average hides the slow
  cases.

**Everyday example:** a car dashboard showing your current speed and fuel, not
a diary of the trip.

**Code:**
```bash
npm install prom-client
```
```js
import client from "prom-client";

client.collectDefaultMetrics();                      // CPU, memory, event-loop lag

const duration = new client.Histogram({
  name: "http_request_duration_seconds",
  help: "How long requests take",
  labelNames: ["route", "status"],
  buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1],
});
const cacheResults = new client.Counter({
  name: "cache_requests_total",
  help: "Cache lookups by result",
  labelNames: ["result"],                            // hit_l1 | hit_l2 | miss | not_found
});

// time every request
app.use((req, res, next) => {
  const end = duration.startTimer();
  res.on("finish", () => end({ route: req.route?.path || "unknown", status: res.statusCode }));
  next();
});

// inside findUrl: cacheResults.inc({ result: "hit_l1" });

// Prometheus collects from here every 15 s
app.get("/metrics", async (req, res) => {
  res.set("Content-Type", client.register.contentType);
  res.send(await client.register.metrics());
});
```
Then in Grafana, this query shows p99 latency:
```
histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le))
```

---

## 36. Tracing

**What it is:** following **one request** through every service and database
call, with the time spent at each step.

**Everyday example:** parcel tracking: "left warehouse 10:02, at depot 10:40,
out for delivery 11:15".

**Code:**
```bash
npm install @opentelemetry/sdk-node @opentelemetry/auto-instrumentations-node @opentelemetry/exporter-trace-otlp-http
```
```js
// tracing.js: loads BEFORE your app and hooks Express, Redis and Mongo automatically
import { NodeSDK } from "@opentelemetry/sdk-node";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";

new NodeSDK({
  serviceName: process.env.SERVICE_NAME || "redirect-service",
  traceExporter: new OTLPTraceExporter({ url: "http://jaeger:4318/v1/traces" }),
  instrumentations: [getNodeAutoInstrumentations()],
}).start();
```
```bash
node --import ./tracing.js src/index.js
```
Open Jaeger at `http://localhost:16686`, pick one request, and you'll see a
timeline like this:
```
GET /aB3                       2.1 ms
 ├─ redis GET url:aB3          0.4 ms
 └─ redis XADD clicks          0.3 ms
```

---

## 37. Load testing (k6)

**What it is:** sending a lot of fake traffic to find out how much your system
can handle, and **what breaks first**.

**Code:**
```js
// loadtest/redirect.js
import http from "k6/http";
import { check } from "k6";

export const options = {
  stages: [
    { duration: "30s", target: 200 },   // ramp up to 200 virtual users
    { duration: "1m",  target: 200 },   // hold
    { duration: "10s", target: 0 },     // ramp down
  ],
  thresholds: {
    http_req_duration: ["p(99)<50"],    // fail the test if p99 ≥ 50 ms
    http_req_failed:   ["rate<0.01"],   // or if more than 1% of requests fail
  },
};

const codes = ["aB3", "xY9", "k2P"];     // create real links first

export default function () {
  const code = codes[Math.floor(Math.random() * codes.length)];
  const res = http.get(`http://localhost/${code}`, { redirects: 0 });
  check(res, { "is 302": r => r.status === 302 });
}
```
```bash
k6 run loadtest/redirect.js
```
**What to notice:** run it **before and after** each change, and write the
numbers down. That's how you learn which changes actually matter.

---

# Part H: Next level

## 38. Kafka (topic, partition, offset)

**What it is:** a dedicated system for streams, built for huge volumes. It uses
the same ideas as Redis Streams, with different names:

| Redis Streams | Kafka | Meaning |
|---|---|---|
| stream `clicks` | **topic** `clicks` | the named stream |
| (one list) | **partitions** | the topic is split into N lanes, and work is shared by lane |
| consumer group | consumer group | a team of workers |
| `XACK` | **commit offset** | "I've processed up to here" |

**Everyday example:** a motorway with 12 lanes. Every car with the same plate
always uses the same lane, so its trips stay in order.

**Code:**
```bash
npm install kafkajs
```
```js
import { Kafka } from "kafkajs";
const kafka = new Kafka({ clientId: "scaleurl", brokers: ["kafka:9092"] });

// producer (redirect-service)
const producer = kafka.producer();
await producer.connect();
producer.send({
  topic: "clicks",
  messages: [{ key: "aB3", value: JSON.stringify({ code: "aB3", ts: Date.now() }) }],
  // same key → same partition → clicks for aB3 stay in order
}).catch(console.error);

// consumer (analytics-worker)
const consumer = kafka.consumer({ groupId: "analytics" });
await consumer.connect();
await consumer.subscribe({ topic: "clicks" });
await consumer.run({
  eachBatch: async ({ batch, resolveOffset, heartbeat }) => {
    const msgs = batch.messages.map(m => ({ message: JSON.parse(m.value.toString()) }));
    await saveCounts(msgs);                                     // the same function as section 23
    resolveOffset(batch.messages.at(-1).offset);                // like XACK
    await heartbeat();
  },
});
```
**What to notice:** `saveCounts` doesn't change at all. Only the transport
changes, so you can switch from Redis Streams to Kafka later without rewriting
your logic.

---

## 39. Kubernetes and autoscaling

**What it is:** Kubernetes runs your containers across many machines. It
restarts them when they crash, and with an **HPA** (Horizontal Pod Autoscaler)
it **adds copies automatically** when they get busy.

**Everyday example:** a store manager who opens more checkouts when the lines
get long, and closes them when it's quiet.

**Code:**
```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: redirect-service }
spec:
  replicas: 3
  selector: { matchLabels: { app: redirect } }
  template:
    metadata: { labels: { app: redirect } }
    spec:
      containers:
        - name: app
          image: scaleurl/redirect-service:1.0
          ports: [{ containerPort: 8000 }]
          readinessProbe: { httpGet: { path: /readyz, port: 8000 } }   # section 6
          livenessProbe:  { httpGet: { path: /healthz, port: 8000 } }
          resources: { requests: { cpu: "100m", memory: "128Mi" } }
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: redirect-service }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: redirect-service }
  minReplicas: 3
  maxReplicas: 30
  metrics:
    - type: Resource
      resource: { name: cpu, target: { type: Utilization, averageUtilization: 60 } }
```
**What to notice:** health checks (6) and graceful shutdown (7) are what make
this safe. Kubernetes uses them to decide when a copy is ready and how to stop
it.

---

# Putting it all together

## The full redirect handler (Flow 2)

Each line uses a concept above. The numbers in the comments point to the
sections.

```js
// redirect-service/src/redirect.js
import { LRUCache } from "lru-cache";
import CircuitBreaker from "opossum";
import Url from "./model/urlModel.js";
import redis from "./redis.js";

const NOT_FOUND = "__nf__";
const l1 = new LRUCache({ max: 10_000, ttl: 30_000 });                       // 14
const ttl = () => 86_400 + Math.floor(Math.random() * 3600);                // 13

const inFlight = new Map();                                                  // 16
const dbLookup = code => {
  if (!inFlight.has(code)) {
    inFlight.set(code, Url.findOne({ shortCode: code })
      .read("secondaryPreferred").lean()                                     // 28
      .finally(() => inFlight.delete(code)));
  }
  return inFlight.get(code);
};
const breaker = new CircuitBreaker(dbLookup, { timeout: 300, resetTimeout: 30_000 }); // 33
breaker.fallback(() => undefined);   // undefined = "database unavailable"

export async function redirect(req, res) {
  const { code } = req.params;
  const note = { code, ts: String(Date.now()), ip: req.ip, ua: req.get("user-agent") || "" };

  // 1. L1: this copy's own memory                                           14
  let url = l1.get(code);

  // 2. L2: Redis, in the same round trip as the click note                  12, 17, 20
  if (!url) {
    try {
      const [cached] = await redis.multi()
        .get(`url:${code}`)
        .xAdd("clicks", "*", note)
        .exec();
      note.sent = true;
      if (cached === NOT_FOUND) return res.status(404).json({ error: "Not found" });  // 15
      if (cached) { url = cached; l1.set(code, url); }
    } catch { /* Redis down → carry on to the database */ }
  }

  // 3. Database, only if both caches missed                                 12, 16, 33
  if (!url) {
    const doc = await breaker.fire(code);
    if (doc === undefined) return res.status(503).json({ error: "Try again shortly" });
    if (doc === null) {
      redis.setEx(`url:${code}`, 60, NOT_FOUND).catch(() => {});             // 15
      return res.status(404).json({ error: "Not found" });
    }
    url = doc.originalUrl;
    l1.set(code, url);
    redis.setEx(`url:${code}`, ttl(), url).catch(() => {});                  // 13
  }

  // 4. If the click note didn't go out with the L2 check, send it now (don't wait)   20
  if (!note.sent) {
    delete note.sent;
    redis.xAdd("clicks", "*", note).catch(() => {});
  }

  // 5. Redirect                                                             18
  res.set("Cache-Control", "private, max-age=0");
  return res.redirect(302, url);
}
```

## The full worker (Flow 3)

```js
// analytics-worker/src/index.js
import mongoose from "mongoose";
import { createClient } from "redis";
import { saveCounts } from "./saveCounts.js";   // section 23

await mongoose.connect(process.env.MONGO_URI);   // the analytics database: section 26
const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();

const STREAM = "clicks", GROUP = "analytics", ME = `worker-${process.pid}`;
try { await redis.xGroupCreate(STREAM, GROUP, "0", { MKSTREAM: true }); } catch {}

let running = true;
process.on("SIGTERM", () => { running = false; });              // section 7

while (running) {
  const res = await redis.xReadGroup(GROUP, ME, { key: STREAM, id: ">" },
                                     { COUNT: 500, BLOCK: 5000 });   // section 21
  if (!res) continue;
  const messages = res[0].messages;

  await saveCounts(messages);                                    // sections 23, 24

  // leaderboard                                                 section 25
  const day = `top:${new Date().toISOString().slice(0, 10)}`;
  const perCode = {};
  for (const { message } of messages) perCode[message.code] = (perCode[message.code] || 0) + 1;
  const m = redis.multi();
  for (const [code, n] of Object.entries(perCode)) m.zIncrBy(day, n, code);
  m.expire(day, 8 * 24 * 3600);
  await m.exec();                                                // section 17

  await redis.xAck(STREAM, GROUP, messages.map(x => x.id));     // section 21
}
await redis.quit();
await mongoose.disconnect();
```

---

## Suggested order to try this in your project

1. **Sections 9, 11, 12, 13, 15 and 17.** Small changes to `controller/shorten.js`
   that fix real bugs.
2. **Section 8.** Change the rate-limit key from `rate:${code}` to `rl:${req.ip}`.
3. **Sections 19–21 and 23–25.** Replace `visitQueue` and `BLPOP` with a stream,
   a consumer group and batching. This fixes lost clicks and the "top today" bug.
4. **Sections 4–7.** Docker Compose, Nginx and health checks, then run 3 copies.
5. **Sections 34, 35 and 37.** Measure everything.
6. **Sections 14, 16, 22, 26–33, 36, 38 and 39.** Pick them up as you grow.
