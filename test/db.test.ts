import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, type Pool } from "../src/db/pool.js";
import { MIGRATIONS_DIR, migrate } from "../src/db/migrate.js";

// needs a real Postgres: TEST_DATABASE_URL=postgres://user:pass@localhost:5432/db npm test
const url = process.env.TEST_DATABASE_URL;

const G = "G" + "A".repeat(55);
const M = (n: number) => "M" + "A".repeat(67) + String.fromCharCode(66 + (n % 20));

describe.skipIf(!url)("database schema", () => {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  let admin: Pool;
  let pool: Pool;

  beforeAll(async () => {
    admin = createPool(url!);
    await admin.query(`create schema ${schema}`);
    pool = createPool(url!, { schema });
    await migrate(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`drop schema ${schema} cascade`);
    await admin?.end();
  });

  const addLoan = (id: number, muxed = M(id)) =>
    pool.query(
      `insert into loans (fineract_loan_id, fineract_client_id, status, borrower_address, muxed_address, principal)
       values ($1, 1, 'approved', $2, $3, 100)`,
      [id, G, muxed],
    );

  it("creates the tables", async () => {
    const { rows } = await pool.query(
      "select table_name from information_schema.tables where table_schema = $1 order by 1",
      [schema],
    );
    expect(rows.map((r) => r.table_name)).toEqual(
      ["exceptions", "loans", "payouts", "repayments", "reconciliation_runs", "savings_accounts", "savings_deposits", "schema_migrations", "stream_cursors", "webhook_events"].sort(),
    );
  });

  it("is a no-op the second time", async () => {
    expect(await migrate(pool)).toEqual([]);
    const { rows } = await pool.query("select name from schema_migrations");
    expect(rows.map((r) => r.name).sort()).toEqual(readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort());
  });

  it("stores a replayed webhook only once", async () => {
    const q = `insert into webhook_events (dedupe_key, entity, action, payload) values ('k1', 'loan', 'approve', '{}')`;
    await pool.query(q);
    await expect(pool.query(q)).rejects.toThrow(/unique/);
  });

  it("one muxed address per loan", async () => {
    await addLoan(1, M(1));
    await expect(addLoan(2, M(1))).rejects.toThrow(/unique/);
    await expect(addLoan(1, M(9))).rejects.toThrow(/duplicate key/);
  });

  it("rejects malformed addresses, statuses and amounts", async () => {
    await expect(
      pool.query(
        `insert into loans values (50, 1, 'approved', 'not-an-address', $1, 100, 'USD', now(), now())`,
        [M(3)],
      ),
    ).rejects.toThrow(/check/);
    await expect(
      pool.query(`insert into loans values (51, 1, 'weird', $1, $2, 100, 'USD', now(), now())`, [G, M(4)]),
    ).rejects.toThrow(/check/);
    await expect(
      pool.query(`insert into loans values (52, 1, 'approved', $1, $2, 0, 'USD', now(), now())`, [G, M(5)]),
    ).rejects.toThrow(/check/);
  });

  it("keeps a payout idempotency key unique and needs a real loan", async () => {
    const ins = (loan: number, key: string) =>
      pool.query(
        `insert into payouts (fineract_loan_id, idempotency_key, destination, asset_code, amount, status)
         values ($1, $2, $3, 'USDC', 100, 'pending')`,
        [loan, key, G],
      );
    await ins(1, "disburse:1:1");
    await expect(ins(1, "disburse:1:1")).rejects.toThrow(/unique/);
    await expect(ins(999, "disburse:999:1")).rejects.toThrow(/foreign key/);
  });

  it("ingests a stellar operation once, with or without a matching loan", async () => {
    const ins = (op: string, loan: number | null) =>
      pool.query(
        `insert into repayments (stellar_operation_id, stellar_tx_hash, fineract_loan_id, muxed_id, source_account,
                                 asset_code, amount, paid_at, status)
         values ($1, 'h', $2, 18446744073709551615, $3, 'USDC', 25.5, now(), 'received')`,
        [op, loan, G],
      );
    await ins("op-1", 1);
    await expect(ins("op-1", 1)).rejects.toThrow(/unique/);
    await ins("op-2", null);
    await expect(ins("op-3", 4242)).rejects.toThrow(/foreign key/);
  });

  it("holds the largest uint64 muxed id without rounding", async () => {
    const { rows } = await pool.query("select muxed_id::text as id from repayments where stellar_operation_id = 'op-1'");
    expect(rows[0].id).toBe("18446744073709551615");
  });

  it("returns amounts as exact strings", async () => {
    const { rows } = await pool.query("select amount from repayments where stellar_operation_id = 'op-1'");
    expect(rows[0].amount).toBe("25.5000000");
  });

  it("tracks exceptions and defaults them to open", async () => {
    const { rows } = await pool.query(
      `insert into exceptions (kind, detail) values ('unknown_loan', '{"muxed":"x"}') returning status`,
    );
    expect(rows[0].status).toBe("open");
    await expect(pool.query(`insert into exceptions (kind, status) values ('x', 'maybe')`)).rejects.toThrow(/check/);
  });

  it("upserts a stream cursor", async () => {
    const up = (c: string) =>
      pool.query(
        `insert into stream_cursors (name, cursor) values ('treasury', $1)
         on conflict (name) do update set cursor = excluded.cursor, updated_at = now()`,
        [c],
      );
    await up("100");
    await up("200");
    const { rows } = await pool.query("select cursor from stream_cursors where name = 'treasury'");
    expect(rows).toEqual([{ cursor: "200" }]);
  });
});

describe.skipIf(!url)("migration runner", () => {
  it("rolls back a failing migration and does not record it", async () => {
    const schema = `t_${randomBytes(6).toString("hex")}`;
    const admin = createPool(url!);
    await admin.query(`create schema ${schema}`);
    const pool = createPool(url!, { schema });
    try {
      const dir = mkdtempSync(join(tmpdir(), "mig-"));
      writeFileSync(join(dir, "0001_ok.sql"), "create table a (id int);");
      writeFileSync(join(dir, "0002_bad.sql"), "create table b (id int); select nope from nowhere;");
      await expect(migrate(pool, dir)).rejects.toThrow(/0002_bad.sql failed/);

      const tables = await pool.query("select table_name from information_schema.tables where table_schema = $1", [schema]);
      const names = tables.rows.map((r) => r.table_name);
      expect(names).toContain("a");
      expect(names).not.toContain("b");
      const done = await pool.query("select name from schema_migrations");
      expect(done.rows).toEqual([{ name: "0001_ok.sql" }]);
    } finally {
      await pool.end();
      await admin.query(`drop schema ${schema} cascade`);
      await admin.end();
    }
  });

  it("rejects an unsafe schema name", () => {
    expect(() => createPool("postgres://x", { schema: "a; drop table x" })).toThrow(/identifier/);
  });
});
