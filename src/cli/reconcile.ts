// Compares Fineract's books with the Stellar ledger and says where they differ.
//
//   npm run reconcile                      readable summary
//   npm run reconcile -- --format csv --out report.csv
//   node dist/cli/reconcile.js             the same from a built copy, such as inside the Docker image
//
// Exit code 0 when everything matches, 1 when something needs a look, 2 when it could not run.
import { existsSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createFineractClient } from "@kopesha/fineract";
import { Asset, createStellar } from "@kopesha/stellar";
import { ConfigError } from "../config.js";
import { createPool } from "../db/pool.js";
import { reconcile } from "../reconcile/engine.js";
import { loadReconcileConfig } from "../reconcile/config.js";
import { toCsv, toJson, toText, type ReportMeta } from "../reconcile/format.js";
import { gather } from "../reconcile/gather.js";

if (existsSync(".env")) process.loadEnvFile(".env");

const { values } = parseArgs({ options: { format: { type: "string", default: "text" }, out: { type: "string" }, from: { type: "string" }, to: { type: "string" } } });
if (!["text", "json", "csv"].includes(values.format!)) {
  console.error("--format must be text, json or csv");
  process.exit(2);
}

let config;
try {
  config = loadReconcileConfig(process.env, { from: values.from, to: values.to });
} catch (e) {
  console.error(e instanceof ConfigError ? e.message : e);
  process.exit(2);
}

const pool = createPool(config.databaseUrl);
try {
  const g = await gather({
    pool,
    fineract: createFineractClient(config.fineract),
    stellar: createStellar({ horizonUrl: config.stellar.horizonUrl, passphrase: config.stellar.passphrase }),
    treasury: config.treasury,
    usdc: new Asset(config.stellar.usdc.code, config.stellar.usdc.issuer),
    glCode: config.glCode,
    range: config.range,
  });
  const report = reconcile(g.input, g.range);
  const meta: ReportMeta = { generatedAt: new Date().toISOString(), treasury: config.treasury, glAccount: g.glAccount, ignoredTopups: g.ignoredTopups, ...(g.range ? { range: g.range } : {}) };
  const text = values.format === "json" ? toJson(report, meta) : values.format === "csv" ? toCsv(report, meta) : toText(report, meta);

  if (values.out) {
    writeFileSync(values.out, text);
    console.error(`wrote ${values.out}`);
  } else {
    process.stdout.write(text);
  }
  process.exitCode = report.summary.byStatus.matched === report.summary.total ? 0 : 1;
} catch (e) {
  // "fetch failed" alone says nothing, the cause says what could not be reached
  const cause = e instanceof Error && e.cause instanceof Error ? ` (${e.cause.message})` : "";
  console.error(`${e instanceof Error ? e.message : e}${cause}`);
  process.exitCode = 2;
} finally {
  await pool.end();
}
