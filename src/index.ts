import { existsSync } from "node:fs";
import { createFineractClient } from "@kopesha/fineract";
import { Asset, Keypair, createStellar } from "@kopesha/stellar";
import { buildApp } from "./app.js";
import { ConfigError, describeConfig, loadConfig } from "./config.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { createDispatcher } from "./events/dispatcher.js";
import { createApprovedHandler } from "./handlers/approved.js";
import { createDisbursedHandler } from "./handlers/disbursed.js";
import { createWriteOffHandler } from "./handlers/writeoff.js";
import { createLoop } from "./loop.js";
import { postRepayments } from "./post-repayments.js";
import { pollRepayments } from "./repayments.js";
import { gather } from "./reconcile/gather.js";
import { reconcile } from "./reconcile/engine.js";
import { storeReconciliationRun } from "./reconcile/schedule.js";
import { sendReconcileAlert } from "./reconcile/alert.js";
import { createSavingsActivationHandler, postSavingsDeposits } from "./savings.js";

if (existsSync(".env")) process.loadEnvFile(".env");

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const pool = createPool(config.databaseUrl);
await migrate(pool);

const fineract = createFineractClient(config.fineract);
const stellar = createStellar({ horizonUrl: config.stellar.horizonUrl, passphrase: config.stellar.passphrase });
const treasuryKey = Keypair.fromSecret(config.stellar.treasurySecret);
const treasury = treasuryKey.publicKey();

const loanDeps = {
  pool,
  fineract,
  stellar,
  treasury,
  usdc: new Asset(config.stellar.usdc.code, config.stellar.usdc.issuer),
  currency: "USD",
  addressTable: "stellar_client",
};
const payoutDeps = { ...loanDeps, treasuryKey };

// both closures only run after app exists
const dispatcher = createDispatcher({
  pool,
  handlers: {
    "LOAN:APPROVE": createApprovedHandler(loanDeps),
    "LOAN:DISBURSE": createDisbursedHandler(payoutDeps),
    "LOAN:WRITEOFF": createWriteOffHandler({ pool, fineract }),
    ...(config.savingsEnabled ? { "SAVINGSACCOUNT:ACTIVATE": createSavingsActivationHandler({ pool, fineract, treasury, addressTable: "stellar_client" }) } : {}),
  },
  log: (msg, extra) => app.log.warn(extra ?? {}, msg),
});

const app = buildApp({
  ...(config.adminToken ? { admin: { pool, token: config.adminToken } } : {}),
  webhook: {
    pool,
    secret: config.webhookSecret,
    tenant: config.fineract.tenant,
    onAccepted: () => void dispatcher.drain().catch((e) => app.log.error(e)),
  },
});
const repayments = createLoop(
  async () => {
    await pollRepayments({ pool, stellar, treasury, usdc: loanDeps.usdc, startFrom: config.repayments.startFrom });
    await postRepayments({ pool, fineract });
    if (config.savingsEnabled) await postSavingsDeposits({ pool, fineract, paymentTypeId: config.savingsPaymentTypeId! });
  },
  config.repayments.pollSeconds * 1000,
  (e) => app.log.error(e, "repayment poll failed"),
);

const reconciliation = config.reconciliation.everyMinutes ? createLoop(
  () => storeReconciliationRun(pool, async () => {
    const result = await gather({ pool, fineract, stellar, treasury, usdc: loanDeps.usdc, glCode: config.reconciliation.glCode });
    const report = reconcile(result.input);
    await sendReconcileAlert(report, config.reconciliation.alertUrl, { log: (message) => app.log.warn(message) });
    return report;
  }, config.reconciliation.retentionDays),
  config.reconciliation.everyMinutes * 60_000,
  () => app.log.error("scheduled reconciliation could not store its result"),
) : undefined;

app.addHook("onClose", async () => {
  await repayments.stop();
  await reconciliation?.stop();
  await dispatcher.stop();
  await pool.end();
});

app.log.info({ ...describeConfig(config), treasury }, "starting kopesha connector");
dispatcher.start();
repayments.start();
reconciliation?.start();

app.listen({ port: config.port, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
