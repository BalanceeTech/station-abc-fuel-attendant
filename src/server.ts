/**
 * Entry point.
 * - On Vercel: the default export (the Express app) is served as a Function.
 * - Locally / on a normal Node host: `node dist/server.js` also starts listening on PORT.
 *
 * If startup fails (missing env var, database unreachable…), every request gets a 500 with the
 * reason, secrets redacted, instead of an opaque crash, so a deploy can be diagnosed from /health.
 */
import { fileURLToPath } from "node:url";
import express, { type Express } from "express";
import { loadConfig, type AppConfig } from "./config.js";
import { createApp } from "./createApp.js";

const redact = (s: string) =>
  s
    .replace(/postgres(ql)?:\/\/\S+/gi, "postgres://[redacted]")
    .replace(/sk_(test|live)_[A-Za-z0-9]+/g, "sk_$1_[redacted]");

let app: Express;
let cfg: AppConfig | undefined;
try {
  cfg = loadConfig();
  if (!cfg.mcpAuthToken) console.warn("WARNING: MCP_AUTH_TOKEN is not set; /mcp is open to anyone.");
  app = (await createApp(cfg)).app;
} catch (e) {
  const message = redact(e instanceof Error ? e.message : String(e));
  console.error("Startup failed:", message);
  app = express();
  // Names only, never values: tells you which variables this deployment can actually see.
  const expected = ["DATABASE_URL", "PAYSTACK_SECRET_KEY", "MCP_AUTH_TOKEN", "ATTENDANT_TOKEN", "MOCK_PAYSTACK"];
  const env = Object.fromEntries(expected.map((k) => [k, process.env[k] ? "set" : "missing"]));
  // Catches near-misses like "PAYSTACK_SECRET_KEY " or "paystack_secret_key".
  const similar = Object.keys(process.env).filter(
    (k) => !expected.includes(k) && expected.some((e) => k.trim().toUpperCase() === e || k.toUpperCase().includes(e.split("_")[0])),
  );
  const deployment = {
    vercel_env: process.env.VERCEL_ENV,
    commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7),
  };
  app.use((_req, res) => {
    res.status(500).json({ ok: false, error: "STARTUP_FAILED", message, env, similar_names: similar, deployment });
  });
}

export default app;

if (cfg && !process.env.VERCEL && process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { port, store, mockPaystack, identityMode } = cfg;
  app.listen(port, () => {
    console.log(`Station ABC MCP server on :${port} (store=${store}, paystack=${mockPaystack ? "MOCK" : "test"}, identity=${identityMode})`);
  });
}
