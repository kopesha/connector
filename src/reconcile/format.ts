import type { Report, ReportItem } from "./types.js";

export interface ReportMeta {
  generatedAt: string;
  treasury: string;
  glAccount: { id: number; code: string; name: string };
  ignoredTopups: number;
}

export function toJson(report: Report, meta: ReportMeta): string {
  return JSON.stringify({ generatedAt: meta.generatedAt, treasury: meta.treasury, glAccount: meta.glAccount, ignoredTopups: meta.ignoredTopups, ...report }, null, 2) + "\n";
}

const html = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** An offline report; external values are text, never markup. */
export function toHtml(report: Report, meta: ReportMeta, explorerBase = "https://stellar.expert/explorer/testnet/tx"): string {
  let base: URL;
  try { base = new URL(explorerBase); } catch { throw new Error("Invalid explorer base URL"); }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error("Invalid explorer base URL");
  const txBase = base.toString().replace(/\/+$/, "");
  const counts = Object.entries(report.summary.byStatus).map(([status, count]) => `<li>${html(status)}: ${html(count)}</li>`).join("");
  const rows = report.items.filter((i) => i.status !== "matched").map((i) => {
    const tx = i.stellar ? `<a rel="noreferrer" href="${html(`${txBase}/${encodeURIComponent(i.stellar.txHash)}`)}">${html(i.stellar.txHash)}</a>` : "";
    return `<tr><td>${html(i.status)}</td><td>${html(i.kind)}</td><td>${html(i.loanId)}</td><td>${html(i.fineract?.transactionId)}</td><td>${html(i.fineract?.amount)}</td><td>${html(i.fineract?.date)}</td><td>${html(i.fineract?.externalId)}</td><td>${tx}</td><td>${html(i.stellar?.amount)}</td><td>${html(i.stellar?.counterparty)}</td><td>${html(i.note)}</td></tr>`;
  }).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Reconciliation report</title><style>body{font:16px system-ui,sans-serif;margin:2rem;color:#17202a}table{border-collapse:collapse;width:100%}th,td{border:1px solid #aaa;padding:.5rem;text-align:left;overflow-wrap:anywhere}.table{overflow-x:auto}</style></head><body><h1>Reconciliation report</h1><p>Treasury: ${html(meta.treasury)}<br>Account: ${html(meta.glAccount.code)} ${html(meta.glAccount.name)}<br>Generated: ${html(meta.generatedAt)}</p><h2>Summary</h2><ul>${counts}</ul><p>Total: ${html(report.summary.total)}; matched in: ${html(report.summary.matchedIn)}; matched out: ${html(report.summary.matchedOut)}; unmatched Fineract: ${html(report.summary.unmatchedFineract)}; unmatched Stellar: ${html(report.summary.unmatchedStellar)}; ignored topups: ${html(meta.ignoredTopups)}</p><h2>Problems</h2><div class="table"><table><thead><tr><th>Status</th><th>Kind</th><th>Loan</th><th>Fineract transaction</th><th>Fineract amount</th><th>Date</th><th>External ID</th><th>Stellar transaction</th><th>Stellar amount</th><th>Counterparty</th><th>Note</th></tr></thead><tbody>${rows}</tbody></table></div></body></html>\n`;
}

const COLUMNS = [
  "status",
  "kind",
  "loan_id",
  "fineract_transaction",
  "fineract_amount",
  "fineract_date",
  "fineract_external_id",
  "stellar_operation",
  "stellar_tx",
  "stellar_amount",
  "stellar_counterparty",
  "stellar_paid_at",
  "note",
] as const;

/**
 * One cell of CSV. Values that start with = + - or @ are read as formulas by spreadsheets, and some of
 * these fields (an external id someone typed into Fineract) come from outside, so they get a leading quote.
 */
export function csvCell(value: string | number | undefined): string {
  let s = value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const row = (i: ReportItem) => [
  i.status,
  i.kind,
  i.loanId,
  i.fineract?.transactionId,
  i.fineract?.amount,
  i.fineract?.date,
  i.fineract?.externalId,
  i.stellar?.operationId,
  i.stellar?.txHash,
  i.stellar?.amount,
  i.stellar?.counterparty,
  i.stellar?.paidAt,
  i.note,
];

export function toCsv(report: Report): string {
  return [COLUMNS.join(","), ...report.items.map((i) => row(i).map(csvCell).join(","))].join("\n") + "\n";
}

const LABEL: Record<string, string> = {
  matched: "matched",
  missing_on_stellar: "in Fineract, not on Stellar",
  missing_in_fineract: "on Stellar, not in Fineract",
  amount_mismatch: "amounts differ",
  loan_mismatch: "different loan",
};

export function toText(report: Report, meta: ReportMeta): string {
  const s = report.summary;
  const bad = report.items.filter((i) => i.status !== "matched");
  const lines = [
    `Reconciliation of ${meta.treasury}`,
    `Fineract account ${meta.glAccount.code} ${meta.glAccount.name}, ${meta.generatedAt}`,
    "",
    ...Object.entries(s.byStatus).map(([k, n]) => `  ${(LABEL[k] ?? k).padEnd(30)} ${n}`),
    "",
    `  matched in ${s.matchedIn}, matched out ${s.matchedOut}`,
    `  only in Fineract ${s.unmatchedFineract}, only on Stellar ${s.unmatchedStellar}`,
    ...(meta.ignoredTopups ? [`  (${meta.ignoredTopups} funding payments from the issuer left out)`] : []),
    "",
  ];
  if (bad.length === 0) {
    lines.push(report.items.length === 0 ? "Nothing to reconcile yet." : `All ${report.items.length} movements match.`);
  } else {
    lines.push(`${bad.length} to look at:`);
    for (const i of bad) {
      const f = i.fineract ? `Fineract ${i.fineract.transactionId} ${i.fineract.amount}` : "";
      const st = i.stellar ? `Stellar ${i.stellar.txHash.slice(0, 12)} ${i.stellar.amount}` : "";
      lines.push(`  [${LABEL[i.status]}] ${i.kind}${i.loanId !== undefined ? ` loan ${i.loanId}` : ""} ${[f, st].filter(Boolean).join(" | ")}`);
      if (i.note) lines.push(`      ${i.note}`);
    }
  }
  return lines.join("\n") + "\n";
}
