# Follow the user: the code in the order it runs

This guide follows what a **user does in the app**, and opens each file at the
**moment it runs**. Helper files (`config`, `keys`, `logger`...) appear only when
something calls them. Files repeat whenever they run again.

How to read each step:

```
NN. path/to/file.js  →  functionName()
    What happens: ...
    📥 IN:  the data arriving here
    📤 OUT: the data leaving here
```

Copy the 📥/📤 lines onto paper. By the end you'll have drawn the whole data flow.

Paths start from the repo root. `fe/` means `frontend/src/` and `be/` means
`backend/src/`.

---

## Scene 0: You type `docker compose up` (before any user arrives)

The services must be running before the page can load. This happens once.

```
01. docker-compose.yml
    What happens: Docker starts mongo + redis first, waits until they're healthy,
                  then starts 2× url-service, 3× redirect-service, 2× analytics-worker,
                  1× analytics-api (same image, different `command`), then the gateway.
    📥 IN:  the command `docker compose up`
    📤 OUT: 11 running containers. Each Node one runs `node src/services/<name>/index.js`

02. backend/Dockerfile
    What happens: the recipe for the image every Node container runs (npm install + copy src).
```

Each service starts up the same way. Follow **url-service** once. The other three
do the same steps.

```
03. be/services/url-service/index.js        (line 1 runs, top to bottom)
    What happens: the startup script. Its first imports pull in the files below.

04. be/shared/config.js
    What happens: reads environment variables from docker-compose.yml into one `config` object.
    📥 IN:  MONGO_URI=mongodb://mongo:27017/links, REDIS_URL=redis://redis:6379, PORT=8000 ...
    📤 OUT: config = { mongoUri, redisUrl, port, cacheTtlSeconds: 86400, shortenLimitPerMinute: 20, ... }

05. be/shared/logger.js
    What happens: creates the JSON logger, tagged with service="url-service".

06. be/shared/metrics.js
    What happens: creates the counters and timers (they start at 0).

07. be/shared/mongo.js  →  connectMongo()
    What happens: connects to the "links" database.
    📤 OUT: log line {"msg":"connected to mongodb","db":"links"}

08. be/shared/redis.js  →  connectRedis()
    What happens: connects to Redis. disableOfflineQueue = fail fast if Redis disappears.
    📤 OUT: a connected `redis` client object

09. be/services/url-service/idGenerator.js  →  createIdGenerator(redis, 1000)
    What happens: sets up the ID machine. No ID block yet: next=0, last=0.

10. be/shared/server.js  →  createApp({ isReady })
    What happens: makes the Express app and installs the middlewares that EVERY request will
                  pass through: trust proxy → cors → express.json → requestLogger → metricsMiddleware,
                  plus /healthz, /readyz, /metrics.

11. be/shared/rateLimit.js  →  rateLimit(redis, "shorten", 20)
    What happens: builds the rate-limit middleware for the route (it doesn't run yet).

12. be/services/url-service/shortenController.js  →  createShortenHandler({ redis, idGenerator })
    What happens: builds the handler for POST /shorten (it doesn't run yet).

13. be/shared/server.js  →  addErrorHandlers(app), startServer(app)
    What happens: adds the 404 and 500 handlers, starts listening on port 8000,
                  and sets up graceful shutdown.
    📤 OUT: log "url-service listening"

14. docker-compose.yml (healthcheck)  →  be/shared/server.js  /readyz
    What happens: Docker calls /readyz every 5 s → isReady(): Mongo connected? Redis PING → PONG?
    📤 OUT: 200 "ready" → the container becomes "healthy"

15. backend/gateway/nginx.conf
    What happens: starts only after the services are healthy. Listens on port 8080 of your
                  machine and looks up the service names in Docker's DNS every 5 s.
```

The other services start the same way (steps 03–14 with their own `index.js`).
**analytics-worker** is different, and we'll open it in Scene 2B.

