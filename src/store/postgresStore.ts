import { neon } from "@neondatabase/serverless";
import type { StationConfig } from "../config.js";
import type { Order, OrderStatus, Product, Pump, Store } from "./types.js";

/** The only thing the store needs from a database driver. */
export type Db = { query(text: string, params?: unknown[]): Promise<Record<string, unknown>[]> };

/** Neon over HTTPS: no connection pool to manage, works on any host (serverless included). */
export function neonDb(connectionString: string): Db {
  const sql = neon(connectionString);
  return { query: (text, params = []) => sql.query(text, params) as Promise<Record<string, unknown>[]> };
}

const STATUSES: OrderStatus[] = ["pending_payment", "paid", "dispensed", "cancelled", "payment_failed", "needs_review"];

export const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS products (
     code            text PRIMARY KEY,
     name            text NOT NULL,
     price_per_litre numeric(10,2) NOT NULL CHECK (price_per_litre > 0),
     available       boolean NOT NULL DEFAULT true,
     updated_at      timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS pumps (
     number     integer PRIMARY KEY,
     product    text NOT NULL REFERENCES products(code),
     open       boolean NOT NULL DEFAULT true,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS orders (
     order_id           text PRIMARY KEY,
     phone              text NOT NULL,
     customer_name      text,
     product            text NOT NULL REFERENCES products(code),
     product_name       text NOT NULL,
     pump               integer NOT NULL REFERENCES pumps(number),
     litres             numeric(8,2) NOT NULL CHECK (litres > 0),
     price_per_litre    numeric(10,2) NOT NULL,
     total_kobo         bigint NOT NULL CHECK (total_kobo > 0),
     status             text NOT NULL CHECK (status IN (${STATUSES.map((s) => `'${s}'`).join(", ")})),
     paystack_reference text NOT NULL UNIQUE,
     payment_url        text NOT NULL,
     created_at         timestamptz NOT NULL,
     expires_at         timestamptz NOT NULL,
     paid_at            timestamptz,
     dispense_code      text,
     code_valid_until   timestamptz,
     dispensed_at       timestamptz,
     dispensed_pump     integer REFERENCES pumps(number),
     updated_at         timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS orders_phone_created_idx ON orders (phone, created_at DESC)`,
  // A live (paid, not yet dispensed) code must be unique; used codes can be recycled later.
  `CREATE UNIQUE INDEX IF NOT EXISTS orders_live_code_idx ON orders (dispense_code) WHERE status = 'paid'`,
];

/** Create tables if missing and add any products/pumps from station.json that aren't there yet. */
export async function migrate(db: Db, station: StationConfig) {
  for (const stmt of SCHEMA) await db.query(stmt);
  for (const p of station.products) {
    await db.query(
      `INSERT INTO products (code, name, price_per_litre, available) VALUES ($1, $2, $3, $4) ON CONFLICT (code) DO NOTHING`,
      [p.code, p.name, p.price_per_litre, p.available],
    );
  }
  for (const p of station.pumps) {
    await db.query(`INSERT INTO pumps (number, product, open) VALUES ($1, $2, $3) ON CONFLICT (number) DO NOTHING`, [
      p.number,
      p.product,
      p.open,
    ]);
  }
}

const ORDER_COLUMNS = [
  "order_id", "phone", "customer_name", "product", "product_name", "pump", "litres", "price_per_litre",
  "total_kobo", "status", "paystack_reference", "payment_url", "created_at", "expires_at", "paid_at",
  "dispense_code", "code_valid_until", "dispensed_at", "dispensed_pump",
] as const satisfies readonly (keyof Order)[];
const UPDATABLE = new Set<string>(ORDER_COLUMNS.filter((c) => c !== "order_id"));
const NUMERIC = new Set<string>(["pump", "litres", "price_per_litre", "total_kobo", "dispensed_pump"]);
const TIMESTAMP = new Set<string>(["created_at", "expires_at", "paid_at", "code_valid_until", "dispensed_at"]);

/** Drivers differ (numeric/bigint as strings, timestamps as Date or string): normalise to our Order type. */
function toOrder(row: Record<string, unknown>): Order {
  const o: Record<string, unknown> = {};
  for (const c of ORDER_COLUMNS) {
    const v = row[c];
    if (v === null || v === undefined) continue;
    o[c] = NUMERIC.has(c) ? Number(v) : TIMESTAMP.has(c) ? new Date(v as string | Date).toISOString() : String(v);
  }
  return o as Order;
}

const SELECT = `SELECT ${ORDER_COLUMNS.join(", ")} FROM orders`;

export class PostgresStore implements Store {
  constructor(private db: Db) {}

  async getProducts(): Promise<Product[]> {
    const rows = await this.db.query(`SELECT code, name, price_per_litre, available FROM products ORDER BY code`);
    return rows.map((r) => ({
      code: String(r.code),
      name: String(r.name),
      price_per_litre: Number(r.price_per_litre),
      available: Boolean(r.available),
    }));
  }

  async getPumps(): Promise<Pump[]> {
    const rows = await this.db.query(`SELECT number, product, open FROM pumps ORDER BY number`);
    return rows.map((r) => ({ number: Number(r.number), product: String(r.product), open: Boolean(r.open) }));
  }

  async createOrder(order: Order) {
    const values = ORDER_COLUMNS.map((c) => order[c] ?? null);
    await this.db.query(
      `INSERT INTO orders (${ORDER_COLUMNS.join(", ")}) VALUES (${ORDER_COLUMNS.map((_, i) => `$${i + 1}`).join(", ")})`,
      values,
    );
  }

  async updateOrder(orderId: string, patch: Partial<Order>, onlyIfStatus?: OrderStatus[]) {
    const entries = Object.entries(patch).filter(([k, v]) => UPDATABLE.has(k) && v !== undefined);
    const params: unknown[] = entries.map(([, v]) => v);
    const sets = entries.map(([k], i) => `${k} = $${i + 1}`);
    sets.push("updated_at = now()");
    params.push(orderId);
    let where = `order_id = $${params.length}`;
    if (onlyIfStatus) {
      params.push(onlyIfStatus);
      where += ` AND status = ANY($${params.length}::text[])`;
    }
    const rows = await this.db.query(
      `UPDATE orders SET ${sets.join(", ")} WHERE ${where} RETURNING ${ORDER_COLUMNS.join(", ")}`,
      params,
    );
    return rows[0] ? toOrder(rows[0]) : undefined;
  }

  async getOrder(orderId: string) {
    const rows = await this.db.query(`${SELECT} WHERE order_id = $1`, [orderId]);
    return rows[0] ? toOrder(rows[0]) : undefined;
  }

  async listOrdersByPhone(phone: string, limit: number) {
    const rows = await this.db.query(`${SELECT} WHERE phone = $1 ORDER BY created_at DESC LIMIT $2`, [phone, limit]);
    return rows.map(toOrder);
  }

  async findByDispenseCode(code: string) {
    const rows = await this.db.query(`${SELECT} WHERE dispense_code = $1 AND status = 'paid'`, [code]);
    return rows[0] ? toOrder(rows[0]) : undefined;
  }
}
