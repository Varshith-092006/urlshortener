import pino from "pino";
import { randomUUID } from "node:crypto";
import { config } from "./config.js";

// Structured (JSON) logs: every line is searchable by field, e.g. service="redirect-service".
export const logger = pino({ base: { service: config.serviceName } });

// Express middleware: one log line per request, with a request ID.
// Nginx sends X-Request-Id, so the same ID appears in every service's logs for that request.
export function requestLogger(req, res, next) {
  const start = process.hrtime.bigint();
  req.id = req.get("x-request-id") || randomUUID();
  res.set("x-request-id", req.id);

  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    // Health checks and metrics scrapes happen constantly; don't flood the logs with them.
    if (["/healthz", "/readyz", "/metrics"].includes(req.path)) return;
    logger.info(
      { reqId: req.id, method: req.method, path: req.originalUrl, status: res.statusCode, ms: +ms.toFixed(2) },
      "request",
    );
  });
  next();
}
