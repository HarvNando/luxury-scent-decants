// Creates the tables in Neon. Usage: npm run db:schema
// Reads NEON_URL (or DATABASE_URL) from .migration.env.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { loadEnv, redact } from './env.mjs';

const env = loadEnv();
const url = env.NEON_URL || env.DATABASE_URL;
if (!url) {
  console.error('Set NEON_URL in .migration.env first.');
  process.exit(1);
}

const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await client.connect();
console.log(`Applying db/schema.sql to ${redact(url)}`);
await client.query(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
const { rows } = await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`);
console.log('Tables:', rows.map((r) => r.table_name).join(', '));
await client.end();
