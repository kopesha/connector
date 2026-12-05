import type { Report, ReportItem } from "./types.js";

export interface ReportMeta {
  generatedAt: string;
  treasury: string;
  glAccount: { id: number; code: string; name: string };
  ignoredTopups: number;
  range?: { from?: string; to?: string };
}

export function toJson(report: Report, meta: ReportMeta): string {
  return JSON.stringify({ generatedAt: meta.generatedAt, treasury: meta.treasury, glAccount: meta.glAccount, ignoredTopups: meta.ignoredTopups, ...(meta.range ? { range: meta.range } : {}), ...report }, null, 2) + "\n";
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

export function toCsv(report: Report, meta?: ReportMeta): string {
  const range = meta?.range;
  return [[...COLUMNS, ...(range ? ["range_from", "range_to"] : [])].join(","), ...report.items.map((i) => [...row(i), ...(range ? [range.from, range.to] : [])].map(csvCell).join(","))].join("\n") + "\n";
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
    ...(meta.range ? [`UTC range: ${meta.range.from ?? "beginning"} to ${meta.range.to ?? "present"}`] : []),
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
