/**
 * Smoke test a running server end to end, the way Chord would call it.
 *
 *   npm run smoke                                  # against http://localhost:3000
 *   SMOKE_URL=https://your-app.onrender.com npm run smoke
 *
 * Uses MCP_AUTH_TOKEN and ATTENDANT_TOKEN from .env. With MOCK_PAYSTACK the script pays
 * automatically; with a real sk_test_ key it prints the Paystack link and waits for you to
 * pay it with a test card.
 */
import { createInterface } from "node:readline/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = (process.env.SMOKE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const phone = process.env.SMOKE_PHONE ?? "2348000000001";

const client = new Client({ name: "smoke", version: "1.0.0" });
await client.connect(
  new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${process.env.MCP_AUTH_TOKEN}`, "X-Customer-Phone": phone } },
  }),
);

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const body = JSON.parse(r.content[0].text);
  console.log(`\n▶ ${name} ${JSON.stringify(args)}${r.isError ? "  [error]" : ""}`);
  console.log(JSON.stringify(body, null, 2));
  return body;
}

await call("get_station_status");
await call("quote_fuel", { product: "petrol", pump_number: 3, amount_naira: 10000 });
const order = await call("create_fuel_order", { product: "petrol", pump_number: 3, amount_naira: 10000, customer_name: "Smoke Test" });
await call("verify_payment", { order_id: order.order_id });

if (order.payment_url.includes("/mock-pay/")) {
  await fetch(order.payment_url, { method: "POST", body: new URLSearchParams({ outcome: "success" }), redirect: "manual" });
  console.log("\n(mock) paid the order");
} else {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await rl.question(`\nPay with a Paystack test card: ${order.payment_url}\nPress Enter when done… `);
  rl.close();
}

const paid = await call("verify_payment", { order_id: order.order_id });
if (paid.dispense_code) {
  const res = await fetch(`${base}/attendant/codes/${paid.dispense_code}/redeem`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.ATTENDANT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ pump: 3 }),
  });
  console.log(`\n▶ attendant redeem → HTTP ${res.status}`);
  console.log(JSON.stringify(await res.json(), null, 2));
}
await call("get_order_status", { order_id: order.order_id });
await client.close();
