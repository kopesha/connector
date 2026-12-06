import { StrKey } from "@kopesha/stellar";
import { z } from "zod";

export const NETWORKS = {
  testnet: {
    horizonUrl: "https://horizon-testnet.stellar.org",
    passphrase: "Test SDF Network ; September 2015",
  },
  public: {
    horizonUrl: "https://horizon.stellar.org",
    passphrase: "Public Global Stellar Network ; September 2015",
  },
} as const;

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1),

  STELLAR_NETWORK: z.enum(["testnet", "public"]).default("testnet"),
  HORIZON_URL: z.url().optional(),
  // checked with its checksum, so a mistyped key stops the app at boot
  TREASURY_SECRET: z.string().refine((v) => StrKey.isValidEd25519SecretSeed(v), "not a valid Stellar secret key"),
  USDC_ISSUER: z.string().refine((v) => StrKey.isValidEd25519PublicKey(v), "not a valid Stellar public key"),
  USDC_CODE: z.string().regex(/^[A-Za-z0-9]{1,12}$/, "1 to 12 letters or digits").default("USDC"),

  FINERACT_BASE_URL: z.url().default("http://localhost:8080"),
  FINERACT_TENANT: z.string().min(1).default("default"),
  FINERACT_USER: z.string().min(1).default("mifos"),
  FINERACT_PASSWORD: z.string().min(1).default("password"),

  // goes into a url path, so keep it to url safe characters
  // how often to look for new repayments, and where to begin the very first time
  REPAYMENT_POLL_SECONDS: z.coerce.number().int().min(1).max(3600).default(5),
  REPAYMENT_START_FROM: z.enum(["now", "beginning"]).default("now"),

  WEBHOOK_SECRET: z.string().regex(/^[A-Za-z0-9_-]{16,}$/, "must be 16+ characters of letters, digits, _ or -"),
  ADMIN_TOKEN: z.string().min(1).optional(),
  RECONCILE_EVERY_MINUTES: z.coerce.number().int().min(0).max(525600).default(0),
  RECONCILE_RETENTION_DAYS: z.coerce.number().int().min(1).max(36500).default(90),
  RECONCILE_GL_CODE: z.string().min(1).default("11000"),
  RECONCILE_ALERT_URL: z.url({ protocol: /^https?$/ }).optional(),
  SAVINGS_ENABLED: z.enum(["true", "false"]).default("false"),
  SAVINGS_PAYMENT_TYPE_ID: z.coerce.number().int().positive().optional(),
}).refine((e) => e.SAVINGS_ENABLED !== "true" || e.SAVINGS_PAYMENT_TYPE_ID !== undefined, { path: ["SAVINGS_PAYMENT_TYPE_ID"], message: "required when savings is enabled" });


export type Config = {
  port: number;
  databaseUrl: string;
  stellar: {
    network: "testnet" | "public";
    horizonUrl: string;
    passphrase: string;
    treasurySecret: string;
    usdc: { code: string; issuer: string };
  };
  fineract: {
    baseUrl: string;
    tenant: string;
    user: string;
    password: string;
  };
  repayments: { pollSeconds: number; startFrom: "now" | "beginning" };
  webhookSecret: string;
  adminToken?: string;
  reconciliation: { everyMinutes: number; retentionDays: number; glCode: string; alertUrl?: string };
  savingsEnabled: boolean;
  savingsPaymentTypeId?: number;
};

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // only name the variable and the rule, never echo the value back
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new ConfigError(problems);
  }
  const e = parsed.data;
  const net = NETWORKS[e.STELLAR_NETWORK];
  return {
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    stellar: {
      network: e.STELLAR_NETWORK,
      horizonUrl: e.HORIZON_URL ?? net.horizonUrl,
      passphrase: net.passphrase,
      treasurySecret: e.TREASURY_SECRET,
      usdc: { code: e.USDC_CODE, issuer: e.USDC_ISSUER },
    },
    fineract: {
      baseUrl: e.FINERACT_BASE_URL.replace(/\/+$/, ""),
      tenant: e.FINERACT_TENANT,
      user: e.FINERACT_USER,
      password: e.FINERACT_PASSWORD,
    },
    repayments: { pollSeconds: e.REPAYMENT_POLL_SECONDS, startFrom: e.REPAYMENT_START_FROM },
    webhookSecret: e.WEBHOOK_SECRET,
    ...(e.ADMIN_TOKEN ? { adminToken: e.ADMIN_TOKEN } : {}),
    reconciliation: { everyMinutes: e.RECONCILE_EVERY_MINUTES, retentionDays: e.RECONCILE_RETENTION_DAYS, glCode: e.RECONCILE_GL_CODE, ...(e.RECONCILE_ALERT_URL ? { alertUrl: e.RECONCILE_ALERT_URL } : {}) },
    savingsEnabled: e.SAVINGS_ENABLED === "true",
    ...(e.SAVINGS_PAYMENT_TYPE_ID ? { savingsPaymentTypeId: e.SAVINGS_PAYMENT_TYPE_ID } : {}),
  };
}

// safe to log
export function describeConfig(c: Config) {
  return {
    port: c.port,
    stellar: { network: c.stellar.network, horizonUrl: c.stellar.horizonUrl, usdc: c.stellar.usdc },
    fineract: { baseUrl: c.fineract.baseUrl, tenant: c.fineract.tenant },
  };
}
