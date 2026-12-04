// Hands-on demo of src/shared/rateLimit.js. Needs only a Redis (no MongoDB, no services).
//
//   docker compose up -d redis          (from the repo root)
//   node scripts/rate-limit-demo.mjs    (from backend/)
//
// Part 1: the bucket maths, step by step, with a fake clock
// Part 2: the REAL Lua script running inside Redis, with the same fake clock
// Part 3: why Lua: a naive JavaScript version vs the Lua script, with two "service copies"

import { createClient } from "redis";
import { TOKEN_BUCKET_SCRIPT } from "../src/shared/rateLimit.js";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
const CAPACITY = 20; // the shorten limit: 20 per minute
const PER_MS = CAPACITY / 60_000; // tokens dripping back per millisecond

// ---------------------------------------------------------------------------
// Part 1: the same maths as the Lua script, written in JavaScript
// ---------------------------------------------------------------------------
function takeToken(bucket, now) {
  let tokens = bucket.tokens ?? CAPACITY; // new client: full bucket
  const updatedAt = bucket.updatedAt ?? now;

  const earned = (now - updatedAt) * PER_MS; // tokens that dripped in since last time
  tokens = Math.min(CAPACITY, tokens + earned); // never more than capacity

  let allowed = false;
  if (tokens >= 1) {
    tokens -= 1;
    allowed = true;
  }
  bucket.tokens = tokens;
  bucket.updatedAt = now;
  return { allowed, earned, tokens };
}

function part1() {
  console.log("\n=== Part 1: bucket maths (capacity 20, refill 1 token every 3 s) ===");
  const bucket = {};
  const show = (label, r) =>
    console.log(
      `${label.padEnd(26)} earned ${r.earned.toFixed(2).padStart(6)}  ->  ${r.allowed ? "ALLOW" : "429  "}  tokens left ${r.tokens.toFixed(2)}`,
    );

  for (let i = 1; i <= 22; i++) {
    const r = takeToken(bucket, 0); // 22 requests at t = 0 s
    if (i <= 2 || i >= 19) show(`t=0s    request #${i}`, r);
    if (i === 3) console.log("   ... requests #3 to #18 also allowed ...");
  }
  show("t=1s    request", takeToken(bucket, 1_000));
  show("t=3s    request", takeToken(bucket, 3_000));
  show("t=4s    request", takeToken(bucket, 4_000));
  show("t=13s   request", takeToken(bucket, 13_000));
  show("t=600s  request", takeToken(bucket, 600_000));
}

// ---------------------------------------------------------------------------
// Part 2: the real Lua script. `now` is an argument, so we can fake the clock.
// ---------------------------------------------------------------------------
async function part2(redis) {
  console.log("\n=== Part 2: the real Lua script inside Redis ===");
  const key = "demo:rl:shorten:1.2.3.4";
  await redis.del(key);

  const ask = (now) =>
    redis.eval(TOKEN_BUCKET_SCRIPT, {
      keys: [key],
      arguments: [String(CAPACITY), String(PER_MS), String(now)],
    });

  const results = [];
  for (let i = 0; i < 22; i++) results.push(await ask(0));
  console.log("22 requests at t=0s     ->", results.join(" "), " (1 = allowed, 0 = refused)");
  console.log("what Redis stores now   ->", await redis.hGetAll(key));
  console.log("request at t=3s         ->", await ask(3_000));
  console.log("what Redis stores now   ->", await redis.hGetAll(key));
  console.log("key expires in (ms)     ->", await redis.pTTL(key));
  await redis.del(key);
}

// ---------------------------------------------------------------------------
// Part 3: the race. 100 requests at once from one user, through TWO connections
// (like two redirect-service copies). The bucket holds 20, so exactly 20 should pass.
// ---------------------------------------------------------------------------
async function naiveTakeToken(redis, key, now) {
  const bucket = await redis.hGetAll(key); // 1. READ  (another copy can run here!)
  let tokens = bucket.tokens === undefined ? CAPACITY : Number(bucket.tokens);
  const updatedAt = bucket.updatedAt === undefined ? now : Number(bucket.updatedAt);
  tokens = Math.min(CAPACITY, tokens + (now - updatedAt) * PER_MS);
  let allowed = 0;
  if (tokens >= 1) {
    tokens -= 1;
    allowed = 1;
  }
  await redis.hSet(key, { tokens: String(tokens), updatedAt: String(now) }); // 2. WRITE
  return allowed;
}

async function part3(copyA, copyB) {
  console.log("\n=== Part 3: 100 simultaneous requests, bucket of 20, two service copies ===");
  const now = Date.now();

  for (const [name, take] of [
    ["naive JavaScript (read, then write)", (redis, key) => naiveTakeToken(redis, key, now)],
    [
      "Lua script (one atomic step)",
      (redis, key) =>
        redis.eval(TOKEN_BUCKET_SCRIPT, {
          keys: [key],
          arguments: [String(CAPACITY), String(PER_MS), String(now)],
        }),
    ],
  ]) {
    const key = "demo:rl:race";
    await copyA.del(key);
    const requests = [];
    for (let i = 0; i < 100; i++) requests.push(take(i % 2 === 0 ? copyA : copyB, key)); // alternate copies
    const allowed = (await Promise.all(requests)).filter((x) => x === 1).length;
    console.log(`${name.padEnd(38)} allowed ${String(allowed).padStart(3)} of 100   (should be 20)`);
    await copyA.del(key);
  }
}

// ---------------------------------------------------------------------------
part1();

const copyA = createClient({ url: REDIS_URL });
const copyB = createClient({ url: REDIS_URL });
try {
  await copyA.connect();
  await copyB.connect();
} catch (err) {
  console.error(`\nCould not reach Redis at ${REDIS_URL}: ${err.message}`);
  console.error("Start it with:  docker compose up -d redis   (from the repo root)");
  process.exit(1);
}
await part2(copyA);
await part3(copyA, copyB);
await Promise.all([copyA.close(), copyB.close()]);
