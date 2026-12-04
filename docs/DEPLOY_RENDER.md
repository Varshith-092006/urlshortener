# Deploying ScaleURL on Render

Everything is described in one file, [`render.yaml`](../render.yaml) (a Render **Blueprint**).
You set it up once; after that, every `git push` to `master` redeploys all services.

```
                     Render (free plan)
Browser ──► scaleurl-frontend   (static site, React)
   │
   ├── POST /shorten ─────► scaleurl-url ────────────┐
   ├── GET  /analytics/* ─► scaleurl-analytics-api ──┤
   └── GET  /<code> ──────► scaleurl-redirect ───────┼──► scaleurl-redis (Key Value)
                                                     │        stream:clicks / stream:links
                            scaleurl-analytics-worker ◄───────┘
                                     │
                                     ▼
                          MongoDB Atlas: "links" + "analytics" databases
```

**Differences from `docker compose`:**

| Locally (Docker Compose) | On Render |
|---|---|
| Nginx gateway on :8080 routes by path | No gateway. Each service has its own `https://…onrender.com` URL |
| Nginx load-balances the copies | Render's load balancer does it (more instances need a paid plan) |
| `mongo` container | MongoDB Atlas (free M0 cluster) |
| `redis` container | Render Key Value (free, 25 MB) |
| `analytics-worker` is a background process | Runs as a free *web* service (background workers have no free plan) |

---

## Why the old deployment fails

The old Render services were set up for the **old** folder layout:

```
backend/url-service/        (root directory, "npm start")
backend/analytics-service/  (root directory, "npm start")
```

The rebuild removed both folders. There is now one `backend/` package with four start
commands and **no `npm start` script**, so the old services fail at build or start with
errors like *"Root directory … does not exist"* or *"Missing script: start"*.
Fix: delete the old services and create the new ones from the Blueprint (steps below).

---

## Step 1: Delete the old Render services

In the Render dashboard, open each old service (the url service, the analytics service and the
old frontend if it was on Render) → **Settings** → **Delete**. Note any environment values you
want to reuse first (your MongoDB URI).

The old Upstash Redis is no longer needed: the Blueprint creates a Render Key Value instance.
(Upstash's free plan limits commands per month, and the worker polls the streams constantly,
so it would use up that quota.)

## Step 2: Prepare MongoDB Atlas

1. **Network Access** → **Add IP Address** → `0.0.0.0/0` (allow from anywhere).
   Render's free services have no fixed IP, so Atlas would otherwise refuse the connection.
   Your database user and password still protect it.
2. Copy your connection string and make **two** versions of it, differing only in the
   database name *before* the `?`:

   ```
   mongodb+srv://USER:PASSWORD@cluster0.xxxxx.mongodb.net/links?retryWrites=true&w=majority
   mongodb+srv://USER:PASSWORD@cluster0.xxxxx.mongodb.net/analytics?retryWrites=true&w=majority
   ```

   If you leave the database name out, everything lands in a database called `test`, and
   database-per-service is lost.

## Step 3: Create the Blueprint

1. Render dashboard → **New** → **Blueprint** → choose this repository, branch `master`.
2. Render reads `render.yaml` and asks for every value marked `sync: false`.
   Service URLs follow the pattern `https://<service-name>.onrender.com`:

   | Service | Key | Value |
   |---|---|---|
   | scaleurl-url | `MONGO_URI` | the `/links` URI |
   | scaleurl-url | `PUBLIC_BASE_URL` | `https://scaleurl-redirect.onrender.com` |
   | scaleurl-url | `FRONTEND_URL` | `https://scaleurl-frontend.onrender.com` |
   | scaleurl-redirect | `MONGO_URI` | the `/links` URI |
   | scaleurl-analytics-api | `MONGO_URI` | the `/analytics` URI |
   | scaleurl-analytics-api | `FRONTEND_URL` | `https://scaleurl-frontend.onrender.com` |
   | scaleurl-analytics-worker | `MONGO_URI` | the `/analytics` URI |
   | scaleurl-frontend | `VITE_BACKEND_URL` | `https://scaleurl-url.onrender.com` |
   | scaleurl-frontend | `VITE_ANALYTICS_URL` | `https://scaleurl-analytics-api.onrender.com` |

   No trailing slash on any URL.
