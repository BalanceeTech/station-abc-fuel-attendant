import { neon } from "@neondatabase/serverless";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const c = new Client({ name: "vcheck", version: "1" });
await c.connect(new StreamableHTTPClientTransport(new URL("https://station-abc-fuel-attendant.vercel.app/mcp"), {
  requestInit: { headers: { Authorization: `Bearer ${process.env.MCP_AUTH_TOKEN}`, "X-Customer-Phone": "2348000000020" } } }));
const call = async (n: string, a: object) => JSON.parse(((await c.callTool({ name: n, arguments: a as any })) as any).content[0].text);
const o = await call("create_fuel_order", { product: "PMS", pump_number: 1, amount_naira: 2000 });
console.log("vercel created:", o.order_id ?? o);
const sql = neon(process.env.DATABASE_URL!);
const rows = await sql.query("SELECT order_id, status FROM orders WHERE order_id = $1", [o.order_id]);
console.log("same row in .env DB?", rows.length === 1 ? `YES (${rows[0].status})` : "NO — Vercel uses a different database");
console.log("cancel:", (await call("cancel_order", { order_id: o.order_id })).status);
await c.close();
