import { DATE_FORMAT, FineractError, LOCALE, formatFineractDate, type FineractClient } from "@kopesha/fineract";
import { muxedAddressForLoan, StrKey } from "@kopesha/stellar";
import type { Pool } from "./db/pool.js";
import { PermanentError, type Handler } from "./events/dispatcher.js";
import { exactAmount, externalIdFor } from "./post-repayments.js";

export const SAVINGS_BIT = 1n << 63n;
export function savingsMuxedId(id: number | bigint | string): bigint {
  if (typeof id === "number" && !Number.isSafeInteger(id)) throw new RangeError("invalid savings account id");
  if (typeof id === "string" && !/^[0-9]+$/.test(id)) throw new RangeError("invalid savings account id");
  const value = BigInt(id);
  if (value <= 0n || value >= SAVINGS_BIT) throw new RangeError("savings account id out of range");
  return SAVINGS_BIT + value;
}
export function muxedAddressForSavings(treasury: string, id: number | bigint | string): string {
  return muxedAddressForLoan(treasury, savingsMuxedId(id));
}

export function createSavingsActivationHandler(d: { pool: Pool; fineract: Pick<FineractClient, "request" | "getDatatableRow">; treasury: string; addressTable: string }): Handler {
  return async (event) => {
    const response = event.payload.response as (typeof event.payload.response & { savingsId?: number }) | undefined;
    const id = response?.savingsId ?? response?.resourceId;
    if (!Number.isSafeInteger(id) || !id || id < 1) throw new PermanentError("savings activation carries no account id", "event_unreadable");
    const account = await d.fineract.request<{ clientId?: number; currency?: { code?: string }; status?: { active?: boolean } }>("GET", `/savingsaccounts/${id}`);
    if (!account.clientId) throw new PermanentError("savings account has no individual client", "savings_client_missing");
    if (account.currency?.code !== "USD" || !account.status?.active) throw new PermanentError("savings account is not active in USD", "savings_not_supported");
    const data = await d.fineract.getDatatableRow<{ stellar_address?: string }>(d.addressTable, account.clientId);
    const borrower = data?.stellar_address?.trim();
    if (!borrower || !StrKey.isValidEd25519PublicKey(borrower)) throw new Error("savings client has no valid Stellar address");
    const address = muxedAddressForSavings(d.treasury, id);
    const client = await d.pool.connect();
    try {
      await client.query("begin");
      await client.query("insert into savings_accounts (fineract_savings_id, fineract_client_id, borrower_address, muxed_address) values ($1,$2,$3,$4) on conflict (fineract_savings_id) do nothing", [id, account.clientId, borrower, address]);
      const { rows } = await client.query("select muxed_address, note_posted_at from savings_accounts where fineract_savings_id = $1 for update", [id]);
      if (!rows[0].note_posted_at) {
        const note = `Kopesha savings deposit address: ${rows[0].muxed_address}`;
        const notes = await d.fineract.request<{ note?: string }[]>("GET", `/savings/${id}/notes`);
        if (!notes.some((n) => n.note === note)) await d.fineract.request("POST", `/savings/${id}/notes`, { body: { note } });
        await client.query("update savings_accounts set note_posted_at = now() where fineract_savings_id = $1", [id]);
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  };
}

/** Fineract 1.15+ uniquely enforces external IDs for savings transactions. */
export async function postSavingsDeposits(d: { pool: Pool; fineract: Pick<FineractClient, "request">; paymentTypeId: number }): Promise<void> {
  // A worker may have stopped after claiming its final attempt. Once its lease expires,
  // surface the uncertain outcome for operator investigation instead of leaving it pending forever.
  await d.pool.query("update savings_deposits set status = 'failed', error = 'Fineract deposit could not be confirmed', updated_at = now() where status = 'received' and post_attempts >= 6 and next_attempt_at <= now()");
  for (;;) {
    const { rows } = await d.pool.query(`update savings_deposits set post_attempts = post_attempts + 1,
      next_attempt_at = now() + interval '60 seconds', updated_at = now()
      where id = (select id from savings_deposits where status = 'received' and next_attempt_at <= now() and post_attempts < 6 order by id limit 1 for update skip locked) returning *`);
    const row = rows[0];
    if (!row) return;
    const amount = exactAmount(row.amount, 2);
    if (amount === undefined) {
      await d.pool.query("update savings_deposits set status = 'failed', error = 'amount is not exact to two decimals', updated_at = now() where id = $1", [row.id]);
      continue;
    }
    const externalId = externalIdFor(row.stellar_operation_id);
    try {
      if (row.post_attempts > 1) {
        let existing: { id: number; reversed?: boolean } | undefined;
        try { existing = await d.fineract.request("GET", `/savingsaccounts/${row.fineract_savings_id}/transactions/external-id/${encodeURIComponent(externalId)}`); }
        catch (error) { if (!(error instanceof FineractError && error.status === 404)) throw error; }
        if (existing?.reversed) throw new Error("previous savings deposit was reversed");
        if (existing) {
          await d.pool.query("update savings_deposits set status = 'posted', fineract_transaction_id = $2, error = null, updated_at = now() where id = $1", [row.id, existing.id]);
          continue;
        }
      }
      // Replace with @kopesha/fineract's savings deposit helper when available.
      const result = await d.fineract.request<{ resourceId: number }>("POST", `/savingsaccounts/${row.fineract_savings_id}/transactions`, { query: { command: "deposit" }, body: { transactionDate: formatFineractDate(row.paid_at), transactionAmount: amount, dateFormat: DATE_FORMAT, locale: LOCALE, externalId, paymentTypeId: d.paymentTypeId } });
      await d.pool.query("update savings_deposits set status = 'posted', fineract_transaction_id = $2, error = null, updated_at = now() where id = $1", [row.id, result.resourceId]);
    } catch {
      await d.pool.query("update savings_deposits set status = case when post_attempts >= 6 then 'failed' else 'received' end, error = 'Fineract deposit could not be confirmed', updated_at = now() where id = $1", [row.id]);
    }
  }
}
