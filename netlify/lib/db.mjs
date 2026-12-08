// Database access. Production uses Neon's serverless HTTP driver.
// Tests can swap in another driver with setDriver().
import { neon } from '@neondatabase/serverless';

let driver = null;

function defaultDriver() {
  const url = process.env.DATABASE_URL || process.env.NETLIFY_DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set.');
  const sql = neon(url);
  return {
    query: (text, params = []) => sql.query(text, params),
    // Runs every statement in one transaction (all succeed or none do).
    transaction: (statements) =>
      sql.transaction(statements.map(([text, params]) => sql.query(text, params || []))),
  };
}

export function setDriver(d) {
  driver = d;
}

function get() {
  if (!driver) driver = defaultDriver();
  return driver;
}

export async function query(text, params = []) {
  return get().query(text, params);
}

export async function one(text, params = []) {
  const rows = await query(text, params);
  return rows[0] ?? null;
}

export async function transaction(statements) {
  return get().transaction(statements);
}
