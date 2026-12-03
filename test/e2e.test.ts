/**
 * End-to-end: real HTTP server + real MCP client, mock Paystack.
 * Runs the full WhatsApp flow the skill describes, plus the failure paths.
 * TEST_STORE=file (default) uses a temp JSON file; TEST_STORE=postgres runs the real
 * Postgres store and schema against PGlite (in-process Postgres), the same SQL Neon runs.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.js";
import { MockPaystack } from "../src/paystack.js";
import { createApp } from "../src/createApp.js";
import type { Db } from "../src/store/postgresStore.js";

const STORE = process.env.TEST_STORE === "postgres" ? "postgres" : "file";

const MCP_TOKEN = "test-mcp-token";
const ATT_TOKEN = "test-attendant-token";
const CUSTOMER = "+234 801 234 5678";
const OTHER = "08099998888";

let baseUrl = "";
let gateway: MockPaystack;
let close: () => void;
let clock = new Date("2026-12-03T12:00:00+01:00"); // midday in Lagos

async function setup() {
  let db: Db | undefined;
  if (STORE === "postgres") {
    const pg = new PGlite();
    db = { query: async (text, params) => (await pg.query<Record<string, unknown>>(text, params)).rows };
  }
  Object.assign(process.env, {
    MOCK_PAYSTACK: "1",
    STORE,
    DATABASE_URL: "postgres://unused-in-tests",
    ORDERS_FILE: join(mkdtempSync(join(tmpdir(), "station-abc-")), "orders.json"),
    MCP_AUTH_TOKEN: MCP_TOKEN,
    ATTENDANT_TOKEN: ATT_TOKEN,
  });
  const cfg = loadConfig();
  return { cfg, ...(await createApp(cfg, { db, now: () => clock })) };
}

async function client(phone?: string, token = MCP_TOKEN) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (phone) headers["X-Customer-Phone"] = phone;
  const c = new Client({ name: "test", version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers } }));
  return c;
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
}

async function attendant(path: string, init?: RequestInit) {
  const res = await fetch(`${baseUrl}/attendant${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${ATT_TOKEN}`, "Content-Type": "application/json" },
  });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  const s = await setup();
  assert.equal(s.cfg.store, STORE);
  gateway = s.gateway as MockPaystack;
  await new Promise<void>((resolve) => {
    const server = s.app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      process.env.PUBLIC_BASE_URL = baseUrl;
      resolve();
    });
    close = () => server.close();
  });
});
after(() => close());

describe(`MCP surface [store=${STORE}]`, () => {
  test("rejects requests without the bearer token", async () => {
    const res = await fetch(`${baseUrl}/mcp`, { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
    assert.equal(res.status, 401);
  });

  test("exposes the six tools; only the four order tools take a (Chord-bound) customer_id", async () => {
    const c = await client(CUSTOMER);
    const { tools } = await c.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["cancel_order", "create_fuel_order", "get_order_status", "get_station_status", "quote_fuel", "verify_payment"],
    );
    const withId = tools.filter((t) => "customer_id" in (t.inputSchema.properties ?? {})).map((t) => t.name).sort();
    assert.deepEqual(withId, ["cancel_order", "create_fuel_order", "get_order_status", "verify_payment"]);
    await c.close();
  });

  test("prices and quotes work with no customer identity at all (builder console)", async () => {
    const c = await client(undefined);
    assert.equal((await call(c, "get_station_status")).isError, false);
    assert.equal((await call(c, "quote_fuel", { product: "petrol", pump_number: 1, amount_naira: 5000 })).body.litres, 4.76);
    await c.close();
  });

  test("customer_id argument (Chord argument_bindings) identifies the customer", async () => {
    const c = await client(undefined);
    const o = await call(c, "create_fuel_order", { customer_id: "+234 802 000 0001", product: "PMS", pump_number: 1, amount_naira: 2500 });
    assert.equal(o.isError, false);
    // Same person written differently → same orders.
    const s = await call(c, "get_order_status", { customer_id: "08020000001" });
    assert.equal(s.body.orders[0].order_id, o.body.order_id);
    // Someone else's id can't see it.
    assert.equal((await call(c, "get_order_status", { customer_id: "2348020000002" })).body.orders.length, 0);
    await c.close();
  });

  test("a header identity wins over any argument (no spoofing via arguments)", async () => {
    const c = await client(CUSTOMER);
    const o = await call(c, "create_fuel_order", { customer_id: OTHER, product: "PMS", pump_number: 2, amount_naira: 2600 });
    const mine = await call(c, "get_order_status", { order_id: o.body.order_id });
    assert.equal(mine.body.orders[0].order_id, o.body.order_id);
    const other = await client(OTHER);
    assert.equal((await call(other, "get_order_status", { order_id: o.body.order_id })).body.error, "ORDER_NOT_FOUND");
    await Promise.all([c.close(), other.close()]);
  });

  test("non-phone customer ids (e.g. Chord Connect pseudonyms) are kept as-is", async () => {
    const c = await client(undefined);
    const a = await call(c, "create_fuel_order", { customer_id: "cc_9f2e:user-77", product: "PMS", pump_number: 3, amount_naira: 2700 });
    assert.equal(a.isError, false);
    // A different pseudonym with the same digits must NOT see it.
    assert.equal((await call(c, "get_order_status", { customer_id: "cc_9f2e:user-7-7" })).body.orders.length, 0);
    assert.equal((await call(c, "get_order_status", { customer_id: "cc_9f2e:user-77" })).body.orders[0].order_id, a.body.order_id);
    await c.close();
  });

  test("tools that touch orders refuse to run without the customer identity", async () => {
    const c = await client(undefined);
    const r = await call(c, "get_order_status");
    assert.equal(r.isError, true);
    assert.equal(r.body.error, "CUSTOMER_IDENTITY_MISSING");
    await c.close();
  });
});

describe("quotes", () => {
  test("station status lists prices and open pumps", async () => {
    const c = await client(CUSTOMER);
    const { body } = await call(c, "get_station_status");
    assert.equal(body.open, true);
    const pms = body.products.find((p: { code: string }) => p.code === "PMS");
    assert.equal(pms.price_per_litre, 1050);
    assert.equal(pms.price_display, "₦1,050/L");
    assert.deepEqual(pms.open_pumps, [1, 2, 3]); // pump 4 closed in station.json
    await c.close();
  });

  test("naira amount → litres rounded down", async () => {
    const c = await client(CUSTOMER);
    const { body } = await call(c, "quote_fuel", { product: "petrol", pump_number: 3, amount_naira: 10000 });
    assert.equal(body.litres, 9.52);
    assert.equal(body.total_kobo, 1_000_000);
    assert.equal(body.display.total, "₦10,000");
    await c.close();
  });

  test("litres → total rounded up to whole naira", async () => {
    const c = await client(CUSTOMER);
    const a = await call(c, "quote_fuel", { product: "diesel", pump_number: 5, litres: 20 });
    assert.equal(a.body.total_kobo, 2_760_000);
    const b = await call(c, "quote_fuel", { product: "PMS", pump_number: 1, litres: 3.333 });
    assert.equal(b.body.litres, 3.33);
    assert.equal(b.body.total_kobo, 349_700); // 3.33 × 1050 = 3496.5 → ₦3,497
    await c.close();
  });

  test("validation errors carry hints the agent can use", async () => {
    const c = await client(CUSTOMER);
    const wrong = await call(c, "quote_fuel", { product: "petrol", pump_number: 6, amount_naira: 5000 });
    assert.equal(wrong.body.error, "WRONG_PUMP_FOR_PRODUCT");
    assert.deepEqual(wrong.body.open_pumps_for_product, [1, 2, 3]);
    assert.equal((await call(c, "quote_fuel", { product: "petrol", pump_number: 4, amount_naira: 5000 })).body.error, "PUMP_CLOSED");
    assert.equal((await call(c, "quote_fuel", { product: "petrol", pump_number: 9, amount_naira: 5000 })).body.error, "UNKNOWN_PUMP");
    assert.equal((await call(c, "quote_fuel", { product: "kerosene", pump_number: 1, amount_naira: 5000 })).body.error, "UNKNOWN_PRODUCT");
    assert.equal((await call(c, "quote_fuel", { product: "petrol", pump_number: 1, amount_naira: 500 })).body.error, "BELOW_MINIMUM");
    assert.equal((await call(c, "quote_fuel", { product: "petrol", pump_number: 1, litres: 400 })).body.error, "ABOVE_MAXIMUM");
    assert.equal((await call(c, "quote_fuel", { product: "petrol", pump_number: 1 })).body.error, "AMOUNT_REQUIRED");
    assert.equal(
      (await call(c, "quote_fuel", { product: "petrol", pump_number: 1, litres: 5, amount_naira: 5000 })).body.error,
      "AMOUNT_REQUIRED",
    );
    await c.close();
  });
});

describe("order → pay → verify → dispense", () => {
  let orderId = "";
  let reference = "";
  let code = "";

  test("create order returns a payment link and dedupes a second 'yes'", async () => {
    const c = await client(CUSTOMER);
    const a = await call(c, "create_fuel_order", { product: "PMS", pump_number: 3, amount_naira: 10000, customer_name: "Tunde" });
    assert.equal(a.isError, false);
    assert.equal(a.body.status, "pending_payment");
    assert.match(a.body.order_id, /^ABC-[2-9A-Z]{5}$/);
    assert.match(a.body.payment_url, /\/mock-pay\//);
    assert.ok(a.body.expires_at);
    orderId = a.body.order_id;
    reference = decodeURIComponent(a.body.payment_url.split("/mock-pay/")[1]);

    const b = await call(c, "create_fuel_order", { product: "PMS", pump_number: 3, amount_naira: 10000 });
    assert.equal(b.body.order_id, orderId);
    assert.equal(b.body.reused_existing_order, true);
    await c.close();
  });

  test("verify before paying: no code", async () => {
    const c = await client(CUSTOMER);
    const r = await call(c, "verify_payment", { order_id: orderId });
    assert.equal(r.body.outcome, "NOT_PAID_YET");
    assert.equal(r.body.dispense_code, undefined);
    await c.close();
  });

  test("another customer cannot see or verify the order", async () => {
    const c = await client(OTHER);
    assert.equal((await call(c, "verify_payment", { order_id: orderId })).body.error, "ORDER_NOT_FOUND");
    assert.deepEqual((await call(c, "get_order_status")).body.orders, []);
    await c.close();
  });

  test("after Paystack confirms, verify issues a 6-digit code (idempotently)", async () => {
    // Pay through the mock checkout page, like a customer would.
    const res = await fetch(`${baseUrl}/mock-pay/${encodeURIComponent(reference)}`, {
      method: "POST",
      body: new URLSearchParams({ outcome: "success" }),
      redirect: "manual",
    });
    assert.equal(res.status, 303);

    const c = await client(CUSTOMER);
    const r = await call(c, "verify_payment", { order_id: orderId.toLowerCase() });
    assert.equal(r.body.outcome, "PAID");
    assert.match(r.body.dispense_code, /^\d{6}$/);
    code = r.body.dispense_code;
    assert.equal((await call(c, "verify_payment", { order_id: orderId })).body.dispense_code, code);

    // (The test clock is frozen, so look the order up by id rather than relying on "most recent".)
    const s = await call(c, "get_order_status", { order_id: orderId });
    assert.equal(s.body.orders[0].dispense_code, code);
    assert.equal((await call(c, "cancel_order", { order_id: orderId })).body.error, "CANNOT_CANCEL");
    await c.close();
  });

  test("attendant: wrong product pump refused, right pump redeems once", async () => {
    assert.equal((await attendant(`/codes/${code}`)).body.data.litres, 9.52);
    const wrong = await attendant(`/codes/${code}/redeem`, { method: "POST", body: JSON.stringify({ pump: 5 }) });
    assert.equal(wrong.body.error, "WRONG_PUMP_FOR_PRODUCT");
    // Pump 2 also sells petrol: attendant can redirect the customer.
    const ok = await attendant(`/codes/${code}/redeem`, { method: "POST", body: JSON.stringify({ pump: 2 }) });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.status, "dispensed");
    assert.equal(ok.body.data.preset_litres, 9.52);
    const again = await attendant(`/codes/${code}/redeem`, { method: "POST", body: JSON.stringify({ pump: 2 }) });
    assert.equal(again.body.error, "CODE_NOT_FOUND");
  });

  test("attendant API needs its own token", async () => {
    const res = await fetch(`${baseUrl}/attendant/codes/${code}`, { headers: { Authorization: `Bearer ${MCP_TOKEN}` } });
    assert.equal(res.status, 401);
  });
});

describe("edge cases", () => {
  test("cancel an unpaid order; a late payment is still honoured", async () => {
    const c = await client(CUSTOMER);
    const o = await call(c, "create_fuel_order", { product: "AGO", pump_number: 5, litres: 10 });
    const cancelled = await call(c, "cancel_order", { order_id: o.body.order_id });
    assert.equal(cancelled.body.status, "cancelled");

    // Customer pays on the still-open Paystack link anyway: we must not keep their money without fuel.
    gateway.settle(decodeURIComponent(o.body.payment_url.split("/mock-pay/")[1]), "success");
    const v = await call(c, "verify_payment", { order_id: o.body.order_id });
    assert.equal(v.body.outcome, "PAID");
    await c.close();
  });

  test("cancel checks Paystack first", async () => {
    const c = await client(CUSTOMER);
    const o = await call(c, "create_fuel_order", { product: "PMS", pump_number: 1, amount_naira: 3000 });
    gateway.settle(decodeURIComponent(o.body.payment_url.split("/mock-pay/")[1]), "success");
    const r = await call(c, "cancel_order", { order_id: o.body.order_id });
    assert.equal(r.body.error, "ALREADY_PAID");
    assert.match(r.body.order.dispense_code, /^\d{6}$/);
    await c.close();
  });

  test("amount mismatch goes to staff review, no code", async () => {
    const c = await client(CUSTOMER);
    const o = await call(c, "create_fuel_order", { product: "PMS", pump_number: 2, amount_naira: 4000 });
    const ref = decodeURIComponent(o.body.payment_url.split("/mock-pay/")[1]);
    gateway.settle(ref, "success");
    gateway.get(ref)!.amountKobo = 100_000; // paid ₦1,000 instead of ₦4,000
    const r = await call(c, "verify_payment", { order_id: o.body.order_id });
    assert.equal(r.body.outcome, "NEEDS_STAFF_REVIEW");
    assert.equal(r.body.dispense_code, undefined);
    await c.close();
  });

  test("failed payment", async () => {
    const c = await client(CUSTOMER);
    const o = await call(c, "create_fuel_order", { product: "PMS", pump_number: 2, amount_naira: 6000 });
    gateway.settle(decodeURIComponent(o.body.payment_url.split("/mock-pay/")[1]), "failed");
    assert.equal((await call(c, "verify_payment", { order_id: o.body.order_id })).body.outcome, "FAILED");
    await c.close();
  });

  test("expired link shows as expired and is not reused", async () => {
    const c = await client(CUSTOMER);
    const o = await call(c, "create_fuel_order", { product: "PMS", pump_number: 1, amount_naira: 7000 });
    clock = new Date(clock.getTime() + 31 * 60_000);
    const s = await call(c, "get_order_status", { order_id: o.body.order_id });
    assert.equal(s.body.orders[0].status, "expired");
    assert.equal(s.body.orders[0].payment_url, undefined);
    const again = await call(c, "create_fuel_order", { product: "PMS", pump_number: 1, amount_naira: 7000 });
    assert.notEqual(again.body.order_id, o.body.order_id);
    await c.close();
  });

  test("concurrent 'paid' messages issue one code; concurrent redeems dispense once", async () => {
    const c = await client(CUSTOMER);
    const o = await call(c, "create_fuel_order", { product: "PMS", pump_number: 3, amount_naira: 8000 });
    gateway.settle(decodeURIComponent(o.body.payment_url.split("/mock-pay/")[1]), "success");
    const [a, b] = await Promise.all([
      call(c, "verify_payment", { order_id: o.body.order_id }),
      call(c, "verify_payment", { order_id: o.body.order_id }),
    ]);
    assert.equal(a.body.outcome, "PAID");
    assert.equal(b.body.outcome, "PAID");
    assert.equal(a.body.dispense_code, b.body.dispense_code);

    const redeem = () =>
      attendant(`/codes/${a.body.dispense_code}/redeem`, { method: "POST", body: JSON.stringify({ pump: 3 }) });
    const results = await Promise.all([redeem(), redeem(), redeem()]);
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    await c.close();
  });

  test("dispense code expires at end of the local day", async () => {
    const c = await client(OTHER);
    const o = await call(c, "create_fuel_order", { product: "PMS", pump_number: 1, amount_naira: 2500 });
    gateway.settle(decodeURIComponent(o.body.payment_url.split("/mock-pay/")[1]), "success");
    const v = await call(c, "verify_payment", { order_id: o.body.order_id });
    assert.equal(v.body.code_valid_until, "2026-12-03T22:59:59.000Z"); // 23:59:59 Lagos (UTC+1)
    clock = new Date("2026-12-04T00:30:00+01:00");
    const s = await call(c, "get_order_status", { order_id: o.body.order_id });
    assert.equal(s.body.orders[0].dispense_code, undefined);
    assert.equal(s.body.orders[0].code_expired, true);
    assert.equal((await attendant(`/codes/${v.body.dispense_code}`)).body.error, "CODE_EXPIRED");
    clock = new Date("2026-12-03T12:00:00+01:00");
    await c.close();
  });
});
