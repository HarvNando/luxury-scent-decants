// Product loading helpers (Laravel: Product::with(['volumes', 'accords', 'notes'])).
import { query } from './db.mjs';

const SIZE_ORDER = `CASE size WHEN '2ml' THEN 1 WHEN '3ml' THEN 2 WHEN '5ml' THEN 3 WHEN '10ml' THEN 4 WHEN '15ml' THEN 5 WHEN '30ml' THEN 6 ELSE 7 END`;

function group(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.product_id)) map.set(r.product_id, []);
    map.get(r.product_id).push(r);
  }
  return map;
}

export async function withRelations(products, relations = ['volumes', 'accords', 'notes']) {
  if (!products.length) return products;
  const ids = products.map((p) => p.id);
  const [volumes, accords, notes] = await Promise.all([
    relations.includes('volumes')
      ? query(`SELECT * FROM volume_pricing WHERE product_id = ANY($1::uuid[]) ORDER BY ${SIZE_ORDER}`, [ids])
      : [],
    relations.includes('accords')
      ? query('SELECT * FROM product_accords WHERE product_id = ANY($1::uuid[]) ORDER BY sort_order ASC, percentage DESC', [ids])
      : [],
    relations.includes('notes')
      ? query('SELECT * FROM product_notes WHERE product_id = ANY($1::uuid[]) ORDER BY sort_order ASC', [ids])
      : [],
  ]);
  const v = group(volumes);
  const a = group(accords);
  const n = group(notes);
  return products.map((p) => {
    const out = { ...p };
    if (relations.includes('volumes')) out.volumes = v.get(p.id) || [];
    if (relations.includes('accords')) out.accords = a.get(p.id) || [];
    if (relations.includes('notes')) out.notes = n.get(p.id) || [];
    return out;
  });
}

export async function findProduct(id, relations) {
  if (!isUuid(id)) return null;
  const rows = await query('SELECT * FROM products WHERE id = $1', [id]);
  if (!rows.length) return null;
  return (await withRelations(rows, relations))[0];
}

export function isUuid(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

// Builds "$1, $2..." placeholders while collecting params.
export function sqlBuilder() {
  const params = [];
  return {
    params,
    p(value) {
      params.push(value);
      return `$${params.length}`;
    },
  };
}
