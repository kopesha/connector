import { FineractError, type FineractClient } from "@kopesha/fineract";
import type { Pool } from "./db/pool.js";
import { raiseException } from "./exceptions.js";

export interface PostDeps {
  pool: Pool;
  fineract: Pick<FineractClient, "repayLoan" | "getLoan">;
  /** decimals the loan currency holds, Fineract rounds anything finer without telling anyone */
  decimals?: number;
  maxAttempts?: number;
  /** seconds, multiplied by attempts squared */
  backoffSeconds?: number;
}

interface Row {
  id: string;
  stellar_operation_id: string;
  stellar_tx_hash: string;
  fineract_loan_id: string;
  amount: string;
  paid_at: Date;
  post_attempts: number;
}

/** The id Fineract sees on the transaction. Fineract refuses a repeat, which is what makes retries safe. */
export const externalIdFor = (operationId: string) => `stellar-${operationId}`;

/** The amount as a number if it is exact at this many decimals, otherwise undefined. */
export function exactAmount(amount: string, decimals: number): number | undefined {
  const [whole = "0", frac = ""] = amount.split(".");
  const trimmed = frac.replace(/0+$/, "");
  if (trimmed.length > decimals) return undefined;
  const n = Number(`${whole}.${trimmed || "0"}`);
  return n > 0 ? n : undefined;
}

const DUPLICATE = "validation.msg.loan.transaction.externalId.value.must.be.unique";
const isDuplicate = (e: FineractError) => e.errors.some((f) => f.userMessageGlobalisationCode === DUPLICATE);

async function claim(d: PostDeps, maxAttempts: number): Promise<Row | undefined> {
  const { rows } = await d.pool.query(
    `update repayments set post_attempts = post_attempts + 1, updated_at = now()
     where id = (
       select id from repayments
       where status = 'received' and fineract_loan_id is not null and next_attempt_at <= now() and post_attempts < $1
       order by id limit 1 for update skip locked)
     returning id, stellar_operation_id, stellar_tx_hash, fineract_loan_id, amount, paid_at, post_attempts`,
    [maxAttempts],
  );
  return rows[0];
}

async function park(d: PostDeps, r: Row, kind: string, status: "parked" | "failed", error: string, detail: Record<string, unknown>) {
  await d.pool.query("update repayments set status = $2, error = $3, updated_at = now() where id = $1", [r.id, status, error]);
  await raiseException(d.pool, {
    kind,
    fineractLoanId: Number(r.fineract_loan_id),
    repaymentId: Number(r.id),
    detail: { amount: r.amount, txHash: r.stellar_tx_hash, ...detail },
  });
}

async function posted(d: PostDeps, r: Row, transactionId: number) {
  await d.pool.query(
    "update repayments set status = 'posted', fineract_transaction_id = $2, error = null, updated_at = now() where id = $1",
    [r.id, transactionId],
  );
  // Booking succeeded; a failed status refresh must never retry the repayment.
  try {
    const loan = await d.fineract.getLoan(Number(r.fineract_loan_id));
    if (loan.status?.closedObligationsMet) {
      await d.pool.query("update loans set status = 'closed', updated_at = now() where fineract_loan_id = $1 and status = 'disbursed'", [r.fineract_loan_id]);
    }
  } catch {
    console.warn(`Could not refresh status for loan ${r.fineract_loan_id} after repayment`);
  }
}

async function postOne(d: PostDeps, r: Row, decimals: number, maxAttempts: number, backoff: number) {
  const loanId = Number(r.fineract_loan_id);
  const amount = exactAmount(r.amount, decimals);
  if (amount === undefined) {
    return park(d, r, "amount_precision", "parked", `amount ${r.amount} is not exact at ${decimals} decimals`, { decimals });
  }

  const externalId = externalIdFor(r.stellar_operation_id);
  try {
    const res = await d.fineract.repayLoan(loanId, {
      date: r.paid_at,
      amount,
      externalId,
      note: `Stellar transaction ${r.stellar_tx_hash}`,
    });
    return posted(d, r, res.resourceId);
  } catch (e) {
    if (e instanceof FineractError) {
      // an earlier try went through but we never heard back, find what it recorded
      if (isDuplicate(e)) {
        const loan = await d.fineract.getLoan(loanId, { associations: ["transactions"] });
        const found = loan.transactions?.find((t) => t.externalId === externalId);
        if (found) return posted(d, r, found.id);
      }
      // Fineract understood the request and said no, trying again will not change that
      if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
        return park(d, r, "post_failed", "failed", e.message, { status: e.status, errors: e.errors });
      }
    }

    const message = e instanceof Error ? e.message : String(e);
    if (r.post_attempts >= maxAttempts) {
      return park(d, r, "post_failed", "failed", message, { attempts: r.post_attempts });
    }
    await d.pool.query(
      "update repayments set error = $2, next_attempt_at = now() + make_interval(secs => $3) where id = $1",
      [r.id, message, backoff * r.post_attempts * r.post_attempts],
    );
  }
}

/** Posts every repayment that is due to Fineract, oldest first. Returns how many it handled. */
export async function postRepayments(d: PostDeps): Promise<number> {
  const decimals = d.decimals ?? 2;
  const maxAttempts = d.maxAttempts ?? 6;
  const backoff = d.backoffSeconds ?? 10;
  let n = 0;
  for (let r = await claim(d, maxAttempts); r; r = await claim(d, maxAttempts)) {
    await postOne(d, r, decimals, maxAttempts, backoff);
    n++;
  }
  return n;
}
