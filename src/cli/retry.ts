import { existsSync } from "node:fs";
import { createPool } from "../db/pool.js";
import { retryPayout, retryRepayment } from "../ops/retry.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const [kind, rawId, ...extra] = process.argv.slice(2);
const id = Number(rawId);
if ((kind !== "repayment" && kind !== "payout") || !/^\d+$/.test(rawId ?? "") || !Number.isSafeInteger(id) || id < 1 || extra.length || !process.env.DATABASE_URL) {
  console.error("Usage: npm run retry -- repayment|payout <positive id> (DATABASE_URL required)");
  process.exit(1);
}
const pool = createPool(process.env.DATABASE_URL);
try {
  const result = await (kind === "repayment" ? retryRepayment(pool, id) : retryPayout(pool, id));
  console.log(result.message);
  if (!result.changed) process.exitCode = 1;
} catch {
  console.error("Retry could not be scheduled; check database connectivity.");
  process.exitCode = 1;
} finally {
  await pool.end();
}
