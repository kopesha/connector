import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

it("does not expose admin routes without configuration", async () => {
  const app = buildApp();
  expect((await app.inject("/admin/exceptions")).statusCode).toBe(404);
  await app.close();
});

describe.skipIf(!TEST_DATABASE_URL)("admin exceptions", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    db = await createTestDb();
    await db.pool.query("insert into exceptions (kind, fineract_loan_id) values ('first', 1), ('first', 2), ('second', 1)");
  });
  afterAll(async () => { await db.cleanup(); });
  it("authenticates requests, filters, pages, and reads a single row without logging the token", async () => {
    let logs = "";
    const app = buildApp({ admin: { pool: db.pool, token: "admin-test-value" }, logStream: new Writable({ write(chunk, _encoding, done) { logs += chunk.toString(); done(); } }) });
    expect((await app.inject("/admin/exceptions")).statusCode).toBe(401);
    expect((await app.inject({ url: "/admin/exceptions", headers: { authorization: "Bearer wrong" } })).statusCode).toBe(401);
    const headers = { authorization: "Bearer admin-test-value" };
    const first = (await app.inject({ url: "/admin/exceptions?kind=first&limit=1", headers })).json();
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toBeTruthy();
    const next = (await app.inject({ url: `/admin/exceptions?kind=first&limit=1&cursor=${first.nextCursor}`, headers })).json();
    expect(next.items).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
    expect((await app.inject({ url: "/admin/exceptions?loan=1", headers })).json().items).toHaveLength(2);
    expect((await app.inject({ url: `/admin/exceptions/${first.items[0].id}`, headers })).json().kind).toBe("first");
    expect((await app.inject({ url: "/admin/exceptions?limit=0", headers })).statusCode).toBe(400);
    expect((await app.inject({ url: "/admin/exceptions/99999", headers })).statusCode).toBe(404);
    await app.close();
    expect(logs).not.toContain("admin-test-value");
  });
});
