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
  app.use((_req, res) => {
    res.status(500).json({ ok: false, error: "STARTUP_FAILED", message });
  });
}

export default app;

if (cfg && !process.env.VERCEL && process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { port, store, mockPaystack, identityMode } = cfg;
  app.listen(port, () => {
    console.log(`Station ABC MCP server on :${port} (store=${store}, paystack=${mockPaystack ? "MOCK" : "test"}, identity=${identityMode})`);
  });
}
