import type { Writable } from "node:stream";
import Fastify from "fastify";
import type { Pool } from "./db/pool.js";
import { makeReqSerializer } from "./logging.js";
import { fineractWebhook } from "./webhooks/fineract.js";
import { safeEqual } from "./webhooks/fineract.js";

export interface AppOptions {
  /** send logs here instead of stdout, for tests */
  logStream?: Writable;
  webhook?: { pool: Pool; secret: string; tenant: string; onAccepted?: () => void };
  admin?: { pool: Pool; token: string };
}

export function buildApp(opts: AppOptions = {}) {
  const app = Fastify({
    logger:
      opts.logStream || process.env.NODE_ENV !== "test"
        ? { serializers: { req: makeReqSerializer(opts.webhook?.secret) }, ...(opts.logStream ? { stream: opts.logStream } : {}) }
        : false,
    // Fineract posts to the url with a trailing slash
    routerOptions: { ignoreTrailingSlash: true },
  });

  app.get("/health", async () => ({ status: "ok" }));

  // Fastify's own 404 writes the raw url into the log, which would print the webhook secret.
  // Fineract sends a GET to the webhook url when a hook is saved, so this does happen.
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "not found" }));

  if (opts.webhook) app.register(fineractWebhook, opts.webhook);
  if (opts.admin?.token) {
    const { pool, token } = opts.admin;
    app.get("/admin/reconciliation/latest", async (req, reply) => {
      const auth = req.headers.authorization ?? "";
      if (!auth.startsWith("Bearer ") || !safeEqual(auth.slice(7), token)) return reply.code(401).send({ error: "unauthorized" });
      const { rows } = await pool.query("select * from reconciliation_runs order by created_at desc, id desc limit 1");
      return rows[0] ?? reply.code(404).send({ error: "no reconciliation runs" });
    });
  }

  return app;
}
