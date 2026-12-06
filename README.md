# Station ABC – Fuel MCP server

The custom tool behind the **Station ABC digital fuel attendant**, a Chord teammate on
WhatsApp. Customers prepay for fuel in the chat; this server prices the order,
creates a **Paystack (test mode)** payment link, verifies the payment, and issues a
one-time **dispense code** that the pump attendant redeems.

```
WhatsApp ─► Chord teammate (skill: station-abc-fuel-attendant)
                 │  MCP over HTTPS · Bearer MCP_AUTH_TOKEN
                 │  order tools: customer_id ← {{chord.sender_id}} (bound by Chord, hidden from the model)
                 ▼
          this server ── /mcp ──► 6 tools ──► Paystack test API
                 │                      └───► Neon Postgres (products · pumps · orders)
                 └── /attendant/codes/:code[/redeem]  ◄── pump attendant
```

Live: `https://station-abc-fuel-attendant.vercel.app` (`/health`), MCP endpoint `/mcp`.

## The problem

At a busy Lagos filling station the slow part isn't the pump, it's paying: cashier
queues, "POS network is down", no change for cash, and arguments over how many litres
₦10,000 bought. Station ABC's digital attendant lets a driver prepay on WhatsApp
before reaching the pump. The agent shows today's price, takes product, pump and
amount, sends a Paystack link, confirms the payment with Paystack itself, and issues a
6-digit dispense code. The attendant enters the code and dispenses exactly the litres
paid for. The agent does one job end to end: **turn a WhatsApp message into fuel that
has been paid for**.

## Run the demo conversation (WhatsApp simulator)

Message the **Station ABC Fuel Attendant** teammate in Chord's WhatsApp simulator:

| You send | What should happen |
|---|---|
| `Good evening` | Greeting, today's price per litre for petrol and diesel, how it works, "which product?" (`get_station_status`) |
| `Petrol` | Asks which pump (only open petrol pumps; pump 4 is closed) |
| `Pump 2` | Asks how much (naira or litres) |
| `10k` | Quote: 9.52 L × ₦1,050 = *₦10,000*, asks to confirm (`quote_fuel`) |
| `Yes` | Order ID + Paystack test link, price locked until it expires (`create_fuel_order`) |
| `paid` *(before paying)* | "Not reflected yet", no code (`verify_payment` → `NOT_PAID_YET`) |
| Pay on the link | Paystack test card `4084 0840 8408 4081`, any future expiry, CVV `408`, PIN `0000`, OTP `123456` |
| `paid` | Dispense code in bold, pump, litres, "check the pump starts at 0.00" (`verify_payment` → `PAID`) |
| `What was my code again?` | Resends it (`get_order_status`) |

Other paths worth trying: `Pump 4` (closed, offers open pumps), `₦500,000` (over the
limit), `change it to pump 3` after the link (cancels and re-quotes), `I paid but no code`
(retries, then hands over to staff), `there's a fuel leak` (safety first, then hand over).

The real action is visible outside the chat: the order row in Neon moves
`pending_payment → paid` with its code, the transaction shows in the Paystack test
dashboard, and the attendant API can look up and redeem the code (see *Attendant API*).
In Chord's builder console (no verified sender) the agent shows prices and quotes but
says ordering happens on WhatsApp; that's deliberate (see *Design choices*).

## What's in this repo

| Path | What |
|---|---|
| `skill/station-abc-fuel-attendant/` | The Chord **skill**: `SKILL.md` + references (station, policies, FAQ, example chats). Zip this folder and upload it in Chord |
| `src/` | The **MCP tool server** below |

```bash
cd skill && zip -r ../station-abc-fuel-attendant.zip station-abc-fuel-attendant   # for upload to Chord
```

## Tools

| Tool | What it does |
|---|---|
| `get_station_status` | Prices per litre, product availability, open pumps per product, hours, limits |
| `quote_fuel` | Product + pump + (₦ amount **or** litres) → litres, total, validation. Saves nothing |
| `create_fuel_order` | Locks the price, creates a Paystack transaction, returns `payment_url` |
| `verify_payment` | Asks Paystack; on success issues a 6-digit dispense code (`outcome: PAID`) |
| `get_order_status` | This customer's order(s), incl. the code if paid and still valid |
| `cancel_order` | Cancels an **unpaid** order (checks Paystack first) |

## Design choices

