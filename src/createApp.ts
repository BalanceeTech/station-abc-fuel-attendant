import { timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AppConfig } from "./config.js";
import { FuelService, naira } from "./fuel.js";
import { buildMcpServer } from "./mcp.js";
import { MockPaystack, PaystackClient, type PaymentGateway } from "./paystack.js";
import { FileStore } from "./store/fileStore.js";
import { migrate, neonDb, PostgresStore, type Db } from "./store/postgresStore.js";
import type { Store } from "./store/types.js";

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function requireBearer(token: string | undefined, name: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!token) return res.status(503).json({ error: `${name} is not configured on this server` });
    const got = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    if (!safeEqual(got, token)) return res.status(401).json({ error: "unauthorized" });
    next();
  };
}

export async function createApp(
  cfg: AppConfig,
  deps?: { db?: Db; gateway?: PaymentGateway; now?: () => Date },
) {
  let store: Store;
  let db: Db | undefined;
  if (cfg.store === "file") {
    store = new FileStore(cfg.ordersFile, cfg.station);
  } else {
    db = deps?.db ?? neonDb(cfg.databaseUrl ?? missing("DATABASE_URL"));
    await migrate(db, cfg.station); // idempotent: creates tables, seeds missing products/pumps
    store = new PostgresStore(db);
  }

  let gateway: PaymentGateway;
  if (deps?.gateway) gateway = deps.gateway;
  else if (cfg.mockPaystack) {
    // On serverless hosts each request may hit a different instance, so mock payments must
    // live in the database (when we're on a real one) rather than in memory.
    const mockDb = cfg.store === "postgres" && !deps?.db ? db : undefined;
    gateway = new MockPaystack(cfg.publicBaseUrl, mockDb);
    await (gateway as MockPaystack).init();
  } else gateway = new PaystackClient(cfg.paystackKey!);
  const svc = new FuelService(
    store,
    gateway,
    cfg.station,
    { customerEmailDomain: cfg.customerEmailDomain, callbackUrl: cfg.paystackCallbackUrl },
    deps?.now,
  );

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "256kb" }));

  app.get("/", (_req, res) => {
    res.json({ name: "Station ABC fuel MCP server", mcp_endpoint: "/mcp", health: "/health" });
  });
  app.get("/health", (_req, res) => {
    res.json({ ok: true, store: cfg.store, paystack: cfg.mockPaystack ? "mock" : "test" });
  });

  // ---------- MCP (Streamable HTTP, stateless: one server per request) ----------
  const mcpAuth = cfg.mcpAuthToken
    ? requireBearer(cfg.mcpAuthToken, "MCP_AUTH_TOKEN")
    : (_req: Request, _res: Response, next: NextFunction) => next();

  app.post("/mcp", mcpAuth, async (req, res) => {
    // Legacy deployments sent X-Customer-Phone; accept it too.
    const h = req.headers[cfg.identityHeader] ?? req.headers["x-customer-phone"];
    const server = buildMcpServer(svc, Array.isArray(h) ? h[0] : h);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("mcp request failed", e);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });
  const notAllowed = (_req: Request, res: Response) =>
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  // ---------- Attendant API: look up and redeem dispense codes at the pump ----------
  const attendantAuth = requireBearer(cfg.attendantToken, "ATTENDANT_TOKEN");
  app.get("/attendant/codes/:code", attendantAuth, async (req, res) => {
    const r = await svc.lookupCode(String(req.params.code));
    res.status(r.ok ? 200 : 404).json(r);
  });
  app.post("/attendant/codes/:code/redeem", attendantAuth, async (req, res) => {
    const pump = Number(req.body?.pump);
    if (!Number.isInteger(pump)) return res.status(400).json({ ok: false, error: "PUMP_REQUIRED" });
    const r = await svc.redeemCode(String(req.params.code), pump);
    res.status(r.ok ? 200 : 409).json(r);
  });

  // ---------- Mock checkout (only with MOCK_PAYSTACK=1) ----------
  if (gateway instanceof MockPaystack) {
    app.get("/mock-pay/:ref", async (req, res) => {
      const t = await gateway.lookup(String(req.params.ref));
      if (!t) return res.status(404).send("Unknown reference");
      const ref = encodeURIComponent(String(req.params.ref));
      res.type("html").send(`<!doctype html><meta name="viewport" content="width=device-width">
<title>Mock checkout</title>
<body style="font-family:system-ui;max-width:420px;margin:40px auto;padding:0 16px">
<h2>Mock Paystack checkout</h2>
<p>Reference: <code>${ref}</code><br>Amount: <b>${naira(t.amountKobo / 100)}</b><br>Status: <b>${t.status}</b></p>
<form method="post" action="/mock-pay/${ref}"><button name="outcome" value="success">Pay</button>
<button name="outcome" value="failed">Fail</button></form>
<p style="color:#888">Mock payment for testing. No money moves.</p></body>`);
    });
    app.post("/mock-pay/:ref", express.urlencoded({ extended: false }), async (req, res) => {
      const outcome = req.body?.outcome === "failed" ? "failed" : "success";
      if (!(await gateway.settle(String(req.params.ref), outcome))) return res.status(404).send("Unknown reference");
      res.redirect(303, `/mock-pay/${encodeURIComponent(String(req.params.ref))}`);
    });
  }

  return { app, svc, gateway, store };
}

function missing(name: string): never {
  throw new Error(`${name} is required when STORE=postgres`);
}