---

## Scene 1: The user opens the app (http://localhost:5173)

The page loads, and "Top 10 today" appears straight away. That's the **first**
backend call, before the user clicks anything.

```
16. frontend/index.html
    What happens: the empty page shell. It loads fe/main.jsx.

17. fe/main.jsx
    What happens: mounts <App/> into the page, plus the toast pop-ups.

18. fe/App.jsx
    What happens: the URL is "/", so it renders <UrlForm/> on the left and <Analytics/> on the right.

19. fe/components/UrlForm.jsx
    What happens: shows the empty form. Nothing is sent yet.

20. fe/components/Analytics.jsx
    What happens: shows the "enter short code" box. It also renders <TopToday/>.

21. fe/components/TopToday.jsx  →  useEffect → fetchTop()
    What happens: runs automatically when it appears on screen.
    📤 OUT: api.get('/analytics/top/today')

22. fe/api.js
    What happens: adds the base URL.
    📤 OUT: GET http://localhost:8080/analytics/top/today

23. backend/gateway/nginx.conf
    What happens: matches `location /analytics/` → analytics-api. Adds X-Forwarded-For (user IP)
                  and X-Request-Id.
    📥 IN:  GET /analytics/top/today
    📤 OUT: the same request → analytics-api:8000

24. be/shared/server.js (middlewares, in order)
    What happens: trust proxy sets req.ip = the user's IP → cors → express.json →

25. be/shared/logger.js  →  requestLogger
    What happens: stamps req.id and starts a stopwatch (the log is written when the response finishes).

26. be/shared/metrics.js  →  metricsMiddleware
    What happens: starts a latency timer.

27. be/services/analytics-api/index.js
    What happens: route `/analytics/top/:range` matches, so range = "today".

28. be/services/analytics-api/statsController.js  →  getTopLinks()
    📥 IN:  req.params.range = "today"

29. be/services/analytics-api/dateRanges.js  →  daysInRange("today")
    📤 OUT: ["2026-11-30"]

30. be/shared/keys.js  →  keys.leaderboard("2026-11-30")
    📤 OUT: "top:2026-11-30"

31. be/services/analytics-api/statsController.js  (continues)
    What happens: ZRANGE top:2026-11-30 0 9 REV WITHSCORES in Redis.
    📤 OUT: [] (it's a fresh system: no clicks yet)

32. be/models/LinkInfo.js
    What happens: LinkInfo.find({ shortCode: { $in: [] } }) returns nothing.

33. be/services/analytics-api/statsController.js
    📤 OUT: 200 { success: true, range: "today", count: 0, topUrls: [] }

34. be/shared/logger.js + be/shared/metrics.js  (res "finish" fires)
    What happens: one JSON log line {path:"/analytics/top/today", status:200, ms:...}, and the timer stops.

35. fe/components/TopToday.jsx
    What happens: topUrls is empty → shows "No data for today."
```

---

## Scene 2: The user shortens a link

The user types `https://github.com/someone/project` and clicks **Create Short Link**.

