/**
 * Minimal Paystack client: initialize a transaction, verify it.
 * Docs: https://paystack.com/docs/api/transaction/
 * Amounts are in kobo (₦1 = 100 kobo).
 */
export type InitInput = {
  email: string;
  amountKobo: number;
  reference: string;
  metadata: Record<string, unknown>;
  callbackUrl?: string;
};

export type VerifyResult = {
  /** Our simplified view of Paystack's transaction status. */
  state: "paid" | "pending" | "failed" | "not_found";
  paystackStatus?: string;
  amountKobo?: number;
  currency?: string;
  paidAt?: string;
};

export interface PaymentGateway {
  initialize(input: InitInput): Promise<{ authorizationUrl: string }>;
  verify(reference: string): Promise<VerifyResult>;
}

export class PaystackClient implements PaymentGateway {
  constructor(private secretKey: string, private baseUrl = "https://api.paystack.co") {}

  private async call<T>(path: string, init?: RequestInit): Promise<{ httpStatus: number; body: T }> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${this.secretKey}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as T;
    return { httpStatus: res.status, body };
  }

  async initialize(input: InitInput) {
    const { httpStatus, body } = await this.call<{
      status: boolean;
      message: string;
      data?: { authorization_url: string };
    }>("/transaction/initialize", {
      method: "POST",
      body: JSON.stringify({
        email: input.email,
        amount: input.amountKobo,
        currency: "NGN",
        reference: input.reference,
        metadata: input.metadata,
        ...(input.callbackUrl ? { callback_url: input.callbackUrl } : {}),
      }),
    });
    if (httpStatus >= 400 || !body.status || !body.data) {
      throw new Error(`Paystack initialize failed (${httpStatus}): ${body.message ?? "unknown error"}`);
    }
    return { authorizationUrl: body.data.authorization_url };
  }

  async verify(reference: string): Promise<VerifyResult> {
    const { httpStatus, body } = await this.call<{
      status: boolean;
      message: string;
      data?: { status: string; amount: number; currency: string; paid_at?: string };
    }>(`/transaction/verify/${encodeURIComponent(reference)}`);
    if (httpStatus === 404 || (httpStatus === 400 && /not found/i.test(body.message ?? ""))) {
      return { state: "not_found" };
    }
    if (httpStatus >= 400 || !body.data) {
      throw new Error(`Paystack verify failed (${httpStatus}): ${body.message ?? "unknown error"}`);
    }
    const s = body.data.status;
    const state = s === "success" ? "paid" : s === "failed" || s === "reversed" ? "failed" : "pending";
    return {
      state,
      paystackStatus: s,
      amountKobo: body.data.amount,
      currency: body.data.currency,
      paidAt: body.data.paid_at ?? undefined,
    };
  }
}

/**
 * Stand-in for Paystack when MOCK_PAYSTACK=1. The "payment link" points at this server's
 * /mock-pay page, where you click Pay or Fail. With a database it persists transactions
 * (needed on serverless hosts, where requests can land on different instances);
 * without one it keeps them in memory.
 */
type MockTxn = { amountKobo: number; status: "pending" | "success" | "failed"; paidAt?: string };
type Db = { query(text: string, params?: unknown[]): Promise<Record<string, unknown>[]> };

export class MockPaystack implements PaymentGateway {
  private txns = new Map<string, MockTxn>();

  constructor(private publicBaseUrl: string, private db?: Db) {}

  async init() {
    await this.db?.query(`CREATE TABLE IF NOT EXISTS mock_payments (
      reference   text PRIMARY KEY,
      amount_kobo bigint NOT NULL,
      status      text NOT NULL DEFAULT 'pending',
      paid_at     timestamptz,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`);
  }

  async initialize(input: InitInput) {
    if (this.db) {
      await this.db.query(`INSERT INTO mock_payments (reference, amount_kobo) VALUES ($1, $2)`, [
        input.reference,
        input.amountKobo,
      ]);
    } else {
      this.txns.set(input.reference, { amountKobo: input.amountKobo, status: "pending" });
    }
    return { authorizationUrl: `${this.publicBaseUrl}/mock-pay/${encodeURIComponent(input.reference)}` };
  }

  async verify(reference: string): Promise<VerifyResult> {
    const t = await this.lookup(reference);
    if (!t) return { state: "not_found" };
    const state = t.status === "success" ? "paid" : t.status === "failed" ? "failed" : "pending";
    return { state, paystackStatus: t.status, amountKobo: t.amountKobo, currency: "NGN", paidAt: t.paidAt };
  }

  /** Used by the mock checkout page. */
  async settle(reference: string, outcome: "success" | "failed"): Promise<boolean> {
    if (this.db) {
      const rows = await this.db.query(
        `UPDATE mock_payments SET status = $2, paid_at = CASE WHEN $2 = 'success' THEN now() END
         WHERE reference = $1 RETURNING reference`,
        [reference, outcome],
      );
      return rows.length > 0;
    }
    const t = this.txns.get(reference);
    if (!t) return false;
    t.status = outcome;
    if (outcome === "success") t.paidAt = new Date().toISOString();
    return true;
  }

  async lookup(reference: string): Promise<MockTxn | undefined> {
    if (!this.db) return this.txns.get(reference);
    const [r] = await this.db.query(`SELECT amount_kobo, status, paid_at FROM mock_payments WHERE reference = $1`, [reference]);
    if (!r) return undefined;
    return {
      amountKobo: Number(r.amount_kobo),
      status: r.status as MockTxn["status"],
      paidAt: r.paid_at ? new Date(r.paid_at as string).toISOString() : undefined,
    };
  }

  /** In-memory only; lets tests tamper with a transaction. */
  get(reference: string) {
    return this.txns.get(reference);
  }
}
