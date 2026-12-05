import { describe, expect, it } from "vitest";
import { fromStroops, toStroops } from "../src/reconcile/amounts.js";
import { reconcile } from "../src/reconcile/engine.js";
import type { FineractMovement, PayoutLink, ReconcileInput, RepaymentLink, StellarMovement } from "../src/reconcile/types.js";

const S = (n: number | string) => toStroops(n);

const inFineract = (o: Partial<FineractMovement> & { loanTransactionId: number }): FineractMovement => ({
  loanId: 7,
  transactionId: `L${o.loanTransactionId}`,
  direction: "in",
  stroops: S(5),
  date: "2026-12-01",
  type: "Repayment",
  ...o,
});
const outFineract = (o: Partial<FineractMovement> & { loanTransactionId: number }): FineractMovement => ({
  loanId: 7,
  transactionId: `L${o.loanTransactionId}`,
  direction: "out",
  stroops: S(25),
  date: "2026-12-01",
  type: "Disbursement",
  ...o,
});
const stellarIn = (op: string, o: Partial<StellarMovement> = {}): StellarMovement => ({
  operationId: op,
  txHash: `hash-${op}`,
  direction: "in",
  stroops: S(5),
  assetCode: "USDC",
  muxedId: "7",
  counterparty: "GBORROWER",
  paidAt: new Date("2026-12-01T10:00:00Z"),
  ...o,
});
const stellarOut = (op: string, tx: string, o: Partial<StellarMovement> = {}): StellarMovement => ({
  operationId: op,
  txHash: tx,
  direction: "out",
  stroops: S(25),
  assetCode: "USDC",
  counterparty: "GBORROWER",
  paidAt: new Date("2026-12-01T09:00:00Z"),
  ...o,
});

const run = (o: Partial<ReconcileInput>) => reconcile({ fineract: [], stellar: [], payouts: [], repayments: [], ...o });
const statuses = (o: Partial<ReconcileInput>) => run(o).items.map((i) => i.status);

it("includes boundary-crossing pairs and excludes movements entirely outside the range", () => {
  const input: ReconcileInput = {
    fineract: [inFineract({ loanTransactionId: 1, date: "2026-12-01", externalId: "stellar-edge" }), inFineract({ loanTransactionId: 2, date: "2026-11-01" })],
    stellar: [stellarIn("edge", { paidAt: new Date("2026-11-30T23:59:59Z") })], payouts: [], repayments: [],
  };
  const report = reconcile(input, { from: "2026-12-01", to: "2026-12-31" });
  expect(report.items).toHaveLength(1);
  expect(report.items[0]).toMatchObject({ status: "matched", stellar: { operationId: "edge" } });
  expect(report.summary.byStatus.matched).toBe(1);
  expect(reconcile(input, { from: "2027-01-01" }).items).toEqual([]);
});

describe("amounts", () => {
  it("round trips through stroops exactly", () => {
    for (const a of ["0.0000001", "5.0000000", "12345.6789012", "100.2500000"]) expect(fromStroops(toStroops(a))).toBe(a);
    expect(fromStroops(toStroops(25))).toBe("25.0000000");
    expect(fromStroops(-50_000_000n)).toBe("-5.0000000");
  });
});

describe("everything agrees", () => {
  const input: Partial<ReconcileInput> = {
    fineract: [outFineract({ loanTransactionId: 1 }), inFineract({ loanTransactionId: 3, externalId: "stellar-op1" }), inFineract({ loanTransactionId: 5, externalId: "stellar-op2", stroops: S(2) })],
    stellar: [stellarOut("o0", "tx-pay"), stellarIn("op1"), stellarIn("op2", { stroops: S(2) })],
    payouts: [{ loanId: 7, fineractTransactionId: 1, txHash: "tx-pay" }],
  };

  it("matches a payout, a direct repayment and a path repayment", () => {
    const r = run(input);
    expect(r.items.map((i) => i.status)).toEqual(["matched", "matched", "matched"]);
    expect(r.items.map((i) => i.kind)).toEqual(["disbursement", "repayment", "repayment"]);
    expect(r.summary).toMatchObject({ total: 3, matchedIn: "7.0000000", matchedOut: "25.0000000", unmatchedFineract: "0.0000000", unmatchedStellar: "0.0000000" });
    expect(r.summary.byStatus.matched).toBe(3);
  });

  it("carries both sides of each match", () => {
    const [d, rep] = run(input).items;
    expect(d).toMatchObject({ loanId: 7, fineract: { transactionId: "L1", amount: "25.0000000", type: "Disbursement" }, stellar: { operationId: "o0", txHash: "tx-pay", counterparty: "GBORROWER" } });
    expect(rep!.stellar).toMatchObject({ operationId: "op1", assetCode: "USDC", paidAt: "2026-12-01T10:00:00.000Z" });
    expect(d!.note).toBeUndefined();
  });

  it("reports nothing for an empty ledger and an empty book", () => {
    expect(run({}).summary.total).toBe(0);
  });
});

