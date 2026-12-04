# 🚀 ScaleURL: a scalable URL shortener

**ScaleURL** is a microservices URL shortener built to learn how real systems scale:
load balancing, multi-level caching, distributed ID generation, event streams,
batch processing, rate limiting, circuit breakers and observability.

| Service | Job | Copies |
|---------|-----|--------|
| **gateway** (Nginx) | Front door on port 8080, routes and load-balances every request | 1 |
| **url-service** | `POST /shorten`: creates links | 2 |
| **redirect-service** | `GET /:code`: opens links (≈99% of traffic) | 3 |
| **analytics-worker** | Reads click and link events from Redis Streams, writes stats | 2 |
| **analytics-api** | `GET /analytics/...`: stats for the dashboard | 1 |
| **frontend** | React dashboard (Vite) | – |

Data: **MongoDB** (a `links` database and a separate `analytics` database) and **Redis**
(cache, ID counter, rate limits, leaderboards, event streams).

```
Browser ──► Nginx gateway :8080
              ├─ POST /shorten      ──► url-service ×2 ──► Mongo "links" + Redis cache + stream:links
              ├─ GET  /:code        ──► redirect-service ×3 ──► own memory → Redis → Mongo
              │                                            └─► stream:clicks (fire-and-forget)
              └─ GET  /analytics/*  ──► analytics-api ──► Mongo "analytics" + Redis leaderboards
                                                               ▲
                     stream:clicks + stream:links ──► analytics-worker ×2 (batches of 500)
```

## Run it

You need Docker. From the repo root:

```bash
docker compose up --build
```

Everything starts in the right order and waits for health checks. Then:

```bash
node backend/scripts/smoke-test.mjs
```

This creates links, clicks them and checks the analytics, all through the gateway.

Start the frontend in another terminal:

```bash
cd frontend && npm install && npm run dev
```

Open http://localhost:5173. The frontend talks to the gateway at http://localhost:8080.

Optional extras:

```bash
docker compose --profile monitoring up      # + Prometheus on http://localhost:9090
```

```bash
cd backend && npm test                      # unit tests for the pure logic
```

```bash
docker run --rm -i --network host grafana/k6 run - < backend/loadtest/redirect.js   # load test
```

## Deploy it

On Render, everything is defined in [`render.yaml`](render.yaml): Dashboard → **New** → **Blueprint**.
Follow [`docs/DEPLOY_RENDER.md`](docs/DEPLOY_RENDER.md) (MongoDB Atlas setup, values to fill in, troubleshooting).

## Learn it

| Read | What it gives you |
|------|-------------------|
| [`docs/USER_JOURNEY_WALKTHROUGH.md`](docs/USER_JOURNEY_WALKTHROUGH.md) | **Start here.** Follow a user (open app → shorten → click → stats) through every file, in the order the code runs |
| [`docs/BACKEND_WALKTHROUGH.md`](docs/BACKEND_WALKTHROUGH.md) | Every backend file explained one by one, grouped by folder |
| [`docs/CONCEPTS_WITH_CODE.md`](docs/CONCEPTS_WITH_CODE.md) | Each concept (cache, stream, token bucket…) with an everyday example and code |
| [`docs/architecture.html`](docs/architecture.html) | Step-by-step diagrams, from the simplest version to the full system |
| [`docs/SCALABLE_DESIGN.md`](docs/SCALABLE_DESIGN.md) | The design and roadmap: why each piece exists, and what to build next |
