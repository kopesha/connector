# Kopesha connector

Connects Apache Fineract to Stellar, for microfinance lenders and SACCOs. When a loan is disbursed in
Fineract, the connector pays the borrower in USDC. Each loan gets its own repayment address, so when the
borrower pays it, the payment lands on the right loan without anyone typing a memo, and the connector books
the repayment back into Fineract. A report compares Fineract's books with the Stellar ledger and shows where
they disagree.

This is the service. The pieces it uses live in their own repositories:

| Repository | What it is |
|---|---|
| [kopesha/connector](https://github.com/kopesha/connector) | This service |
| [kopesha/fineract](https://github.com/kopesha/fineract) | Typed Fineract client and webhook helpers |
| [kopesha/stellar](https://github.com/kopesha/stellar) | Muxed addresses, payouts, path payments, payment reader |
| [kopesha/demo](https://github.com/kopesha/demo) | Docker stack, seed data and a scripted demo you can run in a few minutes |

## How it works

```
                    approve / disburse webhook
   Fineract  ────────────────────────────────────▶  connector  ──── USDC payout ────▶  borrower
      ▲                                                  │                               (Stellar)
      │                                                  │
      │   repayment posted, external id                  │  polls Horizon for payments
      │   "stellar-<operation id>"                       ▼  to the treasury account
      └──────────────────────────────────────────  repayment listener  ◀──── repayment, direct USDC
                                                                          or path payment in KESX
```

1. **Approve.** Fineract's webhook tells the connector a loan was approved. The connector looks up the
   borrower's Stellar address in a Fineract datatable (`stellar_client`), checks they can receive USDC, gives the
   loan a muxed address on the treasury account, and writes that address on the loan as a note.
2. **Disburse.** The webhook for a disbursement carries no amount, so the connector reads it from the loan's
   transaction. It builds and signs the USDC payment, stores it, then sends it. A retry sends the same signed
   transaction, after checking whether an earlier try already landed. The loan gets a note with the Stellar
   transaction hash.
3. **Repay.** The borrower pays the loan's address, in USDC or, through a path payment, in a local stablecoin
   while the treasury still receives the exact USDC owed. The connector polls Horizon, records each payment
   once, and posts it to Fineract with the Stellar operation id as the external id.
4. **Reconcile.** `npm run reconcile` lines up Fineract's journal entries on the treasury account with
   everything that moved on Stellar.

Anything that needs a person ends up in the `exceptions` table, with the reason.

## Run it

You need Node 22 and a Postgres database. The connector creates its tables on start.

```sh
npm ci
cp .env.example .env     # fill in the values below
npm run build && npm start
```

Or run it with Docker, see the [Dockerfile](Dockerfile) and the [demo](https://github.com/kopesha/demo) stack.

### Configuration

All of it is read from the environment, or from a `.env` file in the working directory.

| Variable | Required | Default | What it is |
|---|---|---|---|
| `DATABASE_URL` | yes | | Postgres connection string |
| `TREASURY_SECRET` | yes | | Secret key of the lender account that holds the USDC. It signs the payouts, and gives the treasury's public address |
| `USDC_ISSUER` | yes | | Public key of the account that issues the USDC |
| `USDC_CODE` | no | `USDC` | The asset code |
| `WEBHOOK_SECRET` | yes | | 16+ characters of letters, digits, `_` or `-`. Goes in the webhook URL path |
| `STELLAR_NETWORK` | no | `testnet` | `testnet` or `public` |
| `HORIZON_URL` | no | the network's public Horizon | |
| `FINERACT_BASE_URL` | no | `http://localhost:8080` | Without `/fineract-provider` |
| `FINERACT_TENANT` | no | `default` | |
| `FINERACT_USER`, `FINERACT_PASSWORD` | no | `mifos`, `password` | The Fineract default login. Change it |
| `REPAYMENT_POLL_SECONDS` | no | `5` | How often to look for new repayments |
| `REPAYMENT_START_FROM` | no | `now` | On the very first run, `now` starts from the newest payment, `beginning` replays the treasury's history |
| `PORT` | no | `3000` | |

A secret key that is mistyped is refused at start, and no error message ever prints a value.

### Connect Fineract

Fineract has to be told where to send events. Register a `Web` webhook for the loan actions `APPROVE`,
`DISBURSE`, `REPAYMENT` and `WRITEOFF`, with the payload URL

```
http://<connector host>:3000/webhooks/fineract/<WEBHOOK_SECRET>/
```

Savings deposits require Fineract 1.15 or later, which supports unique external IDs on
savings transactions. The demo's default 1.12.1 image must be upgraded first. Set
`SAVINGS_ENABLED=true` only after upgrading, set `SAVINGS_PAYMENT_TYPE_ID` to the
institution's Fineract payment type for these deposits, and subscribe the webhook to
`SAVINGSACCOUNT:ACTIVATE`. Activated USD savings accounts use the high bit of the
Stellar muxed ID, so loan 5 and savings account 5 have different addresses. Deposits
are posted with the Stellar operation ID as the Fineract transaction external ID;
an uncertain response is checked by that ID before retrying. Amounts finer than two
decimal places are marked failed for manual attention.

Three things about Fineract's webhooks are easy to trip over:

- The URL **must end in a slash** and cannot have a query string. That is why the secret is in the path.
- Fineract calls the URL while saving the hook. **Start the connector first**, or registration fails with
  `url.invalid`.
- From Docker, a connector on your machine is `host.docker.internal`, and the container needs
  `--add-host host.docker.internal:host-gateway` on Linux.

The [demo](https://github.com/kopesha/demo) seed script does all of this, using
[`ensureWebhook`](https://github.com/kopesha/fineract#webhooks).

Fineract also needs a loan product in USD with cash-based accounting, a GL account for the treasury, and a
`stellar_client` datatable holding each borrower's `stellar_address`. The demo seed creates those too.
Fineract has no USDC currency, so loans are booked in USD at 1 to 1.

## Reconciliation

```sh
npm run reconcile                              # readable summary
npm run reconcile -- --format csv --out report.csv
npm run reconcile -- --format json
npm run reconcile -- --format json --only-problems # omit matched movements, retain full summary
npm run retry -- repayment 42                   # requeue a failed repayment
npm run retry -- payout 7                       # wake a deferred failed payout
npm run reconcile -- --format html --out report.html # add --explorer-url to use another transaction explorer
npm run reconcile -- --from 2026-12-01 --to 2026-12-31
```

Set `RECONCILE_EVERY_MINUTES` to a positive interval to store reconciliation runs automatically.
`RECONCILE_RETENTION_DAYS` controls pruning (default 90 days), and `RECONCILE_GL_CODE`
chooses the treasury GL account. Set `ADMIN_TOKEN` to enable the authenticated
`GET /admin/reconciliation/latest` endpoint; send it as a bearer token.
Set `RECONCILE_ALERT_URL` to receive a JSON alert for discrepancies in scheduled runs.
Use `npm run reconcile -- --alert` to send an alert from a manual run as well.
With `ADMIN_TOKEN` set, send it as a bearer token to use `GET /admin/exceptions`
and `GET /admin/exceptions/:id`. Resolve an exception with
`POST /admin/exceptions/:id/resolve` and JSON `{ "actor": "operator", "note": "reason" }`.
`POST /admin/repayments/:id/retry` and `POST /admin/payouts/:id/retry` refuse
completed work and use the same guards as the retry command.

Reconciliation dates are inclusive UTC calendar days. Matching uses the complete history first;
when either side of a matched pair is in the range, both sides appear together, even if the other
side falls outside the range. This avoids treating a payment booked the next day as missing.


It takes the same environment as the connector, but only needs the treasury's *public* address
(`TREASURY_ADDRESS`, or it derives it from `TREASURY_SECRET`), and `RECONCILE_GL_CODE` for the Fineract GL
account that stands for the treasury (default `11000`). The exit code is 0 when everything matches, 1 when
something needs a look, 2 when it could not run.

Each movement ends up in one of five states:

| Status | Meaning |
|---|---|
| `matched` | Fineract and Stellar agree on the payment and its amount |
| `missing_on_stellar` | Fineract says cash moved, and no Stellar payment is linked to it. A repayment typed in by hand lands here |
| `missing_in_fineract` | A payment on Stellar with no cash entry in Fineract. A stray payout, a payment to an unknown loan, a repayment that failed to post |
| `amount_mismatch` | Both exist and the amounts differ, compared exactly down to the stroop |
| `loan_mismatch` | Both exist but Fineract booked it to a different loan than the one it was paid to |

A repayment is matched through the `stellar-<operation id>` external id the connector puts on it. A
disbursement has no external id in Fineract, so it is matched through the connector's own payout record.
An undone transaction leaves an entry and its mirror in Fineract's journal, so entries are netted per
transaction and a reversed repayment does not count as cash. The issuer's funding payments to the treasury
are left out and counted separately.

```
  matched                        4
  in Fineract, not on Stellar    3
  on Stellar, not in Fineract    2
  amounts differ                 1
  different loan                 0

  matched in 8.0000000, matched out 25.0000000
  only in Fineract 36.5000000, only on Stellar 3.5000000

6 to look at:
  [amounts differ] repayment loan 3 Fineract L13 0.5000000 | Stellar 927b68e6bd40 1.0000000
      Fineract has 0.5000000, Stellar has 1.0000000
  [on Stellar, not in Fineract] repayment loan 99 Stellar c0b7d3b327f8 1.0000000
      the connector saw this payment and its status is parked, Fineract has no cash entry for it
  ...
```

CSV cells that start with `=`, `+`, `-` or `@` get a leading quote, because some of these fields, such as an
external id someone typed into Fineract, would otherwise be read as formulas by a spreadsheet.

## When something goes wrong

Check the `exceptions` table for problems that need operator attention:

```sql
select kind, fineract_loan_id, detail, created_at from exceptions where status = 'open' order by id;
```

| Kind | What happened | What to do |
|---|---|---|
| `borrower_no_stellar_address` | The borrower has no address in the `stellar_client` datatable | Add it. It clears itself on the next event for the loan |
| `borrower_address_invalid` | The address is not a Stellar key | Fix it in Fineract |
| `borrower_not_ready` | The address has no account yet, or no USDC trustline | The borrower sets up their wallet. The payout waits and retries every 10 minutes |
| `unsupported_currency` | The loan is not in USD | Use a USD product |
| `payout_failed` | The network rejected the payout, usually an empty treasury | Fund the treasury. The payout is retried after 15 minutes with a new transaction |
| `loan_not_found`, `disbursement_not_found`, `disbursement_reversed` | The event points at something Fineract does not have or has undone | Nothing was paid. Look at the loan |
| `event_unreadable`, `event_failed` | An event that could not be understood, or kept failing | `detail` has the message |
| `unknown_savings` | A payment to an unknown savings address | Refund it, or identify the account |
| `savings_client_missing`, `savings_not_supported` | An activated account has no individual client, is not active, or is not in USD | Correct the account before retrying the event |
| `unknown_loan` | A payment to a loan address this connector never issued | Refund it, or find the loan |
| `wrong_asset` | A payment in something other than USDC | Refund it |
| `unattributed_payment` | A payment to the plain treasury address, so no loan is known | Find who paid and credit them by hand |
| `amount_precision` | A repayment with more decimals than the loan currency holds, which Fineract would silently round | Decide what to credit |
| `post_failed` | Fineract refused the repayment, for example because the loan is not active | Fix the cause, then retry, see below |

Payments that are parked or failed are rows in `repayments`. To retry a failed one after fixing the cause:

```sql
update repayments set status = 'received', post_attempts = 0, error = null, next_attempt_at = now() where id = 42;
```

With `ADMIN_TOKEN` configured, `/admin` provides an exceptions page. Failed savings deposits are recorded in `savings_deposits`, rather than the exceptions table, and need separate operator review.

## Safety

- **A webhook is stored before anything happens**, and replays are ignored, so a crash loses nothing.
- **A payout is signed and stored before it is sent.** A retry sends the same transaction, first checking the
  ledger for it. A new transaction is only built when the old one was rejected or has certainly expired, with
  a grace period for ledger lag. The disbursement id is the idempotency key.
- **A repayment is recorded by its Horizon operation id**, so reading the same payment again does nothing, and
  the cursor moves in the same transaction as the rows.
- **Fineract refuses a repeated external id**, so posting a repayment twice cannot double-count it. If an
  earlier try went through unseen, the connector finds the transaction and links to it.
- **The webhook secret is kept out of the logs**, which would otherwise print it with every request URL.
- The treasury secret is only read at start, to sign payouts.

## Limits

- Fineract provides a distinct `recoverypayment` transaction for payments after a write-off
  ([API documentation](https://fineract.apache.org/docs/legacy/index.html)). The connector's
  normal repayment poster does not yet issue recovery payments; operators must handle these
  payments in Fineract and reconcile them rather than assuming they were automatically booked.

Worth knowing before you rely on it:

- One treasury account and one currency (USD in Fineract, USDC on Stellar).
- Run one instance. It has not been tested with several.
- Repayment amounts must be exact in the loan currency's decimals, otherwise they are parked.
- `REPAYMENT` webhooks are stored and ignored. Repayments come from Stellar, and Fineract's
  repayment webhook can arrive without a loan id. Write-off webhooks update known loans and add a note.
- Savings deposits are not matched by the reconciliation report. Review them separately in
  `savings_deposits` and Fineract.
- Fiat cash-out through an anchor is not built.

## Develop

```sh
npm ci
npm run typecheck && npm run lint
npm test                                   # unit tests
docker run -d --name kopesha-test-db -e POSTGRES_USER=kopesha -e POSTGRES_PASSWORD=test -e POSTGRES_DB=kopesha_test -p 54331:5432 postgres:16
TEST_DATABASE_URL=postgres://kopesha:test@localhost:54331/kopesha_test npm test    # all tests
```

The database tests each use their own schema and drop it afterwards. Test fixtures are real: Fineract
webhook bodies, journal entries and Horizon payments captured from running systems.

The code is small and flat: `src/webhooks` receives events, `src/events` dispatches them, `src/handlers`
and `src/payouts.ts` act on them, `src/repayments.ts` and `src/post-repayments.ts` handle money coming in,
`src/reconcile` holds the report, and `migrations/` is plain SQL applied in order.

## License

Apache-2.0, see [LICENSE](LICENSE).
