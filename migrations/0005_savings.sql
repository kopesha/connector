create table savings_accounts (
  fineract_savings_id bigint primary key check (fineract_savings_id > 0),
  fineract_client_id bigint not null,
  borrower_address text not null check (borrower_address ~ '^G[A-Z2-7]{55}$'),
  muxed_address text not null unique check (muxed_address ~ '^M[A-Z2-7]{68}$'),
  note_posted_at timestamptz,
  created_at timestamptz not null default now()
);
create table savings_deposits (
  id bigserial primary key,
  stellar_operation_id text not null unique,
  stellar_tx_hash text not null,
  fineract_savings_id bigint not null references savings_accounts (fineract_savings_id),
  amount numeric(20,7) not null check (amount > 0),
  paid_at timestamptz not null,
  status text not null default 'received' check (status in ('received', 'posted', 'failed')),
  fineract_transaction_id bigint,
  error text,
  post_attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
