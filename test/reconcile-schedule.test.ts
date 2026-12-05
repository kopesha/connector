import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { storeReconciliationRun } from "../src/reconcile/schedule.js";
import { reconcile } from "../src/reconcile/engine.js";
import { gather } from "../src/reconcile/gather.js";
import { createLoop } from "../src/loop.js";
import { Asset, TESTNET, createStellar } from "@kopesha/stellar";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

describe.skipIf(!TEST_DATABASE_URL)("scheduled reconciliation", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(async () => { await db.cleanup(); });

  it("stores results and sanitized failures, prunes old runs, and serves the latest behind a token", async () => {
    const report = reconcile({ fineract: [], stellar: [], payouts: [], repayments: [] });
    await db.pool.query("insert into reconciliation_runs (created_at, error) values (now() - interval '100 days', 'old')");
    await storeReconciliationRun(db.pool, async () => report, 90);
    let rows = (await db.pool.query("select * from reconciliation_runs order by id")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].summary).toEqual(report.summary);
    await storeReconciliationRun(db.pool, async () => { throw new Error("secret credential"); }, 90);
    await storeReconciliationRun(db.pool, async () => report, 90);
    rows = (await db.pool.query("select * from reconciliation_runs order by id")).rows;
    expect(rows).toHaveLength(3);
    expect(rows[1].error).toBe("Reconciliation failed");
    expect(JSON.stringify(rows)).not.toContain("secret credential");
    const app = buildApp({ admin: { pool: db.pool, token: "test-token" } });
    expect((await app.inject("/admin/reconciliation/latest")).statusCode).toBe(401);
    const result = await app.inject({ url: "/admin/reconciliation/latest", headers: { authorization: "Bearer test-token" } });
    expect(result.json().summary).toEqual(report.summary);
    await app.close();
  });

  it("runs gather with stubbed ledgers and continues after a failed run", async () => {
    const treasury = "GADI6NKSRUO3IUGSD4UZM2A3DIACU3YDMMFV5K3RJIL6CNARJYXUPFMY";
    const issuer = "GCDYQWHRGYAWE3YOAF4MZVV4K3IN7XRK7JOEDA7SIS6Q7YMEGM46IUHM";
    const b = { forAccount: () => b, cursor: () => b, order: () => b, limit: () => b, call: async () => ({ records: [] }) };
    const stellar = createStellar({ ...TESTNET, server: { payments: () => b } as never });
    const fineract = { findGlAccountByCode: async () => ({ id: 1, glCode: "11000", name: "Treasury" }), listAllJournalEntries: async () => [], getLoan: async () => { throw new Error("unexpected"); } };
    let fail = true;
    const loop = createLoop(() => storeReconciliationRun(db.pool, async () => {
      if (fail) { fail = false; throw new Error("offline"); }
      const result = await gather({ pool: db.pool, stellar, fineract: fineract as never, treasury, usdc: new Asset("USDC", issuer), glCode: "11000" });
      return reconcile(result.input);
    }, 90), 1000, () => { throw new Error("loop should continue"); });
    await loop.tick();
    await loop.tick();
    const { rows } = await db.pool.query("select error, summary from reconciliation_runs order by id desc limit 2");
    expect(rows[0].summary.total).toBe(0);
    expect(rows[1].error).toBe("Reconciliation failed");
    await loop.stop();
  });
});
