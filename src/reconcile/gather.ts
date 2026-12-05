import { loanTransactionIdOf, type FineractClient, type JournalEntry } from "@kopesha/fineract";
import { readAllPayments, type Asset, type Stellar } from "@kopesha/stellar";
import type { Pool } from "../db/pool.js";
import { toStroops } from "./amounts.js";
import type { FineractMovement, PayoutLink, ReconcileInput, RepaymentLink, StellarMovement } from "./types.js";

export interface GatherDeps {
  pool: Pool;
  fineract: Pick<FineractClient, "findGlAccountByCode" | "listAllJournalEntries" | "getLoan">;
  stellar: Pick<Stellar, "read" | "server">;
  treasury: string;
  usdc: Asset;
  /** code of the GL account that stands for the Stellar treasury in Fineract's books */
  glCode: string;
  /** Matching needs both sides even when one lies outside the requested range. */
  range?: { from?: string; to?: string };
}

export interface Gathered {
  input: ReconcileInput;
  glAccount: { id: number; code: string; name: string };
  /** USDC the issuer sent the treasury to fund it, not a loan movement so it is left out */
  ignoredTopups: number;
  range?: { from?: string; to?: string };
}

const stroopsOf = (e: JournalEntry) => toStroops(e.amount);

/** Fineract dates arrive as [y, m, d] unless asked for as text. */
export function isoDate(d: number[] | string): string {
  if (typeof d === "string") return d.slice(0, 10);
  const [y, m, day] = d as [number, number, number];
  return `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Fineract books each loan transaction as several entries. Only the one on the treasury account is
 * cash, and an undone transaction leaves an entry and its mirror, so group by transaction and net them.
 */
export async function fineractMovements(
  d: Pick<GatherDeps, "fineract">,
  entries: JournalEntry[],
): Promise<FineractMovement[]> {
  const groups = new Map<string, JournalEntry[]>();
  for (const e of entries) groups.set(e.transactionId, [...(groups.get(e.transactionId) ?? []), e]);

  const movements: FineractMovement[] = [];
  for (const [transactionId, es] of groups) {
    const net = es.reduce((sum, e) => sum + (e.entryType.value === "DEBIT" ? stroopsOf(e) : -stroopsOf(e)), 0n);
    if (net === 0n) continue;
    const first = es[0]!;
    const loanTransactionId = loanTransactionIdOf(first);
    movements.push({
      ...(first.entityType?.value === "LOAN" && first.entityId !== undefined && loanTransactionId !== undefined ? { loanId: first.entityId } : {}),
      transactionId,
      ...(loanTransactionId !== undefined ? { loanTransactionId } : {}),
      direction: net > 0n ? "in" : "out",
      stroops: net > 0n ? net : -net,
      date: isoDate(first.transactionDate),
    });
  }

  // the journal does not say what kind of transaction it was or its external id, the loan does
  const loans = [...new Set(movements.flatMap((m) => (m.loanId === undefined ? [] : [m.loanId])))];
  const known = new Map<number, Awaited<ReturnType<GatherDeps["fineract"]["getLoan"]>>["transactions"]>();
  for (const id of loans) {
    try {
      known.set(id, (await d.fineract.getLoan(id, { associations: ["transactions"] })).transactions);
    } catch {
      known.set(id, undefined);
    }
  }
  return movements.map((m) => {
    const t = known.get(m.loanId ?? -1)?.find((x) => x.id === m.loanTransactionId);
    return { ...m, ...(t?.externalId ? { externalId: t.externalId } : {}), ...(t ? { type: t.type.value } : {}) };
  });
}

export async function gather(d: GatherDeps): Promise<Gathered> {
  const gl = await d.fineract.findGlAccountByCode(d.glCode);
  if (!gl) throw new Error(`Fineract has no GL account with code ${d.glCode}`);

  const fineract = await fineractMovements(d, await d.fineract.listAllJournalEntries({ glAccountId: gl.id }));

  let ignoredTopups = 0;
  const stellar: StellarMovement[] = [];
  for (const p of await readAllPayments(d.stellar, d.treasury)) {
    if (p.direction === "in" && p.assetCode === d.usdc.getCode() && p.from === d.usdc.getIssuer()) {
      ignoredTopups++;
      continue;
    }
    stellar.push({
      operationId: p.operationId,
      txHash: p.txHash,
      direction: p.direction,
      stroops: toStroops(p.amount),
      assetCode: p.assetCode,
      ...(p.muxedId !== undefined ? { muxedId: p.muxedId } : {}),
      counterparty: p.direction === "in" ? p.from : p.to,
      paidAt: p.paidAt,
    });
  }

  const payouts: PayoutLink[] = [];
  const { rows: payoutRows } = await d.pool.query(
    "select fineract_loan_id, idempotency_key, tx_hash from payouts where status = 'confirmed' and tx_hash is not null",
  );
  for (const r of payoutRows) {
    const m = /^disburse:(\d+):(\d+)$/.exec(r.idempotency_key);
    if (m) payouts.push({ loanId: Number(r.fineract_loan_id), fineractTransactionId: Number(m[2]), txHash: r.tx_hash });
  }

  const { rows: repaymentRows } = await d.pool.query(
    "select stellar_operation_id, fineract_loan_id, fineract_transaction_id, status from repayments",
  );
  const repayments: RepaymentLink[] = repaymentRows.map((r) => ({
    operationId: r.stellar_operation_id,
    loanId: r.fineract_loan_id === null ? null : Number(r.fineract_loan_id),
    fineractTransactionId: r.fineract_transaction_id === null ? null : Number(r.fineract_transaction_id),
    status: r.status,
  }));

  return { input: { fineract, stellar, payouts, repayments }, glAccount: { id: gl.id, code: gl.glCode, name: gl.name }, ignoredTopups, ...(d.range ? { range: d.range } : {}) };
}