```
36. fe/components/UrlForm.jsx  →  handleSubmit()
    📤 OUT: api.post("/shorten", { originalUrl: "https://github.com/someone/project", customCode: "" })

37. fe/api.js
    📤 OUT: POST http://localhost:8080/shorten   body {"originalUrl": "...", "customCode": ""}

38. backend/gateway/nginx.conf
    What happens: `location = /shorten` → url-service. One of the 2 copies gets it.

39. be/shared/server.js (middlewares)
    What happens: trust proxy → cors → express.json turns the body text into req.body →

40. be/shared/logger.js  →  requestLogger      (req.id stamped)
41. be/shared/metrics.js →  metricsMiddleware  (timer started)

42. be/services/url-service/index.js
    What happens: route POST /shorten matches. Its first middleware is the rate limiter.

43. be/shared/rateLimit.js  →  the middleware made in step 11
    What happens: runs the Lua token bucket inside Redis.

44. be/shared/keys.js  →  keys.rateLimit("shorten", "203.0.113.5")
    📤 OUT: "rl:shorten:203.0.113.5"

45. be/shared/rateLimit.js  (Lua runs in Redis)
    📥 IN:  bucket {tokens: 20} (full, new user)
    📤 OUT: allowed=1, bucket saved as {tokens: 19} → next()

46. be/services/url-service/shortenController.js  →  shorten()   STEP 1: validate
    📥 IN:  req.body = { originalUrl: "https://github.com/someone/project", customCode: "" }

47. be/services/url-service/validation.js  →  checkOriginalUrl()
    What happens: new URL(...) parses it, protocol is https:
    📤 OUT: null (no error)

48. be/services/url-service/validation.js  →  checkCustomCode("")
    📤 OUT: null (empty = generate a code for me)

49. be/services/url-service/shortenController.js  STEP 2: save → saveWithGeneratedCode()

50. be/services/url-service/idGenerator.js  →  nextCode() → nextNumber()
    What happens: next=0, so we need a block → reserveBlock()

51. be/shared/keys.js  →  keys.idCounter = "url:id:counter"

52. be/services/url-service/idGenerator.js  →  reserveBlock()
    What happens: INCRBY url:id:counter 1000 in Redis.
    📥 IN:  counter was 0
    📤 OUT: 1000 → this copy now owns 1..1000. next=1, last=1000

53. be/services/url-service/idGenerator.js  →  nextNumber() returns 1, then sqids.encode([1])
    📤 OUT: shortCode = "UkLWZg"

54. be/shared/shortCode.js  →  isReservedCode("UkLWZg")
    📤 OUT: false, OK to use

55. be/models/Url.js  →  Url.create({ shortCode: "UkLWZg", originalUrl })
    What happens: MongoDB "links" database. The unique index checks the code isn't taken.
    📤 OUT: saved document { shortCode:"UkLWZg", originalUrl:"https://github.com/...", createdAt: 2026-11-30T10:00:00Z }

56. be/services/url-service/shortenController.js  STEP 3: warm the cache

57. be/shared/keys.js  →  keys.url("UkLWZg") = "url:UkLWZg"
58. be/shared/config.js →  config.cacheTtlSeconds = 86400
    What happens: SETEX url:UkLWZg 86400 "https://github.com/someone/project"
    📤 OUT: Redis now has  url:UkLWZg → "https://github.com/someone/project"  (expires in 1 day)

59. be/services/url-service/shortenController.js  STEP 4: announceNewLink()

60. be/shared/keys.js  →  streams.links = "stream:links"
    What happens: XADD stream:links * shortCode UkLWZg originalUrl https://... createdAt 2026-11-30T10:00:00Z
    📤 OUT: a message is waiting in stream:links (Scene 2B picks it up)

61. be/shared/config.js  →  config.publicBaseUrl = "http://localhost:8080"
62. be/services/url-service/shortenController.js
    📤 OUT: 201 { message, shortUrl: "http://localhost:8080/UkLWZg", shortCode: "UkLWZg", originalUrl }

63. be/shared/logger.js + metrics.js  (finish) → log line: POST /shorten 201 ms:6.2

64. backend/gateway/nginx.conf → passes the response back to the browser

65. fe/components/UrlForm.jsx  (after the await in handleSubmit)
    What happens: setFinalurl(res.data.shortUrl) → shows "Your short link is ready!" + Copy button
    📥 IN:  res.data.shortUrl = "http://localhost:8080/UkLWZg"
```

### Scene 2B: Meanwhile, in the background, the worker learns about the new link

Nobody waits for this. It happens within about a second.

