import client from "prom-client";
import { config } from "./config.js";

// Every metric gets a `service` label, so Prometheus can tell services apart.
client.register.setDefaultLabels({ service: config.serviceName });
client.collectDefaultMetrics(); // CPU, memory, event-loop lag...

// How long each request took. Prometheus turns this into p50 / p95 / p99.
export const httpDuration = new client.Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration",
  labelNames: ["method", "route", "status"],
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
});

// Where each redirect found its answer: l1 (own memory), redis, db, or not_found.
export const linkLookups = new client.Counter({
  name: "link_lookups_total",
  help: "Where redirect lookups were answered from",
  labelNames: ["source"],
});

// How many stream messages the worker has handled.
export const eventsProcessed = new client.Counter({
  name: "events_processed_total",
  help: "Stream messages processed by the analytics worker",
  labelNames: ["stream", "result"],
});

export const metricsRegistry = client.register;

// Express middleware that times every request.
export function metricsMiddleware(req, res, next) {
  const end = httpDuration.startTimer();
  res.on("finish", () => {
    // req.route.path is the pattern ("/:code"), not the real URL, so the number of labels stays small.
    end({ method: req.method, route: req.route?.path ?? "unmatched", status: res.statusCode });
  });
  next();
}
