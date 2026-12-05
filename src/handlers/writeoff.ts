import { loanIdFromHook, type FineractClient } from "@kopesha/fineract";
import type { Pool } from "../db/pool.js";
import { PermanentError, type Handler } from "../events/dispatcher.js";

/** Record a Fineract write-off only for loans already managed by the connector. */
export function createWriteOffHandler(d: { pool: Pool; fineract: Pick<FineractClient, "request" | "addLoanNote"> }): Handler {
  return async (event) => {
    const loanId = loanIdFromHook(event.payload);
    const transactionId = event.payload.response?.resourceId;
    if (loanId === undefined || typeof transactionId !== "number") throw new PermanentError("write-off event carries no loan or transaction id", "event_unreadable", loanId);
    const client = await d.pool.connect();
    try {
      await client.query("begin");
      const loan = await client.query("select fineract_loan_id from loans where fineract_loan_id = $1 for update", [loanId]);
      if (!loan.rows[0]) { await client.query("commit"); return; }
      const note = `Kopesha recorded Fineract write-off transaction ${transactionId} for loan ${loanId}.`;
      // Re-read notes after an uncertain response so a retry does not duplicate a successful POST.
      const notes = await d.fineract.request<{ note?: string }[]>("GET", `/loans/${loanId}/notes`);
      if (!notes.some((n) => n.note === note)) await d.fineract.addLoanNote(loanId, note);
      await client.query("update loans set status = 'written_off', updated_at = now() where fineract_loan_id = $1 and status <> 'written_off'", [loanId]);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  };
}
