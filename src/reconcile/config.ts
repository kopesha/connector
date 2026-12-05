import { Keypair, StrKey } from "@kopesha/stellar";
import { z } from "zod";
import { ConfigError, NETWORKS } from "../config.js";

const schema = z
  .object({
    DATABASE_URL: z.string().min(1),
    STELLAR_NETWORK: z.enum(["testnet", "public"]).default("testnet"),
    HORIZON_URL: z.url().optional(),
    // reconciling never signs anything, so the public address is enough
    TREASURY_ADDRESS: z.string().refine((v) => StrKey.isValidEd25519PublicKey(v), "not a valid Stellar public key").optional(),
    TREASURY_SECRET: z.string().refine((v) => StrKey.isValidEd25519SecretSeed(v), "not a valid Stellar secret key").optional(),
    USDC_ISSUER: z.string().refine((v) => StrKey.isValidEd25519PublicKey(v), "not a valid Stellar public key"),
    USDC_CODE: z.string().regex(/^[A-Za-z0-9]{1,12}$/, "1 to 12 letters or digits").default("USDC"),
    FINERACT_BASE_URL: z.url().default("http://localhost:8080"),
    FINERACT_TENANT: z.string().min(1).default("default"),
    FINERACT_USER: z.string().min(1).default("mifos"),
    FINERACT_PASSWORD: z.string().min(1).default("password"),
    RECONCILE_GL_CODE: z.string().min(1).default("11000"),
  })
  .refine((e) => e.TREASURY_ADDRESS || e.TREASURY_SECRET, { message: "set TREASURY_ADDRESS (or TREASURY_SECRET)", path: ["TREASURY_ADDRESS"] });

export interface ReconcileConfig {
  databaseUrl: string;
  treasury: string;
  glCode: string;
  range?: { from?: string; to?: string };
  stellar: { horizonUrl: string; passphrase: string; usdc: { code: string; issuer: string } };
  fineract: { baseUrl: string; tenant: string; user: string; password: string };
}

export function loadReconcileConfig(env: NodeJS.ProcessEnv = process.env, range?: { from?: string; to?: string }): ReconcileConfig {
  const valid = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
  if ((range?.from && !valid(range.from)) || (range?.to && !valid(range.to)) || (range?.from && range?.to && range.from > range.to)) throw new ConfigError(["--from and --to must be valid YYYY-MM-DD dates in ascending order"]);
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // names the variable and the rule, never the value
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  }
  const e = parsed.data;
  const net = NETWORKS[e.STELLAR_NETWORK];
  return {
    databaseUrl: e.DATABASE_URL,
    treasury: e.TREASURY_ADDRESS ?? Keypair.fromSecret(e.TREASURY_SECRET!).publicKey(),
    glCode: e.RECONCILE_GL_CODE,
    ...(range?.from || range?.to ? { range } : {}),
    stellar: { horizonUrl: e.HORIZON_URL ?? net.horizonUrl, passphrase: net.passphrase, usdc: { code: e.USDC_CODE, issuer: e.USDC_ISSUER } },
    fineract: { baseUrl: e.FINERACT_BASE_URL.replace(/\/+$/, ""), tenant: e.FINERACT_TENANT, user: e.FINERACT_USER, password: e.FINERACT_PASSWORD },
  };
}
