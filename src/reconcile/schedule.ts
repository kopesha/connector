import type { Pool } from "../db/pool.js";
import type { Report } from "./types.js";

/** Keep failures observable without storing error strings that may contain credentials. */
export async function storeReconciliationRun(pool: Pool, run: () => Promise<Report>, retentionDays: number): Promise<void> {
  try {
    const report = await run();
    await pool.query("insert into reconciliation_runs (summary, report) values ($1::jsonb, $2::jsonb)", [JSON.stringify(report.summary), JSON.stringify(report)]);
  } catch {
    await pool.query("insert into reconciliation_runs (error) values ($1)", ["Reconciliation failed"]);
  }
  await pool.query("delete from reconciliation_runs where created_at < now() - make_interval(days => $1)", [retentionDays]);
}
