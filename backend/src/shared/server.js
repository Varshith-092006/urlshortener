import express from "express";
import cors from "cors";
import { config } from "./config.js";
import { logger, requestLogger } from "./logger.js";
import { metricsMiddleware, metricsRegistry } from "./metrics.js";

// Builds the Express app every service starts from: JSON body parsing, CORS,
// logging, metrics, and the /healthz, /readyz and /metrics endpoints.
//
// `isReady` is a function that answers "can I do real work right now?"
// (for example: are MongoDB and Redis connected?).
export function createApp({ isReady }) {
  const app = express();

  // We sit behind Nginx. This makes req.ip the user's real IP (from X-Forwarded-For)
  // instead of Nginx's IP. Without it, every user would share one rate limit.
  app.set("trust proxy", 1);

  app.use(cors({ origin: config.frontendUrl }));
  app.use(express.json({ limit: "10kb" }));
  app.use(requestLogger);
  app.use(metricsMiddleware);

  // Liveness: "is the process running?" If this fails, restart the container.
  app.get("/healthz", (req, res) => res.send("ok"));

  // Readiness: "should the load balancer send me traffic?"
  app.get("/readyz", async (req, res) => {
    const ready = await Promise.resolve(isReady()).catch(() => false);
    res.status(ready ? 200 : 503).send(ready ? "ready" : "not ready");
  });

  // Prometheus reads numbers from here.
  app.get("/metrics", async (req, res) => {
    res.set("Content-Type", metricsRegistry.contentType);
    res.send(await metricsRegistry.metrics());
  });

  return app;
}

// Call after all routes are added: a JSON 404, and one place that catches errors.
export function addErrorHandlers(app) {
  app.use((req, res) => res.status(404).json({ error: "Not found" }));

  // Express 5 sends errors thrown in async handlers here automatically.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    logger.error({ err: err.message, stack: err.stack, reqId: req.id }, "unhandled error");
    res.status(500).json({ error: "Internal server error" });
  });
}

// Starts listening, and shuts down GRACEFULLY when Docker/Kubernetes sends SIGTERM:
// 1) stop accepting new requests, 2) finish the ones in progress,
// 3) run `onShutdown` (close DB connections), 4) exit.
export function startServer(app, { onShutdown = async () => {} } = {}) {
  const server = app.listen(config.port, () => {
    logger.info({ port: config.port }, `${config.serviceName} listening`);
  });

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "shutting down gracefully");

    setTimeout(() => process.exit(1), 10_000).unref(); // hard deadline: 10 s

    server.close(async () => {
      try {
        await onShutdown();
      } finally {
        logger.info("bye");
        process.exit(0);
      }
    });
  };

  process.on("SIGTERM", shutdown); // sent by `docker stop`
  process.on("SIGINT", shutdown); // sent by Ctrl+C
  return server;
}
