import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

describe.skipIf(!TEST_DATABASE_URL)("admin actions", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(async () => { await db.cleanup(); });
  it("records who resolved an exception and leaves the first resolution unchanged on replay", async () => {
    const inserted = await db.pool.query("insert into exceptions (kind) values ('admin-test') returning id");
    const id = inserted.rows[0].id;
    const app = buildApp({ admin: { pool: db.pool, token: "token" } });
    const headers = { authorization: "Bearer token" };
    expect((await app.inject({ method: "POST", url: `/admin/exceptions/${id}/resolve`, payload: { actor: "Alice", note: "investigated" } })).statusCode).toBe(401);
    const first = await app.inject({ method: "POST", url: `/admin/exceptions/${id}/resolve`, headers, payload: { actor: "Alice", note: "investigated" } });
    expect(first.json()).toMatchObject({ status: "resolved", resolved_by: "Alice", resolved_note: "investigated" });
    const second = await app.inject({ method: "POST", url: `/admin/exceptions/${id}/resolve`, headers, payload: { actor: "Bob", note: "replayed" } });
    expect(second.json()).toEqual(first.json());
    expect((await app.inject({ method: "POST", url: `/admin/exceptions/${id}/resolve`, headers, payload: { actor: "", note: "x" } })).statusCode).toBe(400);
    await app.close();
  });
  it("retries a failed repayment and refuses a posted one", async () => {
    const result = await db.pool.query("insert into repayments (stellar_operation_id, stellar_tx_hash, source_account, asset_code, amount, paid_at, status) values ('admin-retry', 'hash', 'source', 'USDC', 1, now(), 'failed') returning id");
    const id = result.rows[0].id;
    const app = buildApp({ admin: { pool: db.pool, token: "token" } });
    const headers = { authorization: "Bearer token" };
    expect((await app.inject({ method: "POST", url: `/admin/repayments/${id}/retry`, headers })).statusCode).toBe(200);
    await db.pool.query("update repayments set status = 'posted' where id = $1", [id]);
    const refused = await app.inject({ method: "POST", url: `/admin/repayments/${id}/retry`, headers });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toMatch(/posted/);
    expect((await app.inject({ method: "POST", url: "/admin/payouts/99999/retry", headers })).statusCode).toBe(404);
    await app.close();
  });
});