describe("Fineract says money moved, Stellar does not", () => {
  it("flags a repayment whose payment is not on the ledger", () => {
    const r = run({ fineract: [inFineract({ loanTransactionId: 3, externalId: "stellar-gone" })] });
    expect(r.items[0]).toMatchObject({ status: "missing_on_stellar", kind: "repayment", loanId: 7 });
    expect(r.items[0]!.note).toContain("no Stellar payment is linked");
    expect(r.summary).toMatchObject({ unmatchedFineract: "5.0000000", unmatchedStellar: "0.0000000" });
  });

  it("flags a cash repayment typed in by hand, which has no external id", () => {
    expect(statuses({ fineract: [inFineract({ loanTransactionId: 3 })], stellar: [stellarIn("op1")] })).toEqual(["missing_on_stellar", "missing_in_fineract"]);
  });

  it("flags a disbursement with no payout, and one whose payout is not on the ledger", () => {
    expect(statuses({ fineract: [outFineract({ loanTransactionId: 1 })] })).toEqual(["missing_on_stellar"]);
    const r = run({ fineract: [outFineract({ loanTransactionId: 1 })], payouts: [{ loanId: 7, fineractTransactionId: 1, txHash: "tx-lost" }] });
    expect(r.items[0]).toMatchObject({ status: "missing_on_stellar", kind: "disbursement" });
  });

  it("flags an entry on the treasury account that is not a loan transaction", () => {
    const r = run({ fineract: [{ transactionId: "M3", direction: "out", stroops: S(100), date: "2026-12-01" }] });
    expect(r.items[0]).toMatchObject({ status: "missing_on_stellar", kind: "other" });
    expect(r.items[0]).not.toHaveProperty("loanId");
    expect(r.items[0]!.note).toContain("not a loan transaction");
  });
});

describe("Stellar shows money moved, Fineract does not", () => {
  it("explains a payment the connector saw but never posted, by its status", () => {
    const repayments: RepaymentLink[] = [{ operationId: "op1", loanId: 7, fineractTransactionId: null, status: "failed" }];
    const r = run({ stellar: [stellarIn("op1")], repayments });
    expect(r.items[0]).toMatchObject({ status: "missing_in_fineract", kind: "repayment", loanId: 7 });
    expect(r.items[0]!.note).toContain("status is failed");
  });

  it("flags a payment to a loan address the connector never recorded", () => {
    const r = run({ stellar: [stellarIn("op1", { muxedId: "9" })] });
    expect(r.items[0]).toMatchObject({ status: "missing_in_fineract", loanId: 9 });
    expect(r.items[0]!.note).toContain("no record");
  });

  it("flags a payment to the plain treasury address", () => {
    const r = run({ stellar: [stellarIn("op1", { muxedId: undefined })] });
    expect(r.items[0]).toMatchObject({ status: "missing_in_fineract" });
    expect(r.items[0]).not.toHaveProperty("loanId");
    expect(r.items[0]!.note).toContain("plain treasury address");
  });

  it("flags a payout Fineract has no cash entry for, and a payment out the connector did not make", () => {
    const payouts: PayoutLink[] = [{ loanId: 7, fineractTransactionId: 1, txHash: "tx-pay" }];
    const r = run({ stellar: [stellarOut("o0", "tx-pay"), stellarOut("o1", "tx-other")], payouts });
    expect(r.items.map((i) => i.status)).toEqual(["missing_in_fineract", "missing_in_fineract"]);
    expect(r.items[0]).toMatchObject({ kind: "disbursement", loanId: 7 });
    expect(r.items[0]!.note).toContain("reversed");
    expect(r.items[1]!.note).toContain("did not make");
    expect(r.summary.unmatchedStellar).toBe("50.0000000");
  });
});

