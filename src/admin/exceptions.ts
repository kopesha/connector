import type { FastifyInstance } from "fastify";
import type { Pool } from "../db/pool.js";
import { safeEqual } from "../webhooks/fineract.js";
import { retryPayout, retryRepayment } from "../ops/retry.js";

export async function adminExceptions(app: FastifyInstance, opts: { pool: Pool; token: string }) {
  app.addHook("preHandler", async (req, reply) => {
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("Bearer ") || !safeEqual(auth.slice(7), opts.token)) return reply.code(401).send({ error: "unauthorized" });
  });
  app.get<{ Querystring: { status?: string; kind?: string; loan?: string; limit?: string; cursor?: string } }>("/admin/exceptions", async (req, reply) => {
    const { status = "open", kind, loan, limit = "50", cursor } = req.query;
    if (!["open", "resolved", "all"].includes(status) || !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 100 || (loan !== undefined && !/^[1-9]\d*$/.test(loan)) || (cursor !== undefined && !/^[1-9]\d*$/.test(cursor))) return reply.code(400).send({ error: "invalid filter or paging parameter" });
    const params: (string | number)[] = [];
    const where: string[] = [];
    const add = (condition: string, value: string) => { params.push(value); where.push(`${condition} $${params.length}`); };
    if (status !== "all") add("status =", status);
    if (kind !== undefined) add("kind =", kind);
    if (loan !== undefined) add("fineract_loan_id =", loan);
    if (cursor !== undefined) add("id >", cursor);
    params.push(Number(limit) + 1);
    const result = await opts.pool.query(`select * from exceptions${where.length ? ` where ${where.join(" and ")}` : ""} order by id limit $${params.length}`, params);
    const more = result.rows.length > Number(limit);
    const items = result.rows.slice(0, Number(limit));
    return { items, nextCursor: more ? items.at(-1).id : null };
  });
  app.get<{ Params: { id: string } }>("/admin/exceptions/:id", async (req, reply) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return reply.code(400).send({ error: "invalid id" });
    const { rows } = await opts.pool.query("select * from exceptions where id = $1", [req.params.id]);
    return rows[0] ?? reply.code(404).send({ error: "not found" });
  });

  app.post<{ Params: { id: string }; Body: { note?: unknown; actor?: unknown } }>("/admin/exceptions/:id/resolve", async (req, reply) => {
    const { id } = req.params;
    const body = req.body;
    if (!/^[1-9]\d*$/.test(id) || !body || typeof body.note !== "string" || !body.note.trim() || body.note.length > 2000 || typeof body.actor !== "string" || !body.actor.trim() || body.actor.length > 200) return reply.code(400).send({ error: "valid id, actor and note are required" });
    const updated = await opts.pool.query("update exceptions set status = 'resolved', resolved_at = now(), resolved_note = $2, resolved_by = $3 where id = $1 and status = 'open' returning *", [id, body.note.trim(), body.actor.trim()]);
    if (updated.rows[0]) return updated.rows[0];
    const existing = await opts.pool.query("select * from exceptions where id = $1", [id]);
    return existing.rows[0] ?? reply.code(404).send({ error: "not found" });
  });
  for (const [kind, retry] of [["repayments", retryRepayment], ["payouts", retryPayout]] as const) {
    app.post<{ Params: { id: string } }>(`/admin/${kind}/:id/retry`, async (req, reply) => {
      if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(Number(req.params.id))) return reply.code(400).send({ error: "invalid id" });
      const result = await retry(opts.pool, Number(req.params.id));
      return result.changed ? result : reply.code(result.message.endsWith("not found") ? 404 : 409).send(result);
    });
  }
}
