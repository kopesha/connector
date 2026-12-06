import { Asset, decodeMuxed, Keypair, muxedAddressForLoan, type IncomingPayment } from "@kopesha/stellar";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSavingsActivationHandler, muxedAddressForSavings, postSavingsDeposits, savingsMuxedId, SAVINGS_BIT } from "../src/savings.js";
import { ingest } from "../src/repayments.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

it("keeps loan and savings address spaces separate", () => {
  const treasury = Keypair.random().publicKey();
  expect(muxedAddressForSavings(treasury, 5)).not.toBe(muxedAddressForLoan(treasury, 5));
  expect(decodeMuxed(muxedAddressForSavings(treasury, 5)).id).toBe(SAVINGS_BIT + 5n);
  expect(() => savingsMuxedId(0)).toThrow();
  expect(() => savingsMuxedId(SAVINGS_BIT)).toThrow();
  expect(() => savingsMuxedId("1.5")).toThrow();
});

describe.skipIf(!TEST_DATABASE_URL)("savings deposits", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  const treasury = Keypair.random().publicKey(), borrower = Keypair.random().publicKey(), issuer = Keypair.random().publicKey();
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(async () => { await db.cleanup(); });

  it("activates savings, routes loan 5 and savings 5 separately, and books a deposit only once", async () => {
    const notes: { note: string }[] = [];
    const api = vi.fn(async (method: string, path: string, opts?: { body?: { note?: string } }) => {
      if (method === "GET" && path.endsWith("/notes")) return notes;
      if (method === "GET") return { clientId: 8, currency: { code: "USD" }, status: { active: true } };
      if (path.endsWith("/notes")) { notes.push({ note: opts?.body?.note ?? "" }); return { resourceId: 1 }; }
      return { resourceId: 99 };
    });
    const fineract = { request: api, getDatatableRow: async () => ({ stellar_address: borrower }) };
    const activate = createSavingsActivationHandler({ pool: db.pool, fineract: fineract as never, treasury, addressTable: "stellar_client" });
    const event = { id: 1, entity: "SAVINGSACCOUNT", action: "ACTIVATE", attempts: 1, payload: { response: { resourceId: 5 } } };
    await activate(event); await activate(event);
    expect(notes).toHaveLength(1);
    expect(api.mock.calls.some(([method, path]) => method === "POST" && path === "/savings/5/notes")).toBe(true);
    const loanAddress = muxedAddressForLoan(treasury, 5), savingsAddress = muxedAddressForSavings(treasury, 5);
    await db.pool.query("insert into loans (fineract_loan_id, fineract_client_id, status, borrower_address, muxed_address, principal) values (5, 8, 'disbursed', $1, $2, 5)", [borrower, loanAddress]);
    const p: IncomingPayment = { operationId: "savings-1", cursor: "1", kind: "payment", txHash: "hash", from: borrower, to: treasury, muxedId: savingsMuxedId(5).toString(), toMuxed: savingsAddress, assetCode: "USDC", assetIssuer: issuer, amount: "5.0000000", paidAt: new Date("2026-01-01T00:00:00Z") };
    const deps = { treasury, usdc: new Asset("USDC", issuer) };
    expect(await ingest(db.pool, deps, p)).toBe(true);
    expect(await ingest(db.pool, deps, p)).toBe(false);
    await ingest(db.pool, deps, { ...p, operationId: "loan-1", muxedId: "5", toMuxed: loanAddress });
    await postSavingsDeposits({ pool: db.pool, fineract: fineract as never, paymentTypeId: 1 });
    await postSavingsDeposits({ pool: db.pool, fineract: fineract as never, paymentTypeId: 1 });
    expect((await db.pool.query("select status, fineract_transaction_id from savings_deposits")).rows).toEqual([{ status: "posted", fineract_transaction_id: "99" }]);
    expect((await db.pool.query("select fineract_loan_id from repayments")).rows[0].fineract_loan_id).toBe("5");
    const deposits = api.mock.calls.filter((call) => call[0] === "POST" && call[1].endsWith("/transactions"));
    expect(deposits).toHaveLength(1);
    expect(deposits[0]![2]).toMatchObject({ body: { externalId: "stellar-savings-1", paymentTypeId: 1 } });
  });

  it("checks an uncertain successful deposit before retrying", async () => {
    await db.pool.query("insert into savings_accounts (fineract_savings_id, fineract_client_id, borrower_address, muxed_address) values (6, 8, $1, $2)", [borrower, muxedAddressForSavings(treasury, 6)]);
    await db.pool.query("insert into savings_deposits (stellar_operation_id, stellar_tx_hash, fineract_savings_id, amount, paid_at) values ('uncertain', 'hash', 6, 1, now())");
    const request = vi.fn(async (method: string) => { if (method === "POST") throw new Error("response lost"); return { id: 123 }; });
    await postSavingsDeposits({ pool: db.pool, fineract: { request } as never, paymentTypeId: 1 });
    await db.pool.query("update savings_deposits set next_attempt_at = now() where stellar_operation_id = 'uncertain'");
    await postSavingsDeposits({ pool: db.pool, fineract: { request } as never, paymentTypeId: 1 });
    expect((await db.pool.query("select status, fineract_transaction_id from savings_deposits where stellar_operation_id = 'uncertain'")).rows[0]).toEqual({ status: "posted", fineract_transaction_id: "123" });
    expect(request.mock.calls.filter(([method]) => method === "POST")).toHaveLength(1);
  });

  it("marks an abandoned final attempt for investigation after its lease expires", async () => {
    await db.pool.query("insert into savings_accounts (fineract_savings_id, fineract_client_id, borrower_address, muxed_address) values (9, 8, $1, $2)", [borrower, muxedAddressForSavings(treasury, 9)]);
    await db.pool.query("insert into savings_deposits (stellar_operation_id, stellar_tx_hash, fineract_savings_id, amount, paid_at, post_attempts, next_attempt_at) values ('abandoned', 'hash', 9, 1, now(), 6, now() - interval '1 minute')");
    const request = vi.fn();
    await postSavingsDeposits({ pool: db.pool, fineract: { request } as never, paymentTypeId: 1 });
    expect((await db.pool.query("select status, error from savings_deposits where stellar_operation_id = 'abandoned'")).rows[0]).toEqual({ status: "failed", error: "Fineract deposit could not be confirmed" });
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses a deposit amount Fineract would round", async () => {
    await db.pool.query("insert into savings_accounts (fineract_savings_id, fineract_client_id, borrower_address, muxed_address) values (7, 8, $1, $2)", [borrower, muxedAddressForSavings(treasury, 7)]);
    await db.pool.query("insert into savings_deposits (stellar_operation_id, stellar_tx_hash, fineract_savings_id, amount, paid_at) values ('precision', 'hash', 7, 1.001, now())");
    const request = vi.fn();
    await postSavingsDeposits({ pool: db.pool, fineract: { request } as never, paymentTypeId: 1 });
    expect((await db.pool.query("select status, error from savings_deposits where stellar_operation_id = 'precision'")).rows[0]).toEqual({ status: "failed", error: "amount is not exact to two decimals" });
    expect(request).not.toHaveBeenCalled();
  });
});
