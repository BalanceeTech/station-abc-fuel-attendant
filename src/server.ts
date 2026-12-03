/**
 * Entry point.
 * - On Vercel: the default export (the Express app) is served as a Function.
 * - Locally / on a normal Node host: `node dist/server.js` also starts listening on PORT.
 */
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { createApp } from "./createApp.js";

const cfg = loadConfig();
if (!cfg.mcpAuthToken) console.warn("WARNING: MCP_AUTH_TOKEN is not set; /mcp is open to anyone.");
const { app } = await createApp(cfg);

export default app;

if (!process.env.VERCEL && process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  app.listen(cfg.port, () => {
    console.log(
      `Station ABC MCP server on :${cfg.port} (store=${cfg.store}, paystack=${cfg.mockPaystack ? "MOCK" : "test"}, identity=${cfg.identityMode})`,
    );
  });
}
