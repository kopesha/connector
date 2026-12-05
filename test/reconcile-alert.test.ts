import { describe, expect, it, vi } from "vitest";
import { sendReconcileAlert } from "../src/reconcile/alert.js";
import { reconcile } from "../src/reconcile/engine.js";

describe("reconciliation alerts", () => {
  const clean = reconcile({ fineract: [], stellar: [], payouts: [], repayments: [] });
  const problem = { ...clean, summary: { ...clean.summary, total: 1, byStatus: { ...clean.summary.byStatus, missing_on_stellar: 1 } }, items: [{ status: "missing_on_stellar" as const, kind: "repayment" as const, note: "private note", fineract: { transactionId: "1", externalId: "secret external id", amount: "1.0000000", date: "2026-01-01" } }] };
  it("does not send clean reports or when the URL is unset", async () => {
    const send = vi.fn();
    await sendReconcileAlert(clean, "https://example.test", { send });
    await sendReconcileAlert(problem, undefined, { send });
    expect(send).not.toHaveBeenCalled();
  });
  it("sends counts and safe fields, omitting external text", async () => {
    const send = vi.fn(async () => new Response(null, { status: 204 }));
    await sendReconcileAlert(problem, "https://example.test", { send });
    expect(send).toHaveBeenCalledTimes(1);
    const body = String((send.mock.calls[0] as unknown as [string, RequestInit])[1].body);
    expect(JSON.parse(body)).toMatchObject({ summary: { total: 1 }, items: [{ status: "missing_on_stellar", fineractAmount: "1.0000000" }] });
    expect(body).not.toContain("secret external id");
    expect(body).not.toContain("private note");
  });
  it("retries and logs without exposing errors or the URL", async () => {
    const send = vi.fn(async () => { throw new Error("private endpoint"); });
    const log = vi.fn();
    await expect(sendReconcileAlert(problem, "https://private.example", { send, log })).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });
});
