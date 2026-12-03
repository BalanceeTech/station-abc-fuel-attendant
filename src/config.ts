import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import defaultStation from "./station.json" with { type: "json" };

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

export type StationConfig = {
  name: string;
  timezone: string;
  hours: { open: string; close: string; label: string };
  limits: { min_naira: number; max_naira: number; max_litres: number };
  payment_link_minutes: number;
  products: { code: string; name: string; price_per_litre: number; available: boolean }[];
  pumps: { number: number; product: string; open: boolean }[];
};

export function loadConfig() {
  // Bundled by default (so serverless builds include it); STATION_FILE overrides it.
  const stationFile = env("STATION_FILE");
  const station = stationFile
    ? (JSON.parse(readFileSync(resolve(stationFile), "utf8")) as StationConfig)
    : (defaultStation as StationConfig);

  const mockPaystack = env("MOCK_PAYSTACK") === "1";
  const paystackKey = env("PAYSTACK_SECRET_KEY");
  if (!mockPaystack) {
    if (!paystackKey) throw new Error("PAYSTACK_SECRET_KEY is required (or set MOCK_PAYSTACK=1 for local dev)");
    // This project is a demo: refuse live keys so no real money can move.
    if (!paystackKey.startsWith("sk_test_")) throw new Error("Only Paystack TEST keys (sk_test_...) are allowed");
  }

  const identityMode = env("IDENTITY_MODE", "header");
  if (identityMode !== "header" && identityMode !== "argument") {
    throw new Error("IDENTITY_MODE must be 'header' or 'argument'");
  }

  const databaseUrl = env("DATABASE_URL");
  // Default: Postgres (Neon) when a DATABASE_URL is present, otherwise the local JSON file.
  const storeKind = env("STORE", databaseUrl ? "postgres" : "file");
  if (storeKind !== "file" && storeKind !== "postgres") throw new Error("STORE must be 'postgres' or 'file'");

  const port = Number(env("PORT", "3000"));
  return {
    port,
    // On Vercel, fall back to the project's production domain.
    publicBaseUrl: (
      env("PUBLIC_BASE_URL") ??
      (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : undefined) ??
      `http://localhost:${port}`
    ).replace(/\/$/, ""),
    mcpAuthToken: env("MCP_AUTH_TOKEN"),
    attendantToken: env("ATTENDANT_TOKEN"),
    identityMode: identityMode as "header" | "argument",
    identityHeader: env("IDENTITY_HEADER", "x-customer-phone")!.toLowerCase(),
    paystackKey,
    mockPaystack,
    customerEmailDomain: env("CUSTOMER_EMAIL_DOMAIN", "customers.station-abc.example.com")!,
    paystackCallbackUrl: env("PAYSTACK_CALLBACK_URL"),
    store: storeKind as "file" | "postgres",
    databaseUrl,
    ordersFile: resolve(env("ORDERS_FILE", "data/orders.json")!),
    station,
  };
}

export type AppConfig = ReturnType<typeof loadConfig>;
