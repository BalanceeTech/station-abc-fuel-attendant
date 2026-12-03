/**
 * Create the tables in Neon and seed products/pumps from src/station.json.
 * Safe to run repeatedly: existing tables and rows (e.g. prices you've changed) are left alone.
 * The server also runs this on startup; this script is for setting up the DB before the first deploy.
 *
 *   npm run db:migrate        (reads DATABASE_URL from .env)
 */
import { loadConfig } from "../src/config.js";
import { migrate, neonDb } from "../src/store/postgresStore.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const { station } = loadConfig();
const db = neonDb(url);
await migrate(db, station);

const [{ products }] = await db.query("SELECT count(*)::int AS products FROM products");
const [{ pumps }] = await db.query("SELECT count(*)::int AS pumps FROM pumps");
const [{ orders }] = await db.query("SELECT count(*)::int AS orders FROM orders");
console.log(`Migrated. products=${products} pumps=${pumps} orders=${orders}`);
