import { Registry, collectDefaultMetrics, Counter, Histogram } from "prom-client";

const register = new Registry();

// Métriques techniques du process Node.js (CPU, mémoire, event loop...)
collectDefaultMetrics({ register });

// Nombre total de requêtes HTTP
const httpRequestsTotal = new Counter({
  name: "http_requests_total",
  help: "Total number of HTTP requests",
  labelNames: ["method", "route", "status"],
  registers: [register],
});

// Distribution des temps de réponse
const httpResponseDuration = new Histogram({
  name: "http_response_duration_seconds",
  help: "HTTP response duration in seconds",
  labelNames: ["method", "route", "status"],
  buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5],
  registers: [register],
});

// Middleware : déclenché à la fin de chaque requête
export function metricsMiddleware(req, res, next) {
  const start = process.hrtime.bigint();

  res.on("finish", () => {
    const duration = Number(process.hrtime.bigint() - start) / 1e9;
    const route = req.route?.path ?? req.path;
    const labels = { method: req.method, route, status: res.statusCode };

    httpRequestsTotal.inc(labels);
    httpResponseDuration.observe(labels, duration);
  });

  next();
}

export { register };
