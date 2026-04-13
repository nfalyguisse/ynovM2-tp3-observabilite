# TP Observabilité

## Lancement du projet

### Prérequis

- Docker et Docker Compose installés

### Démarrer l'application

```bash
docker-compose up --build
```

L'API est disponible sur `http://localhost:3000`.

### Variables d'environnement

Toutes les variables sont dans `.env`. Pour modifier le niveau de log :

```bash
# dans .env
LOG_LEVEL=warn
```

Puis relancer avec `docker-compose up --build`.

---

## Observer les comportements

### Partie 1 — Logs Pino

Créer une note (log info) :

```bash
curl -s -X POST http://localhost:3000/notes \
  -H "Content-Type: application/json" \
  -d '{"title":"test","content":"hello"}'
```

Logs attendus dans le terminal Docker :

```json
{"level":30,"time":1776068907710,"pid":19,"hostname":"c7cb02821515","title":"test","msg":"Creating note"}
{"level":30,"time":1776068908100,"pid":19,"hostname":"c7cb02821515","id":1,"msg":"Note created"}
```

Tester `LOG_LEVEL=warn` (mettre `LOG_LEVEL=warn` dans `.env`, relancer) : les `logger.info` n'apparaissent plus.

---

### Partie 2 — pino-http

Requête valide :

```bash
curl -s http://localhost:3000/notes
```

Log : niveau `info`, `msg: "GET /notes 200"`

Requête invalide (title manquant) :

```bash
curl -s -X POST http://localhost:3000/notes \
  -H "Content-Type: application/json" \
  -d '{}'
```

Log : niveau `warn`, `msg: "POST /notes 400 - title is required"`

Route inexistante :

```bash
curl -s http://localhost:3000/inexistant
```

Log : niveau `warn`, `msg: "GET /inexistant 404"`

---

### Partie 3 — Métriques Prometheus

Consulter les métriques (sans appels préalables) :

```bash
curl -s http://localhost:3000/metrics
```

Les métriques process apparaissent déjà (`process_cpu_user_seconds_total`, etc.).

Après quelques appels à l'API, relancer et observer le counter :

```
http_requests_total{method="POST",route="/notes",status="400"} 1
http_requests_total{method="GET",route="/notes",status="200"} 3
```

---

### Partie 4 — Health check

DB disponible :

```bash
curl -s http://localhost:3000/health
# HTTP 200 → {"status":"ok","db":"up"}
```

Simuler une DB down :

```bash
docker-compose stop db
curl -s -o /dev/null -w "%{http_code}" http://localhost:3000/health
# HTTP 503
curl -s http://localhost:3000/health
# {"status":"error","db":"down"}
```

Relancer la DB :

```bash
docker-compose start db
```

---

## Partie 1 — Logger Pino

`npm install pino`

Créé `src/logger.js` et remplacé tous les `console.log` dans `app.js`, `db.js` et `server.js` :

```js
const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
// info → flux normal, warn → situation anormale, error → exception
```

1. Les logs ressemblent à ça :
```json
{"level":30,"time":1776068907710,"pid":19,"hostname":"c7cb02821515","title":"test","msg":"Creating note"}
```
2. `console.log` sort du texte brut. Pino sort du JSON avec `level`, `time`, `pid` — directement exploitable par Loki, Datadog, etc.
3. Avec `LOG_LEVEL=warn`, tous les `logger.info` disparaissent. Seuls warn (40) et error (50) passent.
4. Les containers sont éphémères — un fichier local disparaît à la recréation. On écrit sur stdout et l'infra collecte.
5. `pino-http` ajoute un `req.id` par requête, utilisable comme `trace_id` basique pour corréler les logs d'une même requête.

---

## Partie 2 — pino-http

`npm install pino-http`

Branché avant toutes les routes dans `app.js`. On stocke le message d'erreur dans `res.locals.errorMessage` avant d'envoyer la réponse, car `pino-http` logue sur `res.finish` :

```js
app.use(pinoHttp({
  logger,
  customLogLevel: (req, res, err) => res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info",
  customErrorMessage: (req, res) => `${req.method} ${req.url} ${res.statusCode} - ${res.locals.errorMessage ?? ""}`,
}));
```

1. Sans config : `req`, `res`, `responseTime`, `msg: "request completed"` — même niveau pour tous les statuts.
2. Ce qui manque : la raison de l'échec et un niveau adapté. Impossible de distinguer une 400 d'une 200 au premier coup d'œil.
3. Avec la config, une 400 donne : `{"level":40,...,"msg":"POST /notes 400 - title is required"}`
4. Une 404 donne : `{"level":40,...,"msg":"GET /notes/999 404"}`
5. `200` → `info`, `400` → `warn`, `500` → `error`. Ça permet de filtrer les anomalies sans noyer dans le flux normal.

---

## Partie 3 — Métriques Prometheus

`npm install prom-client`

Créé `src/metrics.js` avec un counter et un histogram segmentés par méthode, route et statut, et un middleware qui se déclenche sur `res.on("finish")` :

```js
collectDefaultMetrics({ register });

const httpRequestsTotal = new Counter({ name: "http_requests_total", labelNames: ["method", "route", "status"] });
const httpResponseDuration = new Histogram({ name: "http_response_duration_seconds", labelNames: ["method", "route", "status"], buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5] });
```

Endpoint `/metrics` exposé dans `app.js`.

1. Sans aucun appel, les métriques process apparaissent déjà : `process_cpu_user_seconds_total`, `nodejs_eventloop_lag_seconds`, `process_resident_memory_bytes`... Elles viennent de `collectDefaultMetrics()`.
2. Après appels : `http_requests_total{method="POST",route="/notes",status="400"} 1` — labels `method`, `route` (pattern Express), `status`.
3. Un Counter ne fait que monter. Un Histogram distribue dans des buckets et permet des percentiles (p99). La moyenne du temps de réponse cache les cas lents — le p99 les révèle.
4. `res.on("finish")` — déclenché quand Node.js a fini d'envoyer la réponse. C'est le seul moment où on a le statut final et la durée complète.
5. `Date.now()` (ms, sensible à NTP) < `process.hrtime()` (ns, monotonique) < `process.hrtime.bigint()` (ns, monotonique, BigInt natif). On utilise le dernier.

---

## Partie 4 — Health check

```js
app.get("/health", async (_, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok", db: "up" });
  } catch {
    res.status(503).json({ status: "error", db: "down" });
  }
});
```

1. DB up → `HTTP 200` `{"status":"ok","db":"up"}`
2. DB down → `HTTP 503` `{"status":"error","db":"down"}` — oui le statut change.
3. Un load balancer ou Kubernetes lit le code HTTP, pas le JSON. Un `200` avec `{"status":"error"}` continue d'envoyer du trafic vers un service inutilisable.
4. `livenessProbe` = "le process tourne ?" → redémarre si non. `readinessProbe` = "peut-il servir ?" → retire du pool si non. Notre `/health` vérifie la DB → c'est une readinessProbe.
