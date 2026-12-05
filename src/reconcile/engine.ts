import { fromStroops } from "./amounts.js";
import type {
  FineractMovement,
  Kind,
  ReconcileInput,
  Report,
  ReportItem,
  Status,
  StellarMovement,
} from "./types.js";

const STELLAR_PREFIX = "stellar-";

const fineractSide = (m: FineractMovement): ReportItem["fineract"] => ({
  transactionId: m.transactionId,
  amount: fromStroops(m.stroops),
  date: m.date,
  ...(m.externalId ? { externalId: m.externalId } : {}),
  ...(m.type ? { type: m.type } : {}),
});

const stellarSide = (s: StellarMovement): ReportItem["stellar"] => ({
  operationId: s.operationId,
  txHash: s.txHash,
  amount: fromStroops(s.stroops),
  counterparty: s.counterparty,
  paidAt: s.paidAt.toISOString(),
  assetCode: s.assetCode,
});

const kindOf = (m: FineractMovement): Kind => (m.loanId === undefined ? "other" : m.direction === "out" ? "disbursement" : "repayment");

/**
 * Lines up Fineract's cash movements on the treasury account with the Stellar ledger.
 * A repayment matches by the operation id the connector put in its external id, a disbursement
 * through the connector's payout record. Anything left over on either side is a discrepancy.
 */
export function reconcile(input: ReconcileInput, range?: { from?: string; to?: string }): Report {
  const byOperation = new Map(input.stellar.map((s) => [s.operationId, s]));
  const used = new Set<string>();
  const items: ReportItem[] = [];

  const matchRepayment = (m: FineractMovement): StellarMovement | undefined => {
    if (m.externalId?.startsWith(STELLAR_PREFIX)) {
      const s = byOperation.get(m.externalId.slice(STELLAR_PREFIX.length));
      if (s) return s;
    }
    // the connector's own record covers a repayment whose external id was never set
    const link = input.repayments.find((r) => r.fineractTransactionId === m.loanTransactionId && r.loanId === m.loanId);
    return link ? byOperation.get(link.operationId) : undefined;
  };

  const matchPayout = (m: FineractMovement): StellarMovement | undefined => {
    const link = input.payouts.find((p) => p.loanId === m.loanId && p.fineractTransactionId === m.loanTransactionId);
    if (!link) return undefined;
    const inTx = input.stellar.filter((s) => s.direction === "out" && s.txHash === link.txHash && !used.has(s.operationId));
    return inTx.find((s) => s.stroops === m.stroops) ?? inTx[0];
  };

  const ordered = [...input.fineract].sort((a, b) => a.date.localeCompare(b.date) || (a.loanTransactionId ?? 0) - (b.loanTransactionId ?? 0));
  for (const m of ordered) {
    const kind = kindOf(m);
    const base = { kind, ...(m.loanId !== undefined ? { loanId: m.loanId } : {}), fineract: fineractSide(m) };
    const s = m.loanId === undefined ? undefined : m.direction === "in" ? matchRepayment(m) : matchPayout(m);

    if (!s || used.has(s.operationId)) {
      const why =
        m.loanId === undefined
          ? "an entry on the treasury account that is not a loan transaction, so there is no payment to match it with"
          : m.direction === "in"
            ? "Fineract shows cash received but no Stellar payment is linked to it"
            : "Fineract shows cash paid out but the connector has no Stellar payout for it";
      items.push({ status: "missing_on_stellar", ...base, note: why });
      continue;
    }
    used.add(s.operationId);

    let status: Status = "matched";
    let note: string | undefined;
    if (m.direction === "in" && s.muxedId !== String(m.loanId)) {
      status = "loan_mismatch";
      note = `the payment was addressed to loan ${s.muxedId ?? "none"} but Fineract booked it to loan ${m.loanId}`;
    } else if (s.stroops !== m.stroops) {
      status = "amount_mismatch";
      note = `Fineract has ${fromStroops(m.stroops)}, Stellar has ${fromStroops(s.stroops)}`;
    }
    items.push({ status, ...base, stellar: stellarSide(s), ...(note ? { note } : {}) });
  }

  for (const s of input.stellar) {
    if (used.has(s.operationId)) continue;
    const kind: Kind = s.direction === "out" ? "disbursement" : "repayment";
    let note: string;
    let loanId: number | undefined;
    if (s.direction === "in") {
      const link = input.repayments.find((r) => r.operationId === s.operationId);
      loanId = link?.loanId ?? (s.muxedId ? Number(s.muxedId) : undefined);
      note = link
        ? `the connector saw this payment and its status is ${link.status}, Fineract has no cash entry for it`
        : s.muxedId
          ? "paid to a loan address but the connector has no record of it"
          : "paid to the plain treasury address, so it was never tied to a loan";
    } else {
      const link = input.payouts.find((p) => p.txHash === s.txHash);
      loanId = link?.loanId;
      note = link
        ? `a payout for loan ${link.loanId}, Fineract has no cash entry for disbursement ${link.fineractTransactionId} (reversed?)`
        : "a payment out of the treasury that the connector did not make";
    }
    items.push({ status: "missing_in_fineract", kind, ...(loanId !== undefined ? { loanId } : {}), stellar: stellarSide(s), note });
  }

  // Match against complete history first: a pair crossing a boundary remains a pair.
  // Include a pair when either side falls within the inclusive UTC date range.
  const within = (date: string) => (!range?.from || date >= range.from) && (!range?.to || date <= range.to);
  const selected = range ? items.filter((i) => (i.fineract && within(i.fineract.date)) || (i.stellar && within(i.stellar.paidAt.slice(0, 10)))) : items;
  return { summary: summarise(selected), items: selected };
}

const toStroopsFromAmount = (a: string) => BigInt(a.replace(".", ""));

function summarise(items: ReportItem[]): Report["summary"] {
  const byStatus: Record<Status, number> = { matched: 0, missing_on_stellar: 0, missing_in_fineract: 0, amount_mismatch: 0, loan_mismatch: 0 };
  let matchedIn = 0n;
  let matchedOut = 0n;
  let unmatchedFineract = 0n;
  let unmatchedStellar = 0n;
  for (const i of items) {
    byStatus[i.status]++;
    if (i.status === "matched") {
      const v = toStroopsFromAmount(i.stellar!.amount);
      if (i.kind === "disbursement") matchedOut += v;
      else matchedIn += v;
    } else {
      if (i.status === "missing_on_stellar") unmatchedFineract += toStroopsFromAmount(i.fineract!.amount);
      else if (i.status === "missing_in_fineract") unmatchedStellar += toStroopsFromAmount(i.stellar!.amount);
      else {
        unmatchedFineract += toStroopsFromAmount(i.fineract!.amount);
        unmatchedStellar += toStroopsFromAmount(i.stellar!.amount);
      }
    }
  }
  return {
    total: items.length,
    byStatus,
    matchedIn: fromStroops(matchedIn),
    matchedOut: fromStroops(matchedOut),
    unmatchedFineract: fromStroops(unmatchedFineract),
    unmatchedStellar: fromStroops(unmatchedStellar),
  };
}
