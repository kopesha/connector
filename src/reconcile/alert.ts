import type { Report } from "./types.js";

/** Send only fixed, non-secret report fields. Delivery errors do not affect the report. */
export async function sendReconcileAlert(report: Report, url: string | undefined, options: { send?: typeof fetch; log?: (message: string) => void } = {}): Promise<void> {
  if (!url || !Object.entries(report.summary.byStatus).some(([status, count]) => status !== "matched" && count > 0)) return;
  const data = {
    summary: report.summary,
    items: report.items.filter((item) => item.status !== "matched").slice(0, 10).map((item) => ({
      status: item.status, kind: item.kind, loanId: item.loanId,
      fineractAmount: item.fineract?.amount, stellarAmount: item.stellar?.amount,
    })),
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await (options.send ?? fetch)(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data), signal: AbortSignal.timeout(5000), redirect: "error" });
      if (response.ok) return;
    } catch { /* Log only a fixed message below, never the URL or remote error. */ }
  }
  (options.log ?? console.warn)("Reconciliation alert delivery failed after three attempts");
}