3. Click **Apply**. Render creates the Key Value instance and the five services.

**If a name is already taken**, Render adds a suffix (e.g. `scaleurl-url-a1b2.onrender.com`).
After the first deploy, check each service's real URL at the top of its page. If one differs,
fix the values above in that service's **Environment** tab. Then redeploy: the frontend needs
**Clear build cache & deploy**, because `VITE_…` values are baked in at build time.

## Step 4: Check it works

Each backend should answer `ready`:

```bash
curl https://scaleurl-url.onrender.com/readyz
```
```bash
curl https://scaleurl-redirect.onrender.com/readyz
```
```bash
curl https://scaleurl-analytics-api.onrender.com/readyz
```
```bash
curl https://scaleurl-analytics-worker.onrender.com/readyz
```

Create a link:

```bash
curl -X POST https://scaleurl-url.onrender.com/shorten -H "Content-Type: application/json" -d '{"originalUrl":"https://example.com"}'
```

The response's `shortUrl` should start with your redirect service's URL. Open it in a browser,
wait a few seconds, then check the stats (replace `CODE`):

```bash
curl https://scaleurl-analytics-api.onrender.com/analytics/CODE
```

Finally, open the frontend URL and use the app.

---

## Troubleshooting

Open the failing service → **Logs**. The logs are JSON; search for `"level":50` (errors).

| You see | Cause | Fix |
|---|---|---|
| `Root directory … does not exist` / `Missing script: start` | an **old** service is still deploying | delete it (Step 1) |
| `MongooseServerSelectionError` / `connection … timed out` | Atlas is blocking Render | Network Access → `0.0.0.0/0` (Step 2) |
| `bad auth : authentication failed` | wrong user or password in `MONGO_URI` | copy it again; URL-encode special characters in the password (`@` → `%40`) |
| `redis error … ECONNREFUSED 127.0.0.1:6379` | `REDIS_URL` not set, so it falls back to localhost | the service must be created from the Blueprint, so `REDIS_URL` comes from `scaleurl-redis` |
| Deploy stuck on "health check failed" | `/readyz` returns 503 because Mongo or Redis isn't connected | read the error above it in the logs |
| Browser console: **CORS error** | `FRONTEND_URL` doesn't exactly match the frontend's URL | fix it (no trailing slash) in scaleurl-url and scaleurl-analytics-api |
| Frontend calls `localhost:8080` | `VITE_…` values missing at build time | set them, then **Clear build cache & deploy** the frontend |
| Short links point to `localhost:8080` | `PUBLIC_BASE_URL` not set on scaleurl-url | set it to the redirect service's URL |
| Stats stay at 0 | the worker is asleep or failing | open the worker's URL (`/readyz`) to wake it, then check its logs |

## Free-plan limits

- **Cold starts:** free web services sleep after about 15 minutes without traffic. The first
  request after that takes up to a minute while the service wakes up.
- **The worker sleeps too.** Clicks wait safely in `stream:clicks` (that's what streams are for)
  and are counted when it wakes. To keep it awake, upgrade it to a paid `type: worker`, or ping
  its `/healthz` every few minutes with an uptime monitor.
- **One instance per service** on the free plan, so `numInstances` and autoscaling need a paid
  plan. The code already works with many instances, as tested locally with Docker Compose.
- **25 MB of Redis.** `STREAM_MAX_CLICKS=50000` keeps the click stream small, and
  `maxmemoryPolicy: volatile-lru` makes Redis drop cache entries (which can be rebuilt) instead
  of the ID counter or unprocessed clicks.
- **Client IPs and rate limiting:** the services trust one proxy hop (`trust proxy 1`) to find
  the user's real IP. If Render adds more hops, all users could share one rate-limit bucket,
  and you'd see 429s for everyone. A quick check: use up your 20 shortens per minute on Wi-Fi,
  then try once from your phone on mobile data. It should still work.