describe("both sides exist but disagree", () => {
  it("flags a different amount, exactly", () => {
    const r = run({ fineract: [inFineract({ loanTransactionId: 3, externalId: "stellar-op1", stroops: S("5.00") })], stellar: [stellarIn("op1", { stroops: S("5.0000001") })] });
    expect(r.items[0]).toMatchObject({ status: "amount_mismatch", note: "Fineract has 5.0000000, Stellar has 5.0000001" });
    expect(r.summary.unmatchedFineract).toBe("5.0000000");
    expect(r.summary.unmatchedStellar).toBe("5.0000001");
    expect(r.summary.matchedIn).toBe("0.0000000");
  });

  it("flags a repayment booked to a different loan than the one it was paid to", () => {
    const r = run({ fineract: [inFineract({ loanTransactionId: 3, loanId: 8, externalId: "stellar-op1" })], stellar: [stellarIn("op1", { muxedId: "7" })] });
    expect(r.items[0]).toMatchObject({ status: "loan_mismatch", loanId: 8 });
    expect(r.items[0]!.note).toContain("addressed to loan 7");
  });

  it("flags a matched repayment that was a plain payment with no loan address", () => {
    const r = run({ fineract: [inFineract({ loanTransactionId: 3, externalId: "stellar-op1" })], stellar: [stellarIn("op1", { muxedId: undefined })] });
    expect(r.items[0]).toMatchObject({ status: "loan_mismatch" });
    expect(r.items[0]!.note).toContain("loan none");
  });
});

describe("how things are matched", () => {
  it("falls back on the connector's own record when a repayment has no external id", () => {
    const r = run({
      fineract: [inFineract({ loanTransactionId: 3 })],
      stellar: [stellarIn("op1")],
      repayments: [{ operationId: "op1", loanId: 7, fineractTransactionId: 3, status: "posted" }],
    });
    expect(r.items.map((i) => i.status)).toEqual(["matched"]);
  });

  it("never lets one Stellar payment settle two Fineract entries", () => {
    const r = run({
      fineract: [inFineract({ loanTransactionId: 3, externalId: "stellar-op1" }), inFineract({ loanTransactionId: 4, externalId: "stellar-op1" })],
      stellar: [stellarIn("op1")],
    });
    expect(r.items.map((i) => i.status).sort()).toEqual(["matched", "missing_on_stellar"]);
  });

  it("picks the operation with the right amount when a payout transaction has several", () => {
    const r = run({
      fineract: [outFineract({ loanTransactionId: 1, stroops: S(25) })],
      stellar: [stellarOut("a", "tx-multi", { stroops: S(10) }), stellarOut("b", "tx-multi", { stroops: S(25) })],
      payouts: [{ loanId: 7, fineractTransactionId: 1, txHash: "tx-multi" }],
    });
    const matched = r.items.find((i) => i.status === "matched")!;
    expect(matched.stellar!.operationId).toBe("b");
    expect(r.items.find((i) => i.status === "missing_in_fineract")!.stellar!.operationId).toBe("a");
  });

  it("matches payouts per disbursement of the same loan", () => {
    const r = run({
      fineract: [outFineract({ loanTransactionId: 1, stroops: S(25) }), outFineract({ loanTransactionId: 6, stroops: S(10), date: "2026-12-02" })],
      stellar: [stellarOut("a", "tx-1", { stroops: S(25) }), stellarOut("b", "tx-2", { stroops: S(10) })],
      payouts: [
        { loanId: 7, fineractTransactionId: 1, txHash: "tx-1" },
        { loanId: 7, fineractTransactionId: 6, txHash: "tx-2" },
      ],
    });
    expect(r.items.every((i) => i.status === "matched")).toBe(true);
  });

  it("lists Fineract entries oldest first, then what only Stellar has", () => {
    const r = run({
      fineract: [inFineract({ loanTransactionId: 9, date: "2026-12-03" }), inFineract({ loanTransactionId: 2, date: "2026-12-01" })],
      stellar: [stellarIn("zzz")],
    });
    expect(r.items.map((i) => i.fineract?.transactionId ?? "stellar")).toEqual(["L2", "L9", "stellar"]);
  });

  it("totals a messy book correctly", () => {
    const r = run({
      fineract: [
        outFineract({ loanTransactionId: 1 }),
        inFineract({ loanTransactionId: 3, externalId: "stellar-op1" }),
        inFineract({ loanTransactionId: 4, externalId: "stellar-gone", stroops: S(3) }),
      ],
      stellar: [stellarOut("o0", "tx-pay"), stellarIn("op1"), stellarIn("stray", { stroops: S(1) })],
      payouts: [{ loanId: 7, fineractTransactionId: 1, txHash: "tx-pay" }],
    });
    expect(r.summary.byStatus).toEqual({ matched: 2, missing_on_stellar: 1, missing_in_fineract: 1, amount_mismatch: 0, loan_mismatch: 0 });
    expect(r.summary).toMatchObject({ matchedOut: "25.0000000", matchedIn: "5.0000000", unmatchedFineract: "3.0000000", unmatchedStellar: "1.0000000" });
  });
});