```
66. be/services/analytics-worker/index.js   (it has been running since Scene 0)
    What happens: at startup it ran config → logger → metrics → mongo (the "analytics" database!) →
                  redis ×3 (one normal, one per stream reader), then created two consumers and called start().

67. be/services/analytics-worker/streamConsumer.js  →  start() → createGroupIfMissing()
    What happens: XGROUP CREATE stream:links analytics 0 MKSTREAM (first run only)

68. be/shared/keys.js  →  consumerGroup = "analytics", streams.links

69. be/services/analytics-worker/streamConsumer.js  →  loop()
    What happens: XREADGROUP GROUP analytics worker-abc-1 COUNT 500 BLOCK 2000 STREAMS stream:links >
                  It was waiting, and now the message from step 60 arrives.
    📥 IN:  [{ id:"1764…-0", message:{ shortCode:"UkLWZg", originalUrl:"https://…", createdAt:"2026-11-30T10:00:00Z" } }]

70. be/services/analytics-worker/streamConsumer.js  →  processMessages() → splitValidAndBroken()

71. be/services/analytics-worker/messages.js  →  parseLink(message)
    📤 OUT: { shortCode:"UkLWZg", originalUrl:"https://…", createdAt: Date }   (strings → proper types)

72. be/services/analytics-worker/saveLinks.js  →  saveLinks([...])

73. be/models/LinkInfo.js  →  LinkInfo.bulkWrite(upsert with $setOnInsert)
    📤 OUT: the "analytics" database now has its own copy: { shortCode:"UkLWZg", originalUrl, createdAt }

74. be/services/analytics-worker/streamConsumer.js  →  XACK stream:links analytics 1764…-0
    What happens: "done", so Redis forgets the message for this group.

75. be/shared/metrics.js  →  eventsProcessed +1 {stream:"stream:links", result:"ok"}
```

---

## Scene 3: The user clicks the short link (first time)

The user clicks `http://localhost:8080/UkLWZg` (it opens in a new tab).

```
76. fe/components/UrlForm.jsx
    What happens: just an <a href> link. React isn't involved any more: the BROWSER
                  sends the request directly.
    📤 OUT: GET http://localhost:8080/UkLWZg

77. backend/gateway/nginx.conf
    What happens: no /shorten or /analytics/ match, so `location /` → redirect-service.
                  least_conn picks the least busy of the 3 copies (say copy 2).

78. be/shared/server.js  (middlewares)  → trust proxy, cors, json
79. be/shared/logger.js  →  requestLogger
80. be/shared/metrics.js →  metricsMiddleware

81. be/services/redirect-service/index.js
    What happens: route GET /:code matches, so req.params.code = "UkLWZg"

82. be/shared/rateLimit.js  →  middleware for "redirect" (600/min)
83. be/shared/keys.js       →  "rl:redirect:203.0.113.5"
    📤 OUT: allowed → next()

84. be/services/redirect-service/redirectController.js  →  redirect()
    📥 IN:  code = "UkLWZg"

85. be/shared/shortCode.js  →  isValidCodeFormat("UkLWZg")
    📤 OUT: true (junk like "wp-admin.php" would stop here with 404)

86. be/services/redirect-service/linkLookup.js  →  find("UkLWZg")
    LAYER 1: localCache.get("UkLWZg") → undefined (copy 2 has never seen it)

87. be/shared/keys.js  →  keys.url("UkLWZg") = "url:UkLWZg"

88. be/services/redirect-service/linkLookup.js  →  readFromRedis()
    LAYER 2: GET url:UkLWZg
    📤 OUT: "https://github.com/someone/project"   ← the cache warmed in step 58 pays off: no MongoDB!

89. be/services/redirect-service/linkLookup.js
    What happens: localCache.set("UkLWZg", url) so next time copy 2 won't even ask Redis.

90. be/shared/metrics.js  →  linkLookups +1 {source:"redis"}
    📤 OUT (of find): "https://github.com/someone/project"

91. be/services/redirect-service/redirectController.js  →  clickPublisher.publish("UkLWZg")

92. be/services/redirect-service/clickPublisher.js  →  publish()
93. be/shared/keys.js  →  streams.clicks = "stream:clicks"
    What happens: XADD stream:clicks * shortCode UkLWZg ts 1764511320000   (NOT awaited)
    📤 OUT: a click message waiting in stream:clicks (Scene 3B)

94. be/services/redirect-service/redirectController.js
    📤 OUT: 302  Location: https://github.com/someone/project   Cache-Control: private, max-age=0

95. be/shared/logger.js + metrics.js → log line: GET /UkLWZg 302 ms:1.4

96. (browser) follows the Location header → the user sees the GitHub page
```

