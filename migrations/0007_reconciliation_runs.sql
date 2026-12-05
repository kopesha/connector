create table reconciliation_runs (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  summary jsonb,
  report jsonb,
  error text
);
create index reconciliation_runs_created on reconciliation_runs (created_at desc);
