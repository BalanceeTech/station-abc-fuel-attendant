import { neon } from "@neondatabase/serverless";
const sql = neon(process.env.DATABASE_URL!);
const [info] = await sql.query("SELECT current_database() AS db, current_schema() AS schema, current_user AS usr, inet_server_addr()::text AS addr");
const u = new URL(process.env.DATABASE_URL!);
console.log("DB used by .env:", { host_endpoint: u.hostname.split(".")[0], ...info });
console.log("tables:", (await sql.query("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1,2")).map((r) => `${r.table_schema}.${r.table_name}`).join(", "));
console.table(await sql.query("SELECT order_id, phone, product, pump, litres, total_kobo/100 AS naira, status, created_at FROM orders ORDER BY created_at"));
console.table(await sql.query("SELECT code, price_per_litre, available FROM products"));