### Scene 3B: The worker counts the click

```
97. be/services/analytics-worker/streamConsumer.js  →  loop()  (the CLICKS consumer this time)
    What happens: XREADGROUP ... STREAMS stream:clicks >
    📥 IN:  [{ id:"…", message:{ shortCode:"UkLWZg", ts:"1764511320000" } }]

98. be/services/analytics-worker/messages.js  →  parseClick()
    📤 OUT: { shortCode:"UkLWZg", ts: 1764511320000 }   (string → number)

99. be/services/analytics-worker/saveClicks.js  →  saveClicks([...])

100. be/services/analytics-worker/countClicks.js  →  countClicks([...])
     📤 OUT: hourly = [{ shortCode:"UkLWZg", hour: 2026-11-30T10:00Z, clicks: 1 }]
             daily  = [{ day:"2026-11-30", shortCode:"UkLWZg", clicks: 1 }]

101. be/models/ClickBucket.js  →  ClickBucket.bulkWrite(upsert, $inc clicks: 1)
     📤 OUT: the "analytics" database: { shortCode:"UkLWZg", hour:10:00, clicks: 1 }  (created, because it's the first click)

102. be/shared/keys.js   →  keys.leaderboard("2026-11-30") = "top:2026-11-30"
103. be/shared/config.js →  config.leaderboardDays = 40
     What happens: ZINCRBY top:2026-11-30 1 UkLWZg ; EXPIRE top:2026-11-30 (40 days)
     📤 OUT: Redis sorted set top:2026-11-30 = { UkLWZg: 1 }

104. be/services/analytics-worker/streamConsumer.js  →  XACK stream:clicks ...
105. be/shared/metrics.js  →  eventsProcessed +1
```

---

## Scene 4: The user clicks the same link again (and again)

Same as Scene 3, but now it's faster. Follow it and notice what's **skipped**.

```
106. backend/gateway/nginx.conf             → redirect-service (maybe a DIFFERENT copy, say copy 1)
107. be/shared/server.js / logger.js / metrics.js   (middlewares)
108. be/shared/rateLimit.js + keys.js       → rl:redirect:<ip>, allowed
109. be/services/redirect-service/redirectController.js → redirect()
110. be/shared/shortCode.js                 → valid
111. be/services/redirect-service/linkLookup.js → find()
     If copy 2 gets it  → LAYER 1 hit (localCache) → metrics {source:"l1"} → about 0.001 ms. Redis is NOT asked.
     If copy 1 gets it  → L1 miss → LAYER 2 Redis hit → localCache.set (same as Scene 3)
112. be/services/redirect-service/clickPublisher.js → XADD stream:clicks (one more message)
113. be/services/redirect-service/redirectController.js → 302

     …worker…
114. be/services/analytics-worker/streamConsumer.js → messages.js → saveClicks.js → countClicks.js
115. be/models/ClickBucket.js  → $inc clicks: 1 → now { clicks: 2 }  (an UPDATE this time, not an insert)
116. Redis ZINCRBY             → top:2026-11-30 = { UkLWZg: 2 }
117. be/services/analytics-worker/streamConsumer.js → XACK
```

**Pen-and-paper exercise:** if 500 clicks arrive in one batch, step 100 turns
them into **one** hourly row and **one** daily row. That means 1 database write
instead of 500.

---

