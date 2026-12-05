import type { Pool } from "../db/pool.js";

export interface RetryResult { changed: boolean; message: string }

/** Only failed repayments can be reset; posted payments must never be booked again. */
export async function retryRepayment(pool: Pool, id: number): Promise<RetryResult> {
  const changed = await pool.query(
    "update repayments set status = 'received', post_attempts = 0, next_attempt_at = now(), error = null, updated_at = now() where id = $1 and status = 'failed' returning id",
    [id],
  );
  if (changed.rowCount) return { changed: true, message: "repayment reset to received" };
  const existing = await pool.query("select status from repayments where id = $1", [id]);
  return { changed: false, message: existing.rows[0] ? `repayment is ${existing.rows[0].status}; only failed repayments can be retried` : "repayment not found" };
}

/** Wake the deferred event for a rejected payout without changing its transaction state. */
export async function retryPayout(pool: Pool, id: number): Promise<RetryResult> {
  const result = await pool.query(
    `update webhook_events set next_attempt_at = now()
     where processed_at is null and next_attempt_at > now() and id in (
       select e.event_id from exceptions e join payouts p on p.id = e.payout_id
       where p.id = $1 and p.status = 'failed' and e.status = 'open' and e.event_id is not null
     ) returning id`, [id],
  );
  if (result.rowCount) return { changed: true, message: "deferred payout event scheduled now" };
  const existing = await pool.query("select status from payouts where id = $1", [id]);
  return { changed: false, message: existing.rows[0] ? `payout is ${existing.rows[0].status}; no deferred failed event can be retried` : "payout not found" };
}