- **The model never does money maths.** All prices, litres and totals are computed
  here. Litres from a naira amount are rounded *down* (station never over-dispenses);
  totals from litres are rounded *up* to the next naira.
- **Payment is verified with Paystack, never trusted from the chat.** Screenshots don't
  unlock fuel; only `GET /transaction/verify` with `status=success` **and** the exact
  amount in NGN does. A paid-but-wrong-amount transaction goes to `needs_review` for staff.
- **The customer's identity comes from Chord, not the model.** The four order tools take a
  `customer_id` that Chord fills from the verified conversation (`argument_bindings` →
  `{{chord.sender_id}}`); Chord hides it from the model and drops anything the model sends.
  Customers can only see, verify or cancel their own orders. Prices and quotes need no
  identity, so they also work in Chord's builder console (which has no verified sender).
  Phone-number ids are normalised (`+234 801…` = `0801…`); other ids, e.g. Chord Connect
  pseudonyms, are kept exactly.
- **Never keep money without giving fuel.** Cancelling checks Paystack first; a payment
  that lands after a cancel or after the price-lock expiry is still honoured.
- **No duplicate orders.** A second "yes" (or an agent retry) returns the same open order.
- **Race-safe status changes.** Every status change is a conditional `UPDATE … WHERE status = ANY(…)`.
  Two "paid" messages at once issue one code; three attendants redeeming the same code
  at once dispense once. A partial unique index keeps live codes unique.
- **Codes are one-shot and short-lived**: valid until 23:59 station time, redeemable once,
  and only at a pump that dispenses that product.
- **Test keys only.** The server refuses to start with an `sk_live_` key.
- **Paystack needs an email; WhatsApp has none.** We derive a stable placeholder from the
  phone number instead of asking the customer for one more detail.

## Run locally

Requires Node 20+.

```bash
npm install
cp .env.example .env      # set DATABASE_URL, and MOCK_PAYSTACK=1 or a real sk_test_ key
npm run db:migrate        # create tables in Neon + seed prices/pumps from src/station.json
npm run dev               # http://localhost:3000/mcp
npm test                  # 20 end-to-end tests × 2 stores (JSON file, and Postgres via PGlite)
```

With `MOCK_PAYSTACK=1`, payment links open a local `/mock-pay/...` page with **Pay** and
**Fail** buttons. Use a real `sk_test_` key to get genuine Paystack checkout pages.