## Scene 5: The user checks the stats for their link

They type `UkLWZg` in the analytics box and click **View Analytics**.

```
118. fe/components/Analytics.jsx  →  fetchAnalytics()
     📤 OUT: api.get("/analytics/UkLWZg")

119. fe/api.js  →  GET http://localhost:8080/analytics/UkLWZg

120. backend/gateway/nginx.conf  →  `location /analytics/` → analytics-api

121. be/shared/server.js / logger.js / metrics.js   (middlewares)

122. be/services/analytics-api/index.js
     What happens: "/analytics/top/:range" doesn't match (only one segment after /analytics/),
                   so "/analytics/:shortCode" does → shortCode = "UkLWZg"

123. be/services/analytics-api/statsController.js  →  getLinkStats()
     What happens: 3 queries run AT THE SAME TIME (Promise.all):

124. be/models/LinkInfo.js     →  findOne({ shortCode:"UkLWZg" })
     📤 OUT: { originalUrl:"https://github.com/…", createdAt }   ← written in Scene 2B, step 73

125. be/models/ClickBucket.js  →  aggregate $match + $group $sum
     📤 OUT: [{ clicks: 2 }]                                       ← written in Scenes 3B/4, steps 101/115

126. be/models/ClickBucket.js  →  find(last 24 hours).sort(hour)
     📤 OUT: [{ hour: 10:00, clicks: 2 }]

127. be/services/analytics-api/statsController.js
     📤 OUT: 200 { success:true, analytics:{ shortCode:"UkLWZg", originalUrl, createdAt, visitCount: 2, last24Hours:[…] } }

128. fe/components/Analytics.jsx
     What happens: setAnalyticsData(res.data.analytics) → shows "2" clicks, the date, the URL and the code.
```

---

## Scene 6: The user refreshes, then opens the Analytics page

### 6A: Refresh the home page, and "Top 10 today" now has data

```
129. fe/main.jsx → fe/App.jsx → fe/components/Analytics.jsx → fe/components/TopToday.jsx  (same as Scene 1)
130. fe/api.js → nginx.conf → analytics-api → statsController.js getTopLinks()
131. be/services/analytics-api/dateRanges.js → ["2026-11-30"]
132. be/shared/keys.js → "top:2026-11-30"
133. Redis ZRANGE top:2026-11-30 0 9 REV WITHSCORES
     📤 OUT: [{ value:"UkLWZg", score: 2 }]                       ← written in steps 103/116
134. be/models/LinkInfo.js → find({ shortCode: { $in: ["UkLWZg"] } })
135. be/services/analytics-api/statsController.js
     📤 OUT: { topUrls: [{ shortCode:"UkLWZg", visitCount: 2, originalUrl, createdAt }] }
136. fe/components/TopToday.jsx → draws "#1 UkLWZg … 2 clicks"
```

### 6B: Click "Analytics" in the header, then choose "This week"

```
137. fe/App.jsx  →  <Link to="/analytics">  → route "/analytics" → <TopAnalytics/>
138. fe/components/TopAnalytics.jsx  →  useEffect → fetchData()  (timeRange = "today")
     … same backend path as 6A …
139. (user clicks "Week") fe/components/TopAnalytics.jsx → setTimeRange("week") → fetchData() runs again
140. fe/api.js → GET /analytics/top/week → nginx.conf → analytics-api
141. be/services/analytics-api/statsController.js  →  getTopLinks()
142. be/services/analytics-api/dateRanges.js  →  daysInRange("week")
     📤 OUT: ["2026-11-30"]  (Monday … today; e.g. on a Thursday it's 4 days)
143. be/shared/keys.js  →  keys.leaderboardCache("week", "2026-11-30") = "top:cache:week:2026-11-30"
144. be/services/analytics-api/statsController.js
     What happens: does the cache key exist? No →
                   ZUNIONSTORE top:cache:week:… top:<Mon> top:<Tue> … (adds the daily sorted sets together)
                   EXPIRE 30 s (refreshes within 30 s reuse it)
145. Redis ZRANGE … REV WITHSCORES → top 10 for the week
146. be/models/LinkInfo.js → details for those codes
147. fe/components/TopAnalytics.jsx → draws the chart and the table
```

