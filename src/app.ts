import type { Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import Fastify from "fastify";
import type { Pool } from "./db/pool.js";
import { makeReqSerializer } from "./logging.js";
import { fineractWebhook } from "./webhooks/fineract.js";
import { adminExceptions } from "./admin/exceptions.js";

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
  if (opts.admin?.token) app.register(adminExceptions, opts.admin);
  if (opts.admin?.token) app.get("/admin", async (_req, reply) => {
    const nonce = randomBytes(18).toString("base64");
    const page = readFileSync(new URL("./admin/page.html", import.meta.url), "utf8").replaceAll("__NONCE__", nonce);
    return reply.header("content-security-policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`).header("cache-control", "no-store").type("text/html; charset=utf-8").send(page);
  });

  return app;
}