Paystack test card: `4084 0840 8408 4081`, any future expiry, CVV `408`
(see Paystack's *Test Payments* docs for PIN/OTP values and other test cards).

## Database (Neon Postgres)

1. Create a project at [neon.tech](https://neon.tech) (free tier is fine). Pick a region
   close to your server host (e.g. AWS Frankfurt for Lagos traffic on a European host).
2. Copy the connection string from **Connect** into `DATABASE_URL`.
3. Run `npm run db:migrate`. The server also runs the same migration on startup, so
   this step just lets you check the DB before deploying.

The server talks to Neon over HTTPS with `@neondatabase/serverless`, so there's no
connection pool to manage and it works on any host, serverless included.

### Tables

| Table | Holds | Who edits it |
|---|---|---|
| `products` | `code`, `name`, `price_per_litre`, `available` | Station manager (price changes) |
| `pumps` | `number`, `product`, `open` | Station manager (close a pump) |
| `orders` | one row per order: who, what, how much, Paystack reference, status, dispense code, timestamps | Only this server |

Seeding from `src/station.json` only inserts rows that don't exist yet, so price changes
made in the database are never overwritten by a redeploy. Change a price live:

```sql
UPDATE products SET price_per_litre = 1080, updated_at = now() WHERE code = 'PMS';
UPDATE pumps SET open = false, updated_at = now() WHERE number = 2;
```

Useful queries for the station:

```sql
-- Today's paid orders
SELECT order_id, product, pump, litres, total_kobo / 100 AS naira, status, paid_at
FROM orders WHERE paid_at >= date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos'
ORDER BY paid_at DESC;

-- Anything staff must look at
SELECT * FROM orders WHERE status = 'needs_review';
```

Order statuses: `pending_payment → paid → dispensed`, or `cancelled`, `payment_failed`,
`needs_review` (paid amount didn't match).

## Deploy (Vercel)

Chord only reaches **public HTTPS** URLs (localhost is blocked), so deploy before connecting.
The app is a plain Express app; Vercel detects it and serves `src/server.ts`'s default
export as a Function. No `vercel.json` needed.

1. **Import the GitHub repo** in Vercel (*Add New → Project*). Framework preset: *Express*
   (auto-detected). Leave build settings as they are.
2. **Environment variables** (Production):

   | Name | Value |
   |---|---|
   | `DATABASE_URL` | Neon connection string |
   | `MCP_AUTH_TOKEN` | long random string; Chord sends it as a bearer token |
   | `ATTENDANT_TOKEN` | another long random string |
   | `PAYSTACK_SECRET_KEY` | your `sk_test_…` key, **or** set `MOCK_PAYSTACK=1` until you have one |

   `PUBLIC_BASE_URL` is optional on Vercel; it defaults to the project's production domain.
3. **Deploy**, then check `https://<project>.vercel.app/health` returns
   `{"ok":true,"store":"postgres",...}` and run the smoke test against it:
   ```bash
   SMOKE_URL=https://<project>.vercel.app npm run smoke
   ```

Neon is in `us-east-2`; Vercel's default Function region (`iad1`, Washington DC) is close to it.
With `MOCK_PAYSTACK=1` on Vercel, mock payments are stored in a `mock_payments` table so
they work across Function instances.

Any other Node host works too: build `npm install && npm run build`, start `npm start`.

## Connect to Chord

Put these in `.env` (never committed): `CHORD_API_KEY` (a key with MCP and teammate
permissions; Chord's key screen only offers those under **Full access**),
`CHORD_WORKSPACE_ID`, `CHORD_TEAMMATE_ID`. Then:

```bash
npm run chord:connect   # register/update the server, bind identity, check health, assign to teammate
npm run chord:skill     # publish skill/station-abc-fuel-attendant as a new skill version
```

`chord:connect` registers `https://station-abc-fuel-attendant.vercel.app/mcp` with bearer
auth and these bindings, so only the order tools need a verified customer:

```json
"argument_bindings": [
  {"tool": "create_fuel_order", "argument": "customer_id", "value": "{{chord.sender_id}}"},
  {"tool": "verify_payment",    "argument": "customer_id", "value": "{{chord.sender_id}}"},
  {"tool": "get_order_status",  "argument": "customer_id", "value": "{{chord.sender_id}}"},
  {"tool": "cancel_order",      "argument": "customer_id", "value": "{{chord.sender_id}}"}
]
```

Don't use a templated header such as `X-Customer-Id: {{chord.sender_id}}` instead: Chord
fills headers on every tool call, so in a chat without a verified sender (the builder
console) it blocks **all** tools, prices included.

**Where orders work:** on real channels (WhatsApp, the WhatsApp simulator) Chord verifies
the sender. The builder console has no sender, so there the agent can show prices and
quotes but explains that ordering happens on WhatsApp. To script a full test through the
API, use a key with the privileged *Trusted context* permission.

## Attendant API

```bash
# What's on this code?
curl -H "Authorization: Bearer $ATTENDANT_TOKEN" https://station-abc-fuel-attendant.vercel.app/attendant/codes/482913
# Dispense at pump 3 (must sell the same product); marks the code used
curl -X POST -H "Authorization: Bearer $ATTENDANT_TOKEN" -H "Content-Type: application/json" \
  -d '{"pump":3}' https://station-abc-fuel-attendant.vercel.app/attendant/codes/482913/redeem
```

## Layout

```
src/server.ts        entry: default-exports the app (Vercel) or listens on PORT (node)
src/createApp.ts     HTTP app: /mcp, /health, /attendant, /mock-pay
src/mcp.ts           MCP tool definitions (schemas + descriptions the model sees)
src/fuel.ts          business rules: pricing, limits, orders, verification, codes
src/paystack.ts      Paystack client (+ mock for local dev)
src/store/           Postgres (Neon) store + schema, and a JSON-file store for local dev
scripts/migrate.ts   create tables and seed products/pumps (npm run db:migrate)
src/station.json     station name, hours, limits, seed prices and pumps
test/e2e.test.ts     full flow + edge cases over real HTTP, run on both stores
```

## How I used AI tools

I built this with Claude Code as a pair programmer. I chose the business, the flow,
the stack (Neon over Sheets, Vercel, Paystack test mode) and the rules the agent must
follow, and I tested every step in Chord and the WhatsApp simulator myself. Claude Code
wrote most of the TypeScript, tests and skill text to that brief, read Chord's API docs
to find the identity-binding fix, and ran the live checks against Vercel, Neon and Chord.
The agent itself is built and run on Chord.
