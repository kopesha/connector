import { fetchInboundPayments, latestCursor, type Asset, type IncomingPayment, type Stellar } from "@kopesha/stellar";
import type { Pool } from "./db/pool.js";
import { SAVINGS_BIT } from "./savings.js";

export const CURSOR_NAME = "treasury_payments";

export interface ListenerDeps {
  pool: Pool;
  stellar: Pick<Stellar, "read" | "server">;
  /** the account whose incoming payments are repayments */
  treasury: string;
  usdc: Asset;
  /** first run only: start from the newest payment, or replay the whole account history */
  startFrom?: "now" | "beginning";
  pageSize?: number;
}

async function getCursor(pool: Pool): Promise<string | undefined> {
  const { rows } = await pool.query("select cursor from stream_cursors where name = $1", [CURSOR_NAME]);
  return rows[0]?.cursor;
}

const saveCursor = (q: Pick<Pool, "query">, cursor: string) =>
  q.query(
    `insert into stream_cursors (name, cursor) values ($1, $2)
     on conflict (name) do update set cursor = excluded.cursor, updated_at = now()`,
    [CURSOR_NAME, cursor],
  );

type Q = Pick<Pool, "query">;

async function raise(q: Q, kind: string, repaymentId: number, loanId: number | null, detail: Record<string, unknown>) {
  await q.query(
    `insert into exceptions (kind, fineract_loan_id, repayment_id, detail) values ($1, $2, $3, $4) on conflict do nothing`,
    [kind, loanId, repaymentId, JSON.stringify(detail)],
  );
}

/**
 * Records one incoming payment, once. The Horizon operation id is the identity, so reading the same
 * payment again does nothing. Returns false when it was already known.
 */
export async function ingest(q: Q, d: Pick<ListenerDeps, "treasury" | "usdc">, p: IncomingPayment): Promise<boolean> {
  // the lender's own top ups from the issuer are not repayments
  if (p.assetCode === d.usdc.getCode() && p.from === d.usdc.getIssuer()) return false;

  if (p.muxedId !== undefined && /^\d+$/.test(p.muxedId) && BigInt(p.muxedId) >= SAVINGS_BIT) {
    const savingsId = BigInt(p.muxedId) - SAVINGS_BIT;
    const { rows: accounts } = await q.query("select fineract_savings_id from savings_accounts where fineract_savings_id = $1 and muxed_address = $2", [savingsId.toString(), p.toMuxed]);
    if (accounts[0] && p.assetCode === d.usdc.getCode() && p.assetIssuer === d.usdc.getIssuer()) {
      const inserted = await q.query(`insert into savings_deposits (stellar_operation_id, stellar_tx_hash, fineract_savings_id, amount, paid_at)
        values ($1,$2,$3,$4,$5) on conflict (stellar_operation_id) do nothing returning id`, [p.operationId, p.txHash, savingsId.toString(), p.amount, p.paidAt]);
      return Boolean(inserted.rows[0]);
    }
    const { rows } = await q.query(`insert into repayments (stellar_operation_id, stellar_tx_hash, fineract_loan_id, muxed_id, source_account, asset_code, amount, paid_at, status)
      values ($1,$2,null,$3,$4,$5,$6,$7,'parked') on conflict (stellar_operation_id) do nothing returning id`, [p.operationId, p.txHash, p.muxedId, p.from, p.assetCode, p.amount, p.paidAt]);
    if (!rows[0]) return false;
    await raise(q, accounts[0] ? "wrong_asset" : "unknown_savings", Number(rows[0].id), null, { muxedId: p.muxedId, txHash: p.txHash });
    return true;
  }

  let loanId: number | null = null;
  let status: "received" | "parked" = "parked";
  let problem: { kind: string; detail: Record<string, unknown> } | undefined;

  if (p.muxedId === undefined) {
    problem = { kind: "unattributed_payment", detail: { reason: "paid to the plain treasury address, so no loan can be told" } };
  } else {
    const { rows } = await q.query("select fineract_loan_id from loans where fineract_loan_id = $1 and muxed_address = $2", [p.muxedId, p.toMuxed]);
    if (rows[0]) loanId = Number(rows[0].fineract_loan_id);
    else problem = { kind: "unknown_loan", detail: { muxedId: p.muxedId, toMuxed: p.toMuxed } };
  }
  if (!problem && (p.assetCode !== d.usdc.getCode() || p.assetIssuer !== d.usdc.getIssuer())) {
    problem = { kind: "wrong_asset", detail: { assetCode: p.assetCode, assetIssuer: p.assetIssuer } };
  }
  if (!problem) status = "received";

  const { rows } = await q.query(
    `insert into repayments (stellar_operation_id, stellar_tx_hash, fineract_loan_id, muxed_id, source_account,
                             asset_code, amount, paid_at, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (stellar_operation_id) do nothing
     returning id`,
    [p.operationId, p.txHash, loanId, p.muxedId ?? null, p.from, p.assetCode, p.amount, p.paidAt, status],
  );
  if (!rows[0]) return false;
  if (problem) {
    await raise(q, problem.kind, Number(rows[0].id), loanId, {
      ...problem.detail,
      amount: p.amount,
      asset: p.assetCode,
      from: p.from,
      txHash: p.txHash,
      ...(p.sent ? { sent: p.sent } : {}),
    });
  }
  return true;
}

export interface PollResult {
  /** payments newly recorded */
  ingested: number;
  /** operations looked at, payments or not */
  scanned: number;
}

/** Reads everything new on the treasury and records it. The cursor moves in the same transaction as the rows. */
export async function pollRepayments(d: ListenerDeps): Promise<PollResult> {
  const pageSize = d.pageSize ?? 200;
  let cursor = await getCursor(d.pool);

  if (cursor === undefined) {
    cursor = d.startFrom === "beginning" ? "0" : await latestCursor(d.stellar, d.treasury);
    await saveCursor(d.pool, cursor);
  }

  const result: PollResult = { ingested: 0, scanned: 0 };
  for (;;) {
    const page = await fetchInboundPayments(d.stellar, d.treasury, { cursor, limit: pageSize });
    if (page.scanned === 0) break;

    const client = await d.pool.connect();
    try {
      await client.query("begin");
      for (const p of page.payments) if (await ingest(client, d, p)) result.ingested++;
      await saveCursor(client, page.nextCursor);
      await client.query("commit");
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }

    result.scanned += page.scanned;
    cursor = page.nextCursor;
    if (page.scanned < pageSize) break;
  }
  return result;
}
