import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { StationConfig } from "../config.js";
import type { Order, OrderStatus, Product, Pump, Store } from "./types.js";

/**
 * Orders in a local JSON file; prices and pumps from station.json.
 * Good for local dev and single-instance hosts with a persistent disk.
 * Not for serverless hosts (their filesystem is wiped between requests).
 */
export class FileStore implements Store {
  private orders: Order[];
  // Serialise writes so concurrent tool calls don't clobber each other.
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private file: string, private station: StationConfig) {
    this.orders = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Order[]) : [];
  }

  private persist() {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.orders, null, 2));
    renameSync(tmp, this.file);
  }

  private exclusive<T>(fn: () => T): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async getProducts(): Promise<Product[]> {
    return this.station.products;
  }

  async getPumps(): Promise<Pump[]> {
    return this.station.pumps;
  }

  createOrder(order: Order) {
    return this.exclusive(() => {
      this.orders.push(order);
      this.persist();
    });
  }

  updateOrder(orderId: string, patch: Partial<Order>, onlyIfStatus?: OrderStatus[]) {
    return this.exclusive(() => {
      const o = this.orders.find((x) => x.order_id === orderId);
      if (!o) return undefined;
      if (onlyIfStatus && !onlyIfStatus.includes(o.status)) return undefined;
      Object.assign(o, patch);
      this.persist();
      return { ...o };
    });
  }

  async getOrder(orderId: string) {
    const o = this.orders.find((x) => x.order_id === orderId);
    return o && { ...o };
  }

  async listOrdersByPhone(phone: string, limit: number) {
    return this.orders
      .filter((o) => o.phone === phone)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit)
      .map((o) => ({ ...o }));
  }

  async findByDispenseCode(code: string) {
    const o = this.orders.find((x) => x.dispense_code === code && x.status === "paid");
    return o && { ...o };
  }
}
