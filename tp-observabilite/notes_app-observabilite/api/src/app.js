import express from "express";
import pinoHttp from "pino-http";
import logger from "./logger.js";
import { metricsMiddleware, register } from "./metrics.js";

// =======================
// Helpers
// =======================

function isNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function isStringOrUndefined(v) {
  return v === undefined || typeof v === "string";
}

function parseId(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid id. Expected a positive integer." });
    return null;
  }
  return id;
}

export function createApp({ pool }) {
  const app = express();
  app.use(express.json());
  app.use(metricsMiddleware);

  app.use(
    pinoHttp({
      logger,
      customLogLevel(req, res, err) {
        if (err || res.statusCode >= 500) return "error";
        if (res.statusCode >= 400) return "warn";
        return "info";
      },
      customSuccessMessage(req, res) {
        return `${req.method} ${req.url} ${res.statusCode}`;
      },
      customErrorMessage(req, res, err) {
        const body = res.locals.errorMessage;
        return body
          ? `${req.method} ${req.url} ${res.statusCode} - ${body}`
          : `${req.method} ${req.url} ${res.statusCode}`;
      },
    }),
  );

  // =======================
  // Metrics
  // =======================

  app.get("/metrics", async (_, res) => {
    res.set("Content-Type", register.contentType);
    res.send(await register.metrics());
  });

  // =======================
  // Healthcheck
  // =======================

  app.get("/health", async (_, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", db: "up" });
    } catch {
      res.status(503).json({ status: "error", db: "down" });
    }
  });

  // =======================
  // CRUD NOTES
  // =======================

  // GET /notes
  app.get("/notes", async (_, res) => {
    logger.info("Fetching all notes");

    const result = await pool.query(
      "SELECT * FROM notes ORDER BY created_at DESC",
    );
    res.json(result.rows);
  });

  // POST /notes
  app.post("/notes", async (req, res) => {
    const { title, content } = req.body;

    logger.info({ title }, "Creating note");

    if (!isNonEmptyString(title)) {
      res.locals.errorMessage = "title is required";
      return res.status(400).json({ error: "title is required" });
    }

    const result = await pool.query(
      "INSERT INTO notes (title, content) VALUES ($1, $2) RETURNING *",
      [title, content],
    );

    logger.info({ id: result.rows[0].id }, "Note created");

    res.status(201).json(result.rows[0]);
  });

  // PUT /notes/:id
  app.put("/notes/:id", async (req, res) => {
    const id = parseId(req, res);
    if (id === null) return;

    const { title, content } = req.body;

    logger.info({ id }, "Updating note");

    if (!isNonEmptyString(title)) {
      res.locals.errorMessage = "title is required and must be a non-empty string";
      return res.status(400).json({ error: res.locals.errorMessage });
    }

    if (!isStringOrUndefined(content)) {
      res.locals.errorMessage = "content must be a string if provided";
      return res.status(400).json({ error: res.locals.errorMessage });
    }

    const result = await pool.query(
      `
    UPDATE notes
    SET title = $1,
        content = $2
    WHERE id = $3
    RETURNING *
    `,
      [title.trim(), content ?? "", id],
    );

    if (result.rows.length === 0) {
      res.locals.errorMessage = "note not found";
      return res.status(404).json({ error: "note not found" });
    }

    logger.info({ id }, "Note updated");

    res.json(result.rows[0]);
  });

  // GET /notes/:id
  app.get("/notes/:id", async (req, res) => {
    const id = parseId(req, res);
    if (id === null) return;

    logger.info({ id }, "Fetching note");

    const result = await pool.query("SELECT * FROM notes WHERE id = $1", [id]);

    if (result.rows.length === 0) {
      res.locals.errorMessage = "note not found";
      return res.status(404).json({ error: "note not found" });
    }

    res.json(result.rows[0]);
  });

  // DELETE /notes/:id
  app.delete("/notes/:id", async (req, res) => {
    const id = parseId(req, res);
    if (id === null) return;

    logger.info({ id }, "Deleting note");

    const result = await pool.query(
      "DELETE FROM notes WHERE id = $1 RETURNING *",
      [id],
    );

    if (result.rows.length === 0) {
      res.locals.errorMessage = "note not found";
      return res.status(404).json({ error: "note not found" });
    }

    logger.info({ id }, "Note deleted");

    res.status(204).send();
  });

  // =======================
  // Not found handler
  // =======================

  app.use((req, res) => {
    res.locals.errorMessage = "Endpoint not found";
    res.status(404).json({ error: "Endpoint not found" });
  });

  return app;
}
