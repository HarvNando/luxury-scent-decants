// Copies every row from the old Supabase database into Neon.
// Usage: npm run db:copy            (copy)
//        npm run db:copy -- --check (only compare row counts and columns)
// Reads SUPABASE_URL and NEON_URL from .migration.env. Safe to re-run:
// rows that already exist in Neon (same id) are skipped.
import pg from 'pg';
import { loadEnv, redact } from './env.mjs';

const TABLES = [
  'users', 'products', 'volume_pricing', 'product_accords', 'product_notes',
  'inquiries', 'inquiry_items', 'chat_sessions', 'chat_messages',
];
const JSON_COLUMNS = new Set(['performance', 'usage']);
const CHECK_ONLY = process.argv.includes('--check');

// Laravel stored "timestamp without time zone" in UTC. Keep the raw text and
// mark it as UTC so nothing gets shifted by this computer's local time zone.
pg.types.setTypeParser(1114, (s) => `${s}Z`);
pg.types.setTypeParser(1184, (s) => s);
pg.types.setTypeParser(1700, (s) => s); // numeric: keep exact text

const env = loadEnv();
if (!env.SUPABASE_URL || !env.NEON_URL) {
  console.error('Set SUPABASE_URL and NEON_URL in .migration.env first.');
  process.exit(1);
}

const source = new pg.Client({ connectionString: env.SUPABASE_URL, ssl: { rejectUnauthorized: false } });
const target = new pg.Client({ connectionString: env.NEON_URL, ssl: { rejectUnauthorized: false } });
await source.connect();
await target.connect();
console.log(`From: ${redact(env.SUPABASE_URL)}\nTo:   ${redact(env.NEON_URL)}\n`);

async function columns(client, table) {
  const { rows } = await client.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
    [table],
  );
  return rows.map((r) => r.column_name);
}

async function count(client, table) {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM "${table}"`);
  return rows[0].n;
}

let problems = 0;
for (const table of TABLES) {
  const srcCols = await columns(source, table);
  const dstCols = await columns(target, table);
  if (!srcCols.length) {
    console.log(`- ${table}: not in Supabase, skipped`);
    continue;
  }
  if (!dstCols.length) {
    console.error(`! ${table}: missing in Neon — run "npm run db:schema" first`);
    problems++;
    continue;
  }
  const cols = srcCols.filter((c) => dstCols.includes(c));
  const dropped = srcCols.filter((c) => !dstCols.includes(c));
  if (dropped.length) console.log(`  (${table}: columns only in Supabase, not copied: ${dropped.join(', ')})`);

  const before = await count(target, table);
  const srcCount = await count(source, table);
  if (CHECK_ONLY) {
    console.log(`- ${table}: Supabase ${srcCount} rows, Neon ${before} rows`);
    continue;
  }

  const { rows } = await source.query(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "${table}"`);
  await target.query('BEGIN');
  try {
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      const params = [];
      const tuples = chunk.map((row) => {
        const ph = cols.map((c) => {
          let v = row[c];
          if (JSON_COLUMNS.has(c) && v !== null && typeof v !== 'string') v = JSON.stringify(v);
          params.push(v);
          return `$${params.length}${JSON_COLUMNS.has(c) ? '::jsonb' : ''}`;
        });
        return `(${ph.join(', ')})`;
      });
      await target.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES ${tuples.join(', ')} ON CONFLICT DO NOTHING`,
        params,
      );
    }
    await target.query('COMMIT');
  } catch (e) {
    await target.query('ROLLBACK');
    console.error(`! ${table}: copy failed — ${e.message}`);
    problems++;
    continue;
  }
  const after = await count(target, table);
  const ok = after >= srcCount;
  if (!ok) problems++;
  console.log(`${ok ? '✓' : '!'} ${table}: Supabase ${srcCount} → Neon ${after} (added ${after - before})`);
}

await source.end();
await target.end();
if (problems) console.log(`\nFinished with ${problems} problem(s).`);
else console.log(CHECK_ONLY ? '\nCheck only — nothing was copied.' : '\nDone. All tables copied.');
process.exit(problems ? 1 : 0);
