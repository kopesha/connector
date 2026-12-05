import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { retryPayout, retryRepayment } from "../src/ops/retry.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

describe.skipIf(!TEST_DATABASE_URL)("operator retry", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(async () => { await db.cleanup(); });

  it("resets a failed repayment once and refuses a posted or unknown repayment", async () => {
    const inserted = await db.pool.query(`insert into repayments
      (stellar_operation_id, stellar_tx_hash, source_account, asset_code, amount, paid_at, status, post_attempts)
      values ('retry-op', 'hash', 'source', 'USDC', 1, now(), 'failed', 6) returning id`);
    const id = Number(inserted.rows[0].id);
    expect((await retryRepayment(db.pool, id)).changed).toBe(true);
    expect((await db.pool.query("select status, post_attempts from repayments where id = $1", [id])).rows[0]).toEqual({ status: "received", post_attempts: 0 });
    expect((await retryRepayment(db.pool, id)).changed).toBe(false);
    await db.pool.query("update repayments set status = 'posted' where id = $1", [id]);
    expect((await retryRepayment(db.pool, id)).message).toMatch(/posted/);
    expect((await retryRepayment(db.pool, 99999)).message).toMatch(/not found/);
  });

  it("wakes only an unprocessed deferred event associated with a failed payout", async () => {
    await db.pool.query("insert into loans (fineract_loan_id, fineract_client_id, status, borrower_address, muxed_address, principal) values (7, 1, 'disbursed', $1, $2, 1)", ["G" + "A".repeat(55), "M" + "A".repeat(67) + "B"]);
    const payout = await db.pool.query("insert into payouts (fineract_loan_id, idempotency_key, destination, asset_code, amount, status) values (7, 'disburse:7:1', 'destination', 'USDC', 1, 'failed') returning id");
    const id = Number(payout.rows[0].id);
    const event = await db.pool.query("insert into webhook_events (dedupe_key, entity, action, payload, next_attempt_at) values ('one', 'LOAN', 'DISBURSE', '{}', now() + interval '1 hour') returning id");
    await db.pool.query("insert into exceptions (kind, fineract_loan_id, payout_id, event_id) values ('payout_failed', 7, $1, $2)", [id, event.rows[0].id]);
    expect((await retryPayout(db.pool, id)).changed).toBe(true);
    expect((await retryPayout(db.pool, id)).changed).toBe(false);
    await db.pool.query("update payouts set status = 'confirmed' where id = $1", [id]);
    expect((await retryPayout(db.pool, id)).message).toMatch(/confirmed/);
    expect((await retryPayout(db.pool, 99999)).message).toMatch(/not found/);
  });
});
