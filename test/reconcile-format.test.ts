import { describe, expect, it } from "vitest";
import { loadReconcileConfig } from "../src/reconcile/config.js";
import { ConfigError } from "../src/config.js";
import { csvCell, toCsv, toHtml, toJson, toText, type ReportMeta } from "../src/reconcile/format.js";
import type { Report } from "../src/reconcile/types.js";
import { Keypair } from "@kopesha/stellar";

const meta: ReportMeta = { generatedAt: "2026-12-01T12:00:00.000Z", treasury: "GTREASURY", glAccount: { id: 1, code: "11000", name: "Stellar treasury (USDC)" }, ignoredTopups: 1 };

const report: Report = {
  summary: {
    total: 3,
    byStatus: { matched: 1, missing_on_stellar: 1, missing_in_fineract: 1, amount_mismatch: 0, loan_mismatch: 0 },
    matchedIn: "5.0000000",
    matchedOut: "0.0000000",
    unmatchedFineract: "3.0000000",
    unmatchedStellar: "1.0000000",
  },
  items: [
    { status: "matched", kind: "repayment", loanId: 7, fineract: { transactionId: "L3", amount: "5.0000000", date: "2026-12-01", externalId: "stellar-1", type: "Repayment" }, stellar: { operationId: "1", txHash: "a".repeat(64), amount: "5.0000000", counterparty: "GBORROWER", paidAt: "2026-12-01T10:00:00.000Z", assetCode: "USDC" } },
    { status: "missing_on_stellar", kind: "repayment", loanId: 7, fineract: { transactionId: "L4", amount: "3.0000000", date: "2026-12-01" }, note: "no Stellar payment, with a comma" },
    { status: "missing_in_fineract", kind: "repayment", stellar: { operationId: "9", txHash: "b".repeat(64), amount: "1.0000000", counterparty: "GSTRAY", paidAt: "2026-12-01T11:00:00.000Z", assetCode: "USDC" }, note: "never tied to a loan" },
  ],
};

describe("csvCell", () => {
  it("leaves plain values alone and blanks missing ones", () => {
    expect(csvCell("abc")).toBe("abc");
    expect(csvCell(7)).toBe("7");
    expect(csvCell(undefined)).toBe("");
  });

  it("quotes commas, quotes and line breaks", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("two\nlines")).toBe('"two\nlines"');
  });

  it.each(["=SUM(A1:A9)", "+1", "-1", "@cmd", "\t=x"])("defuses %j so a spreadsheet does not run it", (v) => {
    expect(csvCell(v).replace(/^"/, "").startsWith("'")).toBe(true);
  });
});

describe("toCsv", () => {
  const lines = toCsv(report).trimEnd().split("\n");

  it("has a header and a row per item", () => {
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("status,kind,loan_id,fineract_transaction,fineract_amount,fineract_date,fineract_external_id,stellar_operation,stellar_tx,stellar_amount,stellar_counterparty,stellar_paid_at,note");
  });

  it("puts each side's fields in their own columns, empty where a side is missing", () => {
    expect(lines[1]).toBe(`matched,repayment,7,L3,5.0000000,2026-12-01,stellar-1,1,${"a".repeat(64)},5.0000000,GBORROWER,2026-12-01T10:00:00.000Z,`);
    expect(lines[2]).toBe('missing_on_stellar,repayment,7,L4,3.0000000,2026-12-01,,,,,,,"no Stellar payment, with a comma"');
    expect(lines[3]!.startsWith("missing_in_fineract,repayment,,,,,,9,")).toBe(true);
  });

  it("defuses an external id someone typed into Fineract", () => {
    const evil: Report = { ...report, items: [{ ...report.items[1]!, fineract: { ...report.items[1]!.fineract!, externalId: "=HYPERLINK(\"http://x\")" } }] };
    expect(toCsv(evil)).toContain(`"'=HYPERLINK(""http://x"")"`);
  });
});

describe("toText", () => {
  it("lists only what needs a look, with its explanation", () => {
    const t = toText(report, meta);
    expect(t).toContain("Reconciliation of GTREASURY");
    expect(t).toContain("in Fineract, not on Stellar");
    expect(t).toContain("2 to look at:");
    expect(t).toContain("no Stellar payment, with a comma");
    expect(t).toContain("(1 funding payments from the issuer left out)");
    expect(t).not.toContain("GBORROWER");
  });

  it("says when everything matches, and when there is nothing yet", () => {
    const ok: Report = { summary: { ...report.summary, total: 1, byStatus: { matched: 1, missing_on_stellar: 0, missing_in_fineract: 0, amount_mismatch: 0, loan_mismatch: 0 } }, items: [report.items[0]!] };
    expect(toText(ok, meta)).toContain("All 1 movements match.");
    expect(toText({ summary: { ...ok.summary, total: 0 }, items: [] }, meta)).toContain("Nothing to reconcile yet.");
  });
});

describe("toJson", () => {
  it("carries the meta and the whole report", () => {
    const j = JSON.parse(toJson(report, meta));
    expect(j).toMatchObject({ treasury: "GTREASURY", ignoredTopups: 1, glAccount: { code: "11000" } });
    expect(j.items).toHaveLength(3);
    expect(j.summary.byStatus.matched).toBe(1);
  });
});

describe("toHtml", () => {
  it("escapes untrusted data and includes offline styles and transaction links", () => {
    const bad = '<img src=x onerror=alert(1)>';
    const evil: Report = { ...report, items: [{ ...report.items[2]!, note: bad, fineract: { transactionId: "1", amount: "1", date: "2026-01-01", externalId: bad } }] };
    const page = toHtml(evil, meta);
    expect(page).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(page).not.toContain(bad);
    expect(page).not.toMatch(/<(script|img|link)\b/i);
    expect(page).toContain(`https://stellar.expert/explorer/testnet/tx/${"b".repeat(64)}`);
    expect(toHtml(evil, meta, "https://example.com/tx")).toContain("https://example.com/tx/");
    expect(() => toHtml(evil, meta, "javascript:alert(1)")).toThrow(/Invalid explorer/);
  });
});

describe("loadReconcileConfig", () => {
  const issuer = Keypair.random().publicKey();
  const base = { DATABASE_URL: "postgres://x", USDC_ISSUER: issuer };

  it("takes a public treasury address and defaults the GL code", () => {
    const addr = Keypair.random().publicKey();
    const c = loadReconcileConfig({ ...base, TREASURY_ADDRESS: addr });
    expect(c.treasury).toBe(addr);
    expect(c.glCode).toBe("11000");
    expect(c.stellar.horizonUrl).toBe("https://horizon-testnet.stellar.org");
  });

  it("can derive the address from the secret the connector already has", () => {
    const kp = Keypair.random();
    expect(loadReconcileConfig({ ...base, TREASURY_SECRET: kp.secret() }).treasury).toBe(kp.publicKey());
  });

  it("needs one of them, and never echoes a bad secret", () => {
    expect(() => loadReconcileConfig(base)).toThrow(/TREASURY_ADDRESS/);
    try {
      loadReconcileConfig({ ...base, TREASURY_SECRET: "oops-not-a-key" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).message).not.toContain("oops-not-a-key");
    }
  });

  it("rejects a bad issuer", () => {
    expect(() => loadReconcileConfig({ ...base, USDC_ISSUER: "GNOPE", TREASURY_ADDRESS: Keypair.random().publicKey() })).toThrow(ConfigError);
  });
});
