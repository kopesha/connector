-- Kopesha connector state. Money is numeric, never float.
-- Stellar amounts carry 7 decimals, so numeric(20,7) holds both sides.

-- Every webhook Fineract sends, kept so a replay does nothing twice.
create table webhook_events (
  id           bigserial primary key,
  dedupe_key   text not null unique,
  entity       text not null,
  action       text not null,
  payload      jsonb not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  attempts     integer not null default 0,
  error        text
);
create index webhook_events_unprocessed on webhook_events (id) where processed_at is null;

-- One row per approved loan, holding the address its repayments go to.
create table loans (
  fineract_loan_id   bigint primary key,
  fineract_client_id bigint not null,
  status             text not null check (status in ('approved', 'disbursed', 'closed', 'written_off')),
  borrower_address   text not null check (borrower_address ~ '^G[A-Z2-7]{55}$'),
  muxed_address      text not null unique check (muxed_address ~ '^M[A-Z2-7]{68}$'),
  principal          numeric(20,7) not null check (principal > 0),
  currency           text not null default 'USD',
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- Money going out. The row is written before anything is sent, with the signed
-- envelope, so a crash can resubmit the exact same transaction and never pay twice.
create table payouts (
  id               bigserial primary key,
  fineract_loan_id bigint not null references loans (fineract_loan_id),
  idempotency_key  text not null unique,
  destination      text not null,
  asset_code       text not null,
  amount           numeric(20,7) not null check (amount > 0),
  status           text not null check (status in ('pending', 'submitted', 'confirmed', 'failed')),
  tx_xdr           text,
  tx_hash          text unique,
  ledger           bigint,
  error            text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index payouts_loan on payouts (fineract_loan_id);

-- Money coming in. The Horizon operation id is the identity, so reading the same
-- payment twice is harmless. fineract_loan_id stays null when no loan matches.
create table repayments (
  id                     bigserial primary key,
  stellar_operation_id   text not null unique,
  stellar_tx_hash        text not null,
  fineract_loan_id       bigint references loans (fineract_loan_id),
  -- a uint64 does not fit in bigint
  muxed_id               numeric(20,0),
  source_account         text not null,
  asset_code             text not null,
  amount                 numeric(20,7) not null check (amount > 0),
  paid_at                timestamptz not null,
  status                 text not null check (status in ('received', 'posted', 'failed', 'parked')),
  fineract_transaction_id bigint,
  error                  text,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create index repayments_loan on repayments (fineract_loan_id);
create index repayments_open on repayments (id) where status in ('received', 'failed');

-- Anything a person has to look at. kind is free text so new kinds need no migration.
create table exceptions (
  id               bigserial primary key,
  kind             text not null,
  fineract_loan_id bigint,
  repayment_id     bigint references repayments (id),
  payout_id        bigint references payouts (id),
  detail           jsonb not null default '{}',
  status           text not null default 'open' check (status in ('open', 'resolved')),
  created_at       timestamptz not null default now(),
  resolved_at      timestamptz
);
create index exceptions_open on exceptions (kind) where status = 'open';

-- Where the Horizon payment stream stopped, so a restart picks up in place.
create table stream_cursors (
  name       text primary key,
  cursor     text not null,
  updated_at timestamptz not null default now()
);

-- Synthetic safety probe
