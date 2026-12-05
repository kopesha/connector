import { FineractError } from "@kopesha/fineract";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exactAmount, externalIdFor, postRepayments, type PostDeps } from "../src/post-repayments.js";
import { retryRepayment } from "../src/ops/retry.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

const G = "G" + "A".repeat(55);
const M = "M" + "A".repeat(67) + "B";

describe("exactAmount", () => {
  it.each([
    ["5.0000000", 5],
    ["5.10", 5.1],
    ["0.5000000", 0.5],
    ["12", 12],
    ["100.25", 100.25],
  ])("%s is exact", (s, n) => {
    expect(exactAmount(s, 2)).toBe(n);
  });

  it.each(["1.005", "0.0000001", "5.0000001", "0.00", "0", "0.0000000"])("%s is not postable at 2 decimals", (s) => {
    expect(exactAmount(s, 2)).toBeUndefined();
  });

  it("follows the currency's decimals", () => {
    expect(exactAmount("1.005", 3)).toBe(1.005);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("posting repayments to Fineract", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.cleanup();
  });
  beforeEach(async () => {
    for (const t of ["exceptions", "repayments", "loans"]) await db.pool.query(`delete from ${t}`);
    await db.pool.query(
      `insert into loans (fineract_loan_id, fineract_client_id, status, borrower_address, muxed_address, principal)
       values (7, 1, 'disbursed', $1, $2, 25)`,
      [G, M],
    );
  });

  let n = 0;
  const addRepayment = async (over: Record<string, unknown> = {}) => {
    const r = { op: `op-${++n}`, amount: "5.0000000", status: "received", loan: 7, ...over };
    await db.pool.query(
      `insert into repayments (stellar_operation_id, stellar_tx_hash, fineract_loan_id, muxed_id, source_account, asset_code, amount, paid_at, status)
       values ($1, $2, $3, 7, $4, 'USDC', $5, '2026-12-01T00:41:06Z', $6)`,
      [r.op, `hash-of-${r.op}`, r.loan, G, r.amount, r.status],
    );
    return r.op as string;
  };
  const rows = async () => (await db.pool.query("select * from repayments order by id")).rows;
  const open = async () => (await db.pool.query("select kind, fineract_loan_id, detail from exceptions where status = 'open' order by id")).rows;

  function setup(over: Partial<PostDeps> = {}) {
    const fineract = {
      repayLoan: vi.fn(async () => ({ resourceId: 901 })),
      getLoan: vi.fn(async () => ({ transactions: [] as { id: number; externalId?: string }[] })),
    };
    return { fineract, d: { pool: db.pool, fineract, backoffSeconds: 0, ...over } as unknown as PostDeps };
  }

  it("posts a received repayment with a stable external id and the transaction hash in the note", async () => {
    const op = await addRepayment();
    const { d, fineract } = setup();
    expect(await postRepayments(d)).toBe(1);
    expect(fineract.repayLoan).toHaveBeenCalledWith(7, {
      date: new Date("2026-12-01T00:41:06Z"),
      amount: 5,
      externalId: externalIdFor(op),
      note: `Stellar transaction hash-of-${op}`,
    });
    expect((await rows())[0]).toMatchObject({ status: "posted", fineract_transaction_id: "901", error: null });
  });

  it("posts nothing twice", async () => {
    await addRepayment();
    const { d, fineract } = setup();
    await postRepayments(d);
    expect(await postRepayments(d)).toBe(0);
    expect(fineract.repayLoan).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["disbursed", true, "closed"],
    ["disbursed", false, "disbursed"],
    ["written_off", true, "written_off"],
  ])("refreshes a %s loan when closed is %s", async (initial, closed, expected) => {
    await db.pool.query("update loans set status = $1 where fineract_loan_id = 7", [initial]);
    await addRepayment();
    const { d, fineract } = setup();
    fineract.getLoan.mockResolvedValue({ status: { closedObligationsMet: closed }, transactions: [] } as never);
    await postRepayments(d);
    expect((await db.pool.query("select status from loans where fineract_loan_id = 7")).rows[0].status).toBe(expected);
    expect((await rows())[0].status).toBe("posted");
  });

  it("keeps a successful repayment posted if the loan refresh fails", async () => {
    await addRepayment();
    const { d, fineract } = setup();
    fineract.getLoan.mockRejectedValue(new Error("unavailable"));
    await postRepayments(d);
    expect((await rows())[0].status).toBe("posted");
    expect((await db.pool.query("select status from loans where fineract_loan_id = 7")).rows[0].status).toBe("disbursed");
  });

  it("posts a failed repayment after an operator retries it", async () => {
    await addRepayment({ status: "failed" });
    const id = Number((await rows())[0].id);
    expect((await retryRepayment(db.pool, id)).changed).toBe(true);
    const { d, fineract } = setup();
    await postRepayments(d);
    expect(fineract.repayLoan).toHaveBeenCalledTimes(1);
    expect((await rows())[0].status).toBe("posted");
  });

  it("posts oldest first", async () => {
    const a = await addRepayment({ amount: "1.00" });
    const b = await addRepayment({ amount: "2.00" });
    const c = await addRepayment({ amount: "3.00" });
    const { d, fineract } = setup();
    await postRepayments(d);
    expect(fineract.repayLoan.mock.calls.map((x) => (x as unknown as [number, { externalId: string }])[1].externalId)).toEqual([a, b, c].map(externalIdFor));
  });

  it("leaves alone repayments that are parked, already posted, or have no loan", async () => {
    await addRepayment({ status: "parked" });
    await addRepayment({ status: "posted" });
    await addRepayment({ loan: null });
    const { d, fineract } = setup();
    expect(await postRepayments(d)).toBe(0);
    expect(fineract.repayLoan).not.toHaveBeenCalled();
  });

  it("refuses an amount Fineract would silently round, and says so", async () => {
    await addRepayment({ amount: "1.0050000" });
    const { d, fineract } = setup();
    await postRepayments(d);
    expect(fineract.repayLoan).not.toHaveBeenCalled();
    expect((await rows())[0]).toMatchObject({ status: "parked" });
    expect((await open())[0]).toMatchObject({ kind: "amount_precision", fineract_loan_id: "7" });
  });

  it("records a rejection from Fineract as failed with its reasons, and does not try again", async () => {
    await addRepayment();
    const { d, fineract } = setup();
    fineract.repayLoan.mockRejectedValue(new FineractError(403, "Loan is not active", [{ parameterName: "id", defaultUserMessage: "not active" }]));
    await postRepayments(d);
    await postRepayments(d);
    expect(fineract.repayLoan).toHaveBeenCalledTimes(1);
    expect((await rows())[0]).toMatchObject({ status: "failed" });
    const [e] = await open();
    expect(e).toMatchObject({ kind: "post_failed" });
    expect(e!.detail).toMatchObject({ status: 403, errors: [{ parameterName: "id" }] });
  });

  it("retries a Fineract outage and posts once it is back", async () => {
    await addRepayment();
    const { d, fineract } = setup({ backoffSeconds: 60 });
    fineract.repayLoan.mockRejectedValueOnce(new FineractError(503, "unavailable"));
    await postRepayments(d);
    const [after] = await rows();
    expect(after).toMatchObject({ status: "received", post_attempts: 1 });
    expect(after.error).toContain("unavailable");

    // the backoff has passed
    await db.pool.query("update repayments set next_attempt_at = now()");
    await postRepayments(d);
    expect((await rows())[0]).toMatchObject({ status: "posted", post_attempts: 2, error: null });
    expect(await open()).toEqual([]);
  });

  it("backs off between tries without blocking the repayments behind it", async () => {
    const first = await addRepayment({ amount: "1.00" });
    await addRepayment({ amount: "2.00" });
    const { d, fineract } = setup({ backoffSeconds: 60 });
    fineract.repayLoan.mockRejectedValueOnce(new Error("network down"));
    await postRepayments(d);
    const r = await rows();
    expect(r[0]).toMatchObject({ status: "received", post_attempts: 1 });
    expect(new Date(r[0].next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(r[1].status).toBe("posted");
    expect(r[0].stellar_operation_id).toBe(first);
  });

  it("gives up after the attempt limit and raises one exception", async () => {
    await addRepayment();
    const { d, fineract } = setup({ maxAttempts: 3 });
    fineract.repayLoan.mockRejectedValue(new Error("still down"));
    await postRepayments(d);
    await postRepayments(d);
    expect(fineract.repayLoan).toHaveBeenCalledTimes(3);
    expect((await rows())[0]).toMatchObject({ status: "failed", post_attempts: 3 });
    expect(await open()).toHaveLength(1);
  });

  it("recognises a repayment an earlier try already recorded, and links to it", async () => {
    const op = await addRepayment();
    const { d, fineract } = setup();
    fineract.repayLoan.mockRejectedValueOnce(
      new FineractError(400, "Validation errors exist.", [{ userMessageGlobalisationCode: "validation.msg.loan.transaction.externalId.value.must.be.unique" }]),
    );
    fineract.getLoan.mockResolvedValueOnce({ transactions: [{ id: 33, externalId: "something else" }, { id: 44, externalId: externalIdFor(op) }] });
    await postRepayments(d);
    expect((await rows())[0]).toMatchObject({ status: "posted", fineract_transaction_id: "44" });
    expect(await open()).toEqual([]);
    expect(fineract.repayLoan).toHaveBeenCalledTimes(1);
  });

  it("flags a duplicate it cannot find a transaction for", async () => {
    await addRepayment();
    const { d, fineract } = setup();
    fineract.repayLoan.mockRejectedValueOnce(
      new FineractError(400, "Validation errors exist.", [{ userMessageGlobalisationCode: "validation.msg.loan.transaction.externalId.value.must.be.unique" }]),
    );
    await postRepayments(d);
    expect((await rows())[0].status).toBe("failed");
    expect((await open())[0]!.kind).toBe("post_failed");
  });
});