---

## Scene 7: Things go wrong (each one stops at a different file)

Follow each one only as far as it goes.

```
A) User enters "javascript:alert(1)"
   UrlForm.jsx → api.js → nginx.conf → server.js → rateLimit.js → shortenController.js
   → validation.js checkOriginalUrl → "Only http and https links are allowed"
   → 400 → UrlForm.jsx shows the error toast.                     (stops at validation.js)

B) User picks custom code "my-blog", and someone already has it
   … → shortenController.js → validation.js (OK) → models/Url.js Url.create
   → MongoDB unique index refuses: error code 11000 → shortenController.js → 409
   → UrlForm.jsx: "This custom code already exists".               (stops at the database)

C) User clicks a link that doesn't exist: /abcXYZ
   … → redirectController.js → linkLookup.js find()
   → L1 miss → Redis miss → models/Url.js findOne → null
   → linkLookup.js saves "url:abcXYZ" = "__not_found__" in Redis for 60 s (config.notFoundTtlSeconds)
   → 404.   A second try within 60 s: stops at Redis (step 2), and MongoDB isn't asked.

D) User creates 21 links in one minute
   … → rateLimit.js → Lua: tokens = 0 → 429 "Too many requests"   (stops at rateLimit.js)

E) Redis is down while someone clicks a link
   … → rateLimit.js (Redis error → fail open, next()) → linkLookup.js
   → L1 hit? done.  Otherwise readFromRedis error → null → MongoDB → 302.
   clickPublisher.js XADD fails → .catch logs a warning (that click isn't counted).

F) MongoDB is down while someone clicks an uncached link
   … → linkLookup.js → readFromDatabase → shared/circuitBreaker.js call()
   → 1 s timeout → failure count +1 → redirectController.js → 503
   After 5 failures: circuitBreaker.js OPEN → the next calls fail in ~4 ms without trying MongoDB.

G) A worker crashes after XREADGROUP but before XACK
   streamConsumer.js: the messages stay "pending" in Redis
   → 30 s later, another worker's rescueStuckMessages() → XAUTOCLAIM (pending over 60 s)
   → processMessages() → messages.js → saveClicks.js → XACK.   No click is lost.
```

---

## Scene 8: You run `docker compose down`

```
148. docker-compose.yml → Docker sends SIGTERM to every container
149. be/shared/server.js → shutdown(): server.close() (finish in-flight requests)
150. be/services/<service>/index.js → onShutdown(): redis.close(), disconnectMongo()
     analytics-worker also: streamConsumer.js stop() → finish the current batch first
151. be/shared/logger.js → "shutting down gracefully" … "bye"
```

---

## Your paper map: where each piece of data lives

| Data | Written by (step) | Read by (step) |
|---|---|---|
| `Url` document (links db) | shortenController.js (55) | linkLookup.js on a cache miss (C) |
| Redis `url:<code>` | shortenController.js (58), linkLookup.js | linkLookup.js (88) |
| Redis `url:id:counter` | idGenerator.js (52) | idGenerator.js |
| Redis `rl:<route>:<ip>` | rateLimit.js (45) | rateLimit.js |
| Redis `stream:links` | shortenController.js (60) | streamConsumer.js (69) |
| Redis `stream:clicks` | clickPublisher.js (93) | streamConsumer.js (97) |
| `LinkInfo` (analytics db) | saveLinks.js (73) | statsController.js (124, 134) |
| `ClickBucket` (analytics db) | saveClicks.js (101) | statsController.js (125) |
| Redis `top:<day>` | saveClicks.js (103) | statsController.js (133, 144) |
