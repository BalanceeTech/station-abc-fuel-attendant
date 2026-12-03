export type OrderStatus =
  | "pending_payment" // link sent, not paid yet
  | "paid" // Paystack confirmed; dispense code issued
  | "dispensed" // attendant redeemed the code
  | "cancelled" // customer cancelled before paying
  | "payment_failed" // Paystack says failed / reversed
  | "needs_review"; // paid amount or currency didn't match: staff must check

export type Order = {
  order_id: string;
  phone: string;
  customer_name?: string;
  product: string; // PMS | AGO
  product_name: string;
  pump: number;
  litres: number;
  price_per_litre: number; // naira, locked at order time
  total_kobo: number;
  status: OrderStatus;
  paystack_reference: string;
  payment_url: string;
  created_at: string; // ISO
  expires_at: string; // ISO: payment link / price lock expiry
  paid_at?: string;
  dispense_code?: string;
  code_valid_until?: string; // ISO
  dispensed_at?: string;
  dispensed_pump?: number;
};

export type Product = { code: string; name: string; price_per_litre: number; available: boolean };
export type Pump = { number: number; product: string; open: boolean };

export interface Store {
  /** Live prices and pump state. */
  getProducts(): Promise<Product[]>;
  getPumps(): Promise<Pump[]>;
  createOrder(order: Order): Promise<void>;
  /**
   * Apply `patch`. If `onlyIfStatus` is given, the update happens only when the order's
   * current status is one of those (atomic compare-and-set); otherwise returns undefined.
   */
  updateOrder(orderId: string, patch: Partial<Order>, onlyIfStatus?: OrderStatus[]): Promise<Order | undefined>;
  getOrder(orderId: string): Promise<Order | undefined>;
  listOrdersByPhone(phone: string, limit: number): Promise<Order[]>;
  findByDispenseCode(code: string): Promise<Order | undefined>;
}
