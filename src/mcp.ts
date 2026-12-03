import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { normalizeCustomerId, type FuelService, type Result } from "./fuel.js";

function toToolResult(r: Result<unknown>): CallToolResult {
  if (r.ok) return { content: [{ type: "text", text: JSON.stringify(r.data, null, 2) }] };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: r.error, message: r.message, ...r.details }, null, 2) }],
  };
}

const identityMissing: CallToolResult = {
  isError: true,
  content: [
    {
      type: "text",
      text: JSON.stringify({
        error: "CUSTOMER_IDENTITY_MISSING",
        message:
          "This conversation has no verified customer, so orders can't be created or looked up here. On WhatsApp this works automatically; in a test console, explain that ordering works on the station's WhatsApp line.",
      }),
    },
  ],
};

const product = z
  .string()
  .describe('Product code or name, e.g. "PMS" / "petrol" or "AGO" / "diesel".');
const pumpNumber = z.number().int().positive().describe("Pump number the customer chose.");
const amountNaira = z
  .number()
  .positive()
  .optional()
  .describe("Naira amount the customer wants to spend, e.g. 10000. Give this OR litres, not both.");
const litres = z
  .number()
  .positive()
  .optional()
  .describe("Litres the customer wants, e.g. 20. Give this OR amount_naira, not both.");
const orderId = z.string().describe('Order ID, e.g. "ABC-7K2QX".');

/**
 * Builds a fresh MCP server for one HTTP request.
 *
 * Whose orders a call touches is never chosen by the model. Chord supplies it, either:
 *  - as the `customer_id` argument of the four order tools, via Chord `argument_bindings`
 *    (`{{chord.sender_id}}`). Chord removes a bound argument from the schema the model sees and
 *    drops anything the model sends for it. This is the recommended setup: the read-only tools
 *    (prices, quotes) don't need a verified customer, so they also work in the builder console.
 *  - or as a request header (`headerCustomer`), which takes precedence when present.
 */
export function buildMcpServer(svc: FuelService, headerCustomer?: string) {
  const server = new McpServer({ name: "station-abc-fuel", version: "1.1.0" });

  const identity = {
    customer_id: z
      .string()
      .optional()
      .describe("Set automatically by the platform from the verified conversation. Never fill this in."),
  };

  const customerFrom = (args: { customer_id?: string }) =>
    normalizeCustomerId(headerCustomer) ?? normalizeCustomerId(args.customer_id);

  server.registerTool(
    "get_station_status",
    {
      title: "Station prices and pumps",
      description:
        "Today's price per litre for each product, whether each is available, which pumps are open and what each pump dispenses, opening hours and order limits. Call at the start of every conversation and whenever you need a current price.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => toToolResult(await svc.stationStatus()),
  );

  server.registerTool(
    "quote_fuel",
    {
      title: "Quote a fuel purchase",
      description:
        "Works out litres and total for a product at a pump, from either a naira amount or litres. Validates the pump, product and limits. Saves nothing. Use the returned `display` values when reading the order back to the customer.",
      inputSchema: { product, pump_number: pumpNumber, amount_naira: amountNaira, litres },
      annotations: { readOnlyHint: true },
    },
    async (args) => toToolResult(await svc.quote(args)),
  );

  server.registerTool(
    "create_fuel_order",
    {
      title: "Create order and payment link",
      description:
        "Creates the fuel order at the current price (locked until expires_at) and returns a Paystack payment_url to send the customer. Only call after the customer clearly confirmed the quote. Calling again with the same details returns the same open order instead of a duplicate.",
      inputSchema: {
        ...identity,
        product,
        pump_number: pumpNumber,
        amount_naira: amountNaira,
        litres,
        customer_name: z.string().max(60).optional().describe("Customer's first name, if they gave it."),
      },
    },
    async (args) => {
      const phone = customerFrom(args);
      if (!phone) return identityMissing;
      return toToolResult(await svc.createOrder(phone, args));
    },
  );

  server.registerTool(
    "verify_payment",
    {
      title: "Verify payment with Paystack",
      description:
        "Checks with Paystack whether the order has been paid. outcome PAID returns the dispense_code to give the customer. NOT_PAID_YET: ask them to wait and try again. FAILED: offer a new link. NEEDS_STAFF_REVIEW: hand over to a human. Never issue a code any other way.",
      inputSchema: { ...identity, order_id: orderId },
    },
    async (args) => {
      const phone = customerFrom(args);
      if (!phone) return identityMissing;
      return toToolResult(await svc.verifyPayment(phone, args.order_id));
    },
  );

  server.registerTool(
    "get_order_status",
    {
      title: "Customer's orders",
      description:
        "Looks up one of this customer's orders by ID, or their 5 most recent orders if no ID is given. Returns status, and the dispense code if paid and still valid.",
      inputSchema: { ...identity, order_id: orderId.optional() },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const phone = customerFrom(args);
      if (!phone) return identityMissing;
      return toToolResult(await svc.orderStatus(phone, args.order_id));
    },
  );

  server.registerTool(
    "cancel_order",
    {
      title: "Cancel an unpaid order",
      description:
        "Cancels one of this customer's UNPAID orders (checks Paystack first). Paid orders cannot be cancelled here: hand over to staff.",
      inputSchema: { ...identity, order_id: orderId },
      annotations: { destructiveHint: true },
    },
    async (args) => {
      const phone = customerFrom(args);
      if (!phone) return identityMissing;
      return toToolResult(await svc.cancelOrder(phone, args.order_id));
    },
  );

  return server;
}
