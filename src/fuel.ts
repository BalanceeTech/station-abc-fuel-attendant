import { createHash, randomBytes, randomInt } from "node:crypto";
import type { StationConfig } from "./config.js";
import type { PaymentGateway } from "./paystack.js";
import type { Order, Pump, Store } from "./store/types.js";

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; message: string; details?: Record<string, unknown> };

const ok = <T>(data: T): Result<T> => ({ ok: true, data });
const fail = (error: string, message: string, details?: Record<string, unknown>): Result<never> => ({
  ok: false,
  error,
  message,
  details,
});

export const naira = (n: number) => `₦${n.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
export const litresStr = (l: number) => `${l.toFixed(2)} L`;

const PRODUCT_ALIASES: Record<string, string> = {
  PMS: "PMS", PETROL: "PMS", FUEL: "PMS", GASOLINE: "PMS", PREMIUM: "PMS",
  AGO: "AGO", DIESEL: "AGO",
  DPK: "DPK", KEROSENE: "DPK", KERO: "DPK",
  LPG: "LPG", GAS: "LPG",
};

export function normalizeProduct(input: string): string {
  const key = input.trim().toUpperCase().replace(/[^A-Z]/g, "");
  return PRODUCT_ALIASES[key] ?? key;
}

/** Digits only, Nigerian local numbers converted to 234 format. */
export function normalizePhone(raw: string): string {
  let d = raw.replace(/\D/g, "");
  if (d.startsWith("0") && d.length === 11) d = `234${d.slice(1)}`;
  return d;
}

/**
 * The customer key Chord gives us ({{chord.sender_id}}). On WhatsApp it's a phone number, so
 * "+234 801…", "0801…" and "234801…" are the same person. Other routes (e.g. Chord Connect apps
 * such as the WhatsApp simulator) send an opaque id, which is kept exactly as given.
 */
export function normalizeCustomerId(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  if (/^[+\d\s\-().]+$/.test(v)) {
    const p = normalizePhone(v);
    return p.length >= 7 ? p : undefined;
  }
  return /^[\w.:@|+=\-]{3,128}$/.test(v) ? v : undefined;
}

const ID_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const newOrderId = () => `ABC-${Array.from({ length: 5 }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join("")}`;

export type QuoteInput = { product: string; pump_number: number; amount_naira?: number; litres?: number };

export type Quote = {
  product: string;
  product_name: string;
  pump: number;
  litres: number;
  price_per_litre: number;
  total_kobo: number;
};

export class FuelService {
  constructor(
    private store: Store,
    private gateway: PaymentGateway,
    private station: StationConfig,
    private opts: { customerEmailDomain: string; callbackUrl?: string },
    private now: () => Date = () => new Date(),
  ) {}

  // ---------- time helpers (station's local timezone) ----------

  private localParts(d: Date) {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: this.station.timezone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      timeZoneName: "longOffset",
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const offset = get("timeZoneName").replace("GMT", "") || "+00:00";
    return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}`, offset };
  }

  isOpen(d = this.now()): boolean {
    const { open, close } = this.station.hours;
    const t = this.localParts(d).time;
    return open <= close ? t >= open && t < close : t >= open || t < close; // handles overnight hours
  }

  private endOfLocalDay(d: Date): string {
    const { date, offset } = this.localParts(d);
    return new Date(`${date}T23:59:59${offset}`).toISOString();
  }

  // ---------- read-only ----------

  async stationStatus() {
    const [products, pumps] = await Promise.all([this.store.getProducts(), this.store.getPumps()]);
    const open = this.isOpen();
    return ok({
      station: this.station.name,
      open,
      hours: this.station.hours.label,
      products: products.map((p) => ({
        code: p.code,
        name: p.name,
        price_per_litre: p.price_per_litre,
        price_display: `${naira(p.price_per_litre)}/L`,
        available: p.available,
        open_pumps: pumps.filter((x) => x.product === p.code && x.open).map((x) => x.number),
      })),
      pumps: pumps.map((p) => ({ number: p.number, product: p.product, open: p.open })),
      limits: {
        min: naira(this.station.limits.min_naira),
        max: `${naira(this.station.limits.max_naira)} or ${this.station.limits.max_litres} L`,
      },
      price_lock_minutes: this.station.payment_link_minutes,
    });
  }

  async quote(input: QuoteInput): Promise<Result<Quote & { display: Record<string, string> }>> {
    if (!this.isOpen()) return fail("STATION_CLOSED", `${this.station.name} is closed now. Hours: ${this.station.hours.label}.`);

    const [products, pumps] = await Promise.all([this.store.getProducts(), this.store.getPumps()]);
    const code = normalizeProduct(input.product);
    const product = products.find((p) => p.code === code);
    if (!product) {
      return fail("UNKNOWN_PRODUCT", `We don't sell "${input.product}".`, { products: products.map((p) => p.name) });
    }
    if (!product.available) return fail("PRODUCT_UNAVAILABLE", `${product.name} is not available right now.`);

    const pump = pumps.find((p) => p.number === input.pump_number);
    const pumpsForProduct = pumps.filter((p) => p.product === code && p.open).map((p) => p.number);
    if (!pump) {
      return fail("UNKNOWN_PUMP", `There is no pump ${input.pump_number}.`, { open_pumps_for_product: pumpsForProduct });
    }
    if (pump.product !== code) {
      return fail("WRONG_PUMP_FOR_PRODUCT", `Pump ${pump.number} dispenses ${pump.product}, not ${product.name}.`, {
        open_pumps_for_product: pumpsForProduct,
      });
    }
    if (!pump.open) {
      return fail("PUMP_CLOSED", `Pump ${pump.number} is closed right now.`, { open_pumps_for_product: pumpsForProduct });
    }

    const hasAmount = input.amount_naira !== undefined;
    const hasLitres = input.litres !== undefined;
    if (hasAmount === hasLitres) {
      return fail("AMOUNT_REQUIRED", "Give exactly one of amount_naira or litres.");
    }

    const price = product.price_per_litre;
    let litres: number;
    let totalKobo: number;
    if (hasAmount) {
      const amount = Math.round(input.amount_naira!);
      totalKobo = amount * 100;
      // Round litres DOWN to 0.01 L so the station never dispenses more than was paid for.
      litres = Math.floor((amount / price) * 100 + 1e-9) / 100;
    } else {
      const centilitres = Math.round(input.litres! * 100);
      litres = centilitres / 100;
      // Round total UP to the next whole naira.
      totalKobo = Math.ceil((centilitres * price) / 100 - 1e-9) * 100;
    }

    const { min_naira, max_naira, max_litres } = this.station.limits;
    const total = totalKobo / 100;
    if (litres <= 0 || total < min_naira) {
      return fail("BELOW_MINIMUM", `Minimum order is ${naira(min_naira)}.`, { min_naira });
    }
    if (total > max_naira || litres > max_litres) {
      return fail("ABOVE_MAXIMUM", `Maximum order is ${naira(max_naira)} or ${max_litres} L.`, {
        max_naira,
        max_litres,
        max_litres_at_this_price: Math.min(max_litres, Math.floor((max_naira / price) * 100) / 100),
      });
    }

    return ok({
      product: code,
      product_name: product.name,
      pump: pump.number,
      litres,
      price_per_litre: price,
      total_kobo: totalKobo,
      display: {
        product: product.name,
        pump: `Pump ${pump.number}`,
        litres: litresStr(litres),
        price: `${naira(price)}/L`,
        total: naira(total),
      },
    });
  }

  // ---------- orders ----------

  private orderView(o: Order) {
    const now = this.now();
    const expired = o.status === "pending_payment" && new Date(o.expires_at) < now;
    const codeValid = o.status === "paid" && !!o.code_valid_until && new Date(o.code_valid_until) >= now;
    return {
      order_id: o.order_id,
      status: expired ? "expired" : o.status,
      product: o.product_name,
      pump: o.pump,
      litres: o.litres,
      price_per_litre: o.price_per_litre,
      total_naira: o.total_kobo / 100,
      display: {
        summary: `${o.product_name} · Pump ${o.pump} · ${litresStr(o.litres)} × ${naira(o.price_per_litre)}/L`,
        total: naira(o.total_kobo / 100),
      },
      created_at: o.created_at,
      ...(o.status === "pending_payment" && !expired ? { payment_url: o.payment_url, expires_at: o.expires_at } : {}),
      ...(codeValid ? { dispense_code: o.dispense_code, code_valid_until: o.code_valid_until } : {}),
      ...(o.status === "paid" && !codeValid ? { code_expired: true } : {}),
      ...(o.dispensed_at ? { dispensed_at: o.dispensed_at, dispensed_pump: o.dispensed_pump } : {}),
    };
  }

  async createOrder(phone: string, input: QuoteInput & { customer_name?: string }) {
    const q = await this.quote(input);
    if (!q.ok) return q;
    const quote = q.data;
    const now = this.now();

    // Customer said "yes" twice, or the agent retried: reuse the open order instead of a duplicate.
    const recent = await this.store.listOrdersByPhone(phone, 10);
    const dup = recent.find(
      (o) =>
        o.status === "pending_payment" &&
        new Date(o.expires_at) > now &&
        o.product === quote.product &&
        o.pump === quote.pump &&
        o.total_kobo === quote.total_kobo &&
        o.litres === quote.litres,
    );
    if (dup) return ok({ ...this.orderView(dup), reused_existing_order: true });

    const orderId = newOrderId();
    const reference = `${orderId}-${randomBytes(3).toString("hex")}`;
    let paymentUrl: string;
    try {
      const init = await this.gateway.initialize({
        // Paystack needs an email; WhatsApp gives us none, so derive a stable one from the customer id.
        email: `wa${/^\d+$/.test(phone) ? phone : createHash("sha256").update(phone).digest("hex").slice(0, 20)}@${this.opts.customerEmailDomain}`,
        amountKobo: quote.total_kobo,
        reference,
        callbackUrl: this.opts.callbackUrl,
        metadata: {
          order_id: orderId,
          phone,
          product: quote.product,
          pump: quote.pump,
          litres: quote.litres,
          custom_fields: [
            { display_name: "Order", variable_name: "order_id", value: orderId },
            { display_name: "Fuel", variable_name: "fuel", value: `${quote.product_name} · Pump ${quote.pump} · ${litresStr(quote.litres)}` },
          ],
        },
      });
      paymentUrl = init.authorizationUrl;
    } catch (e) {
      console.error("paystack initialize error", e);
      return fail("PAYMENT_PROVIDER_ERROR", "Could not create a payment link right now. Try again in a moment.");
    }

    const order: Order = {
      order_id: orderId,
      phone,
      customer_name: input.customer_name,
      product: quote.product,
      product_name: quote.product_name,
      pump: quote.pump,
      litres: quote.litres,
      price_per_litre: quote.price_per_litre,
      total_kobo: quote.total_kobo,
      status: "pending_payment",
      paystack_reference: reference,
      payment_url: paymentUrl,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + this.station.payment_link_minutes * 60_000).toISOString(),
    };
    await this.store.createOrder(order);
    return ok(this.orderView(order));
  }

  private async issueCode(): Promise<string> {
    for (let i = 0; i < 20; i++) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      if (!(await this.store.findByDispenseCode(code))) return code;
    }
    throw new Error("Could not allocate a unique dispense code");
  }

  /** Ask Paystack, and move the order to paid / failed / needs_review accordingly. */
  private async reconcile(o: Order): Promise<{ order: Order; gateway: string }> {
    if (o.status === "paid" || o.status === "dispensed" || o.status === "needs_review") {
      return { order: o, gateway: "skipped" };
    }
    const v = await this.gateway.verify(o.paystack_reference);
    // Every status change below is conditional on the status we read ("compare-and-set").
    // If two requests race (customer says "paid" twice), only one wins; the loser re-reads.
    const settle = async (patch: Partial<Order>, gateway: string) => {
      const order = (await this.store.updateOrder(o.order_id, patch, [o.status])) ?? (await this.store.getOrder(o.order_id))!;
      return { order, gateway };
    };
    if (v.state === "paid") {
      if (v.amountKobo !== o.total_kobo || v.currency !== "NGN") {
        console.warn("amount mismatch", o.order_id, v);
        return settle({ status: "needs_review" }, "amount_mismatch");
      }
      const now = this.now();
      return settle(
        {
          status: "paid",
          paid_at: v.paidAt ?? now.toISOString(),
          dispense_code: await this.issueCode(),
          code_valid_until: this.endOfLocalDay(now),
        },
        "paid",
      );
    }
    if (v.state === "failed" && o.status === "pending_payment") {
      return settle({ status: "payment_failed" }, "failed");
    }
    return { order: o, gateway: v.state };
  }

  private async ownOrder(phone: string, orderId: string) {
    const o = await this.store.getOrder(orderId.trim().toUpperCase());
    // Same error whether it doesn't exist or belongs to someone else: don't leak other customers' orders.
    return o && o.phone === phone ? o : undefined;
  }

  async verifyPayment(phone: string, orderId: string) {
    const o = await this.ownOrder(phone, orderId);
    if (!o) return fail("ORDER_NOT_FOUND", `No order ${orderId} for this customer.`);

    let result;
    try {
      result = await this.reconcile(o);
    } catch (e) {
      console.error("paystack verify error", e);
      return fail("PAYMENT_PROVIDER_ERROR", "Could not reach Paystack to check the payment. Try again in a moment.");
    }
    const view = this.orderView(result.order);
    const outcome =
      result.order.status === "paid" ? "PAID"
      : result.order.status === "dispensed" ? "ALREADY_DISPENSED"
      : result.order.status === "needs_review" ? "NEEDS_STAFF_REVIEW"
      : result.order.status === "payment_failed" ? "FAILED"
      : result.order.status === "cancelled" ? "CANCELLED_UNPAID"
      : "NOT_PAID_YET";
    return ok({ outcome, ...view });
  }

  async orderStatus(phone: string, orderId?: string) {
    if (orderId) {
      const o = await this.ownOrder(phone, orderId);
      if (!o) return fail("ORDER_NOT_FOUND", `No order ${orderId} for this customer.`);
      return ok({ orders: [this.orderView(o)] });
    }
    const orders = await this.store.listOrdersByPhone(phone, 5);
    return ok({ orders: orders.map((o) => this.orderView(o)) });
  }

  async cancelOrder(phone: string, orderId: string) {
    const o = await this.ownOrder(phone, orderId);
    if (!o) return fail("ORDER_NOT_FOUND", `No order ${orderId} for this customer.`);
    if (o.status === "cancelled") return ok({ cancelled: true, ...this.orderView(o) });
    if (o.status !== "pending_payment" && o.status !== "payment_failed") {
      return fail("CANNOT_CANCEL", `Order ${o.order_id} is ${o.status}; only unpaid orders can be cancelled. Hand over to staff.`);
    }
    // The customer may have paid moments ago: check before cancelling.
    try {
      const { order } = await this.reconcile(o);
      if (order.status === "paid" || order.status === "needs_review") {
        return fail("ALREADY_PAID", `Order ${o.order_id} has already been paid, so it can't be cancelled here.`, {
          order: this.orderView(order),
        });
      }
    } catch (e) {
      console.error("paystack verify error during cancel", e);
      return fail("PAYMENT_PROVIDER_ERROR", "Could not confirm the payment status, so the order was not cancelled. Try again.");
    }
    const order = await this.store.updateOrder(o.order_id, { status: "cancelled" }, ["pending_payment", "payment_failed"]);
    if (!order) {
      // Status changed under us (e.g. a payment was verified at the same moment).
      const latest = (await this.store.getOrder(o.order_id))!;
      return fail("CANNOT_CANCEL", `Order ${o.order_id} is now ${latest.status}; it can't be cancelled here.`, {
        order: this.orderView(latest),
      });
    }
    return ok({ cancelled: true, ...this.orderView(order) });
  }

  // ---------- attendant side ----------

  async lookupCode(code: string) {
    const o = await this.store.findByDispenseCode(code.trim());
    if (!o) return fail("CODE_NOT_FOUND", "No unused paid order with this code.");
    if (!o.code_valid_until || new Date(o.code_valid_until) < this.now()) {
      return fail("CODE_EXPIRED", "This code has expired. Send the customer to the supervisor.");
    }
    return ok(this.orderView(o));
  }

  async redeemCode(code: string, pumpNumber: number) {
    const found = await this.lookupCode(code);
    if (!found.ok) return found;
    const o = (await this.store.findByDispenseCode(code.trim()))!;
    const pumps: Pump[] = await this.store.getPumps();
    const pump = pumps.find((p) => p.number === pumpNumber);
    if (!pump) return fail("UNKNOWN_PUMP", `There is no pump ${pumpNumber}.`);
    if (pump.product !== o.product) {
      return fail("WRONG_PUMP_FOR_PRODUCT", `Pump ${pumpNumber} dispenses ${pump.product}; this code is for ${o.product_name}.`);
    }
    // Only succeeds if the order is still "paid": two attendants can't redeem the same code.
    const order = await this.store.updateOrder(
      o.order_id,
      { status: "dispensed", dispensed_at: this.now().toISOString(), dispensed_pump: pumpNumber },
      ["paid"],
    );
    if (!order) return fail("CODE_NOT_FOUND", "This code has just been used.");
    return ok({ ...this.orderView(order), preset_litres: order.litres });
  }
}
