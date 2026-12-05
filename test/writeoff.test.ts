import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createWriteOffHandler } from "../src/handlers/writeoff.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/fineract/writeoff.json", import.meta.url), "utf8"));
const event = { id: 1, entity: "LOAN", action: "WRITEOFF", payload: JSON.parse(fixture.body), attempts: 1 };

describe.skipIf(!TEST_DATABASE_URL)("write-off handler", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(async () => { await db.cleanup(); });
  beforeEach(async () => {
    await db.pool.query("delete from loans");
    await db.pool.query("insert into loans (fineract_loan_id, fineract_client_id, status, borrower_address, muxed_address, principal) values (3, 1, 'disbursed', $1, $2, 25)", ["G" + "A".repeat(55), "M" + "A".repeat(67) + "B"]);
  });
  it("marks a known loan and posts one note across event replays", async () => {
    const notes: { note: string }[] = [];
    const fineract = { request: vi.fn(async () => notes), addLoanNote: vi.fn(async (_id: number, note: string) => { notes.push({ note }); return { resourceId: 1 }; }) };
    const handle = createWriteOffHandler({ pool: db.pool, fineract: fineract as never });
    await handle(event);
    await handle(event);
    expect((await db.pool.query("select status from loans where fineract_loan_id=3")).rows[0].status).toBe("written_off");
    expect(fineract.addLoanNote).toHaveBeenCalledTimes(1);
  });
  it("does nothing for an unknown loan", async () => {
    const fineract = { request: vi.fn(), addLoanNote: vi.fn() };
    await createWriteOffHandler({ pool: db.pool, fineract: fineract as never })({ ...event, payload: { ...event.payload, response: { loanId: 99, resourceId: 10 } } });
    expect(fineract.request).not.toHaveBeenCalled();
  });
  it("rolls back on an API failure and succeeds on retry", async () => {
    const fineract = { request: vi.fn(async () => []), addLoanNote: vi.fn().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce({ resourceId: 1 }) };
    const handle = createWriteOffHandler({ pool: db.pool, fineract: fineract as never });
    await expect(handle(event)).rejects.toThrow("unavailable");
    expect((await db.pool.query("select status from loans where fineract_loan_id=3")).rows[0].status).toBe("disbursed");
    await handle(event);
    expect((await db.pool.query("select status from loans where fineract_loan_id=3")).rows[0].status).toBe("written_off");
  });
});
