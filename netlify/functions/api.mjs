// Luxury Scent Decants API — replaces the Laravel backend (see the `laravel` branch).
// Every route keeps the same URL and JSON shape as routes/api.php did.
import { randomUUID, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { getStore } from '@netlify/blobs';
import { query, one, transaction } from '../lib/db.mjs';
import { HttpError, json, abort, validationError, paginate, pageParams, listParam, filled } from '../lib/http.mjs';
import { validate } from '../lib/validate.mjs';
import { hasBadWord, checkNameEmail } from '../lib/profanity.mjs';
import { authenticate, requireAdmin, issueToken, publicUser, adminEmail, ADMIN_LOCK_SECONDS } from '../lib/auth.mjs';
import { withRelations, findProduct, isUuid, sqlBuilder } from '../lib/catalog.mjs';

const STATUSES = ['pending', 'contacted', 'confirmed', 'fulfilled', 'cancelled'];
const SIZES = '2ml,3ml,5ml,10ml,15ml,30ml';

// ─── Auth ────────────────────────────────────────────────────────────────────

async function register({ body }) {
  const v = validate(body, {
    name: 'required|string|max:255',
    email: 'required|string|email|max:255',
    password: 'required|string|min:6|confirmed',
  });
  if (await one('SELECT 1 FROM users WHERE lower(email) = lower($1)', [v.email])) {
    validationError({ email: ['The email has already been taken.'] });
  }
  const errors = checkNameEmail(v.name, v.email, 'name', 'email');
  if (Object.keys(errors).length) validationError(errors);

  const role = v.email.toLowerCase() === adminEmail() ? 'admin' : 'customer';
  const user = await one(
    `INSERT INTO users (supabase_auth_id, full_name, email, password, role)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [randomUUID(), v.name, v.email, await bcrypt.hash(v.password, 12), role],
  );
  const token = await issueToken(user);
  return json({ token, user: publicUser(user) }, 201);
}

async function login({ body }) {
  const v = validate(body, { email: 'required|string|email', password: 'required|string' });
  let user = await one('SELECT * FROM users WHERE email = $1', [v.email]);
  // Laravel writes bcrypt hashes as $2y$; bcryptjs reads the identical $2b$ form.
  const hash = user?.password?.replace(/^\$2y\$/, '$2b$');
  if (!user || !hash || !(await bcrypt.compare(v.password, hash))) {
    abort(401, 'Invalid email or password.');
  }
  if (user.role === 'admin') {
    const now = Math.floor(Date.now() / 1000);
    if (user.current_session_id && now - (user.last_active_at || 0) < ADMIN_LOCK_SECONDS) {
      abort(409, 'This account is being used by another admin.');
    }
  }
  if (!user.supabase_auth_id) {
    user = await one('UPDATE users SET supabase_auth_id = $1, updated_at = now() WHERE id = $2 RETURNING *', [randomUUID(), user.id]);
  }
  const token = await issueToken(user);
  return json({ token, user: publicUser(user) });
}

async function clearAdminSession(user) {
  if (user?.role === 'admin') {
    await query('UPDATE users SET current_session_id = NULL, last_active_at = NULL, updated_at = now() WHERE id = $1', [user.id]);
  }
}

async function logout({ user }) {
  await clearAdminSession(user);
  return json({ message: 'Logged out successfully.' });
}

// ─── Profile ─────────────────────────────────────────────────────────────────

async function showMe({ user }) {
  return json(publicUser(user));
}

async function updateMe({ user, body }) {
  const v = validate(body, {
    full_name: 'required|string|max:255',
    phone: 'nullable|string|max:30',
    delivery_address: 'nullable|string|max:255',
    city: 'nullable|string|max:100',
    province: 'nullable|string|max:100',
    facebook_profile: 'nullable|string|max:255',
  });
  const errors = {};
  if (hasBadWord(v.full_name)) errors.full_name = ['Prohibited or invalid name detected. Please use a valid name.'];
  if (hasBadWord(v.delivery_address)) errors.delivery_address = ['Prohibited language detected in address.'];
  if (Object.keys(errors).length) validationError(errors);

  const keys = Object.keys(v);
  const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
  const updated = await one(
    `UPDATE users SET ${sets}, updated_at = now() WHERE id = $${keys.length + 1} RETURNING *`,
    [...keys.map((k) => v[k]), user.id],
  );
  return json({ message: 'Profile updated successfully.', user: publicUser(updated) });
}

async function meLogout({ user }) {
  await clearAdminSession(user);
  return json({ message: 'Admin session cleared successfully.' });
}

// ─── Catalog (public) ────────────────────────────────────────────────────────

async function listProducts({ url }) {
  const b = sqlBuilder();
  const where = ['products.is_active = true'];

  if (filled(url, 'search')) {
    const term = `%${url.searchParams.get('search').toLowerCase()}%`;
    where.push(`(LOWER(products.name) LIKE ${b.p(term)} OR LOWER(products.brand) LIKE ${b.p(term)})`);
  }
  const inList = (key, column) => {
    const values = listParam(url, key);
    if (values.length) where.push(`${column} = ANY(${b.p(values)}::text[])`);
  };
  inList('brands', 'products.brand');
  inList('scent_profiles', 'products.scent_profile');
  inList('demographics', 'products.demographic');

  const seasons = listParam(url, 'seasons');
  if (seasons.length) {
    where.push(`(${seasons.map((s) => `products.usage->'seasons'->>${b.p(s)} = 'true'`).join(' OR ')})`);
  }
  const times = listParam(url, 'time_of_day');
  if (times.includes('day')) where.push(`products.usage->>'day' = 'true'`);
  if (times.includes('night')) where.push(`products.usage->>'night' = 'true'`);

  const volumes = listParam(url, 'volumes');
  if (volumes.length) {
    where.push(`EXISTS (SELECT 1 FROM volume_pricing v WHERE v.product_id = products.id AND v.size = ANY(${b.p(volumes)}::text[]) AND v.is_available = true)`);
  }
  const sillage = listParam(url, 'sillage');
  if (sillage.length) where.push(`products.performance->>'sillage' = ANY(${b.p(sillage)}::text[])`);

  const accords = listParam(url, 'accords');
  if (accords.length) {
    where.push(`EXISTS (SELECT 1 FROM product_accords a WHERE a.product_id = products.id AND a.name = ANY(${b.p(accords)}::text[]))`);
  }

  let join = '';
  let order;
  switch (url.searchParams.get('sort_by') || 'recommended') {
    case 'price-asc':
      join = `LEFT JOIN volume_pricing vp ON vp.product_id = products.id AND vp.size = '10ml'`;
      order = 'COALESCE(vp.price, 999999) ASC, products.name ASC';
      break;
    case 'price-desc':
      join = `LEFT JOIN volume_pricing vp ON vp.product_id = products.id AND vp.size = '10ml'`;
      order = 'COALESCE(vp.price, 0) DESC, products.name ASC';
      break;
    case 'name-asc':
      order = 'products.name ASC';
      break;
    case 'rating':
      order = 'products.rating DESC, products.rating_count DESC';
      break;
    default:
      order = 'products.rating DESC, products.name ASC';
  }

  const base = `FROM products ${join} WHERE ${where.join(' AND ')}`;
  if (url.searchParams.has('page')) {
    const { page, perPage, offset } = pageParams(url, 12);
    const [{ count }] = await query(`SELECT count(*)::int AS count ${base}`, b.params);
    const rows = await query(`SELECT products.* ${base} ORDER BY ${order} LIMIT ${perPage} OFFSET ${offset}`, b.params);
    return json(paginate({ data: await withRelations(rows), total: count, page, perPage, path: url.origin + url.pathname }));
  }
  const rows = await query(`SELECT products.* ${base} ORDER BY ${order}`, b.params);
  return json(await withRelations(rows));
}

async function showProduct({ params }) {
  const product = await findProduct(params.id);
  if (!product) abort(404, 'Product not found.');
  return json(product);
}

async function activeBrands() {
  const rows = await query('SELECT DISTINCT brand FROM products WHERE is_active = true ORDER BY brand');
  return rows.map((r) => r.brand);
}

async function brands() {
  return json(await activeBrands());
}

async function filters() {
  const [brandList, profiles, demographics, sillage, accords] = await Promise.all([
    activeBrands(),
    query('SELECT DISTINCT scent_profile FROM products WHERE is_active = true'),
    query('SELECT DISTINCT demographic FROM products WHERE is_active = true'),
    query(`SELECT DISTINCT performance->>'sillage' AS sillage FROM products
           WHERE is_active = true AND performance IS NOT NULL ORDER BY sillage`),
    query('SELECT DISTINCT name FROM product_accords ORDER BY name'),
  ]);
  return json({
    brands: brandList,
    scent_profiles: profiles.map((r) => r.scent_profile),
    demographics: demographics.map((r) => r.demographic),
    sillage: sillage.map((r) => r.sillage).filter(Boolean),
    accords: accords.map((r) => r.name),
  });
}

// ─── Inquiries (orders) ──────────────────────────────────────────────────────

async function itemsFor(inquiryIds) {
  if (!inquiryIds.length) return new Map();
  const rows = await query('SELECT * FROM inquiry_items WHERE inquiry_id = ANY($1::uuid[])', [inquiryIds]);
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.inquiry_id)) map.set(r.inquiry_id, []);
    map.get(r.inquiry_id).push(r);
  }
  return map;
}

async function withInquiryRelations(inquiries, { user = false } = {}) {
  const items = await itemsFor(inquiries.map((i) => i.id));
  let users = new Map();
  if (user) {
    const ids = [...new Set(inquiries.map((i) => i.user_id).filter(Boolean))];
    if (ids.length) {
      const rows = await query('SELECT * FROM users WHERE id = ANY($1::uuid[])', [ids]);
      users = new Map(rows.map((u) => [u.id, publicUser(u)]));
    }
  }
  return inquiries.map((i) => {
    const out = { ...i, items: items.get(i.id) || [] };
    if (user) out.user = i.user_id ? users.get(i.user_id) || null : null;
    return out;
  });
}

function referenceCode() {
  const d = new Date();
  const date = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const rand = [...randomBytes(6)].map((x) => chars[x % chars.length]).join('');
  return `LSD-${date}-${rand}`;
}

async function createInquiry({ user, body }) {
  const v = validate(body, {
    customer_name: 'required|string|max:255',
    customer_email: 'required|email|max:255',
    customer_phone: 'required|string|max:30',
    delivery_address: 'required|string|max:255',
    city: 'required|string|max:100',
    province: 'required|string|max:100',
    facebook_profile: 'nullable|string|max:255',
    additional_notes: 'nullable|string',
    payment_method: 'required|string|in:gcash,maya,bank_transfer,cod,rcbc',
    shipping_fee: 'required|numeric|min:0',
    delivery_type: 'required|string|max:255',
    estimated_delivery_days: 'required|string|max:255',
    items: 'required|array|min:1',
    'items.*.product_id': 'required|uuid',
    'items.*.volume_pricing_id': 'required|uuid',
    'items.*.quantity': 'required|integer|min:1',
  });

  // Laravel's exists:products,id / exists:volume_pricing,id checks.
  const productIds = v.items.map((i) => i.product_id);
  const volumeIds = v.items.map((i) => i.volume_pricing_id);
  const [products, volumes] = await Promise.all([
    query('SELECT * FROM products WHERE id = ANY($1::uuid[])', [productIds]),
    query('SELECT * FROM volume_pricing WHERE id = ANY($1::uuid[])', [volumeIds]),
  ]);
  const productMap = new Map(products.map((p) => [p.id, p]));
  const volumeMap = new Map(volumes.map((x) => [x.id, x]));
  const existErrors = {};
  v.items.forEach((item, i) => {
    if (!productMap.has(item.product_id)) existErrors[`items.${i}.product_id`] = [`The selected items.${i}.product_id is invalid.`];
    if (!volumeMap.has(item.volume_pricing_id)) existErrors[`items.${i}.volume_pricing_id`] = [`The selected items.${i}.volume_pricing_id is invalid.`];
  });
  if (Object.keys(existErrors).length) validationError(existErrors);

  if (!user) {
    const errors = checkNameEmail(v.customer_name, v.customer_email, 'customer_name', 'customer_email');
    if (hasBadWord(v.additional_notes)) errors.additional_notes = ['Prohibited language detected in additional notes.'];
    if (Object.keys(errors).length) validationError(errors);
  }

  const inquiryId = randomUUID();
  let total = 0;
  const itemStatements = v.items.map((item) => {
    const product = productMap.get(item.product_id);
    const volume = volumeMap.get(item.volume_pricing_id);
    if (volume.product_id !== product.id) abort(404, 'No query results for model [App\\Models\\VolumePricing].');
    const unit = Number(volume.price);
    total += unit * item.quantity;
    return [
      `INSERT INTO inquiry_items (id, inquiry_id, product_id, volume_pricing_id, product_name, product_brand, volume_size, unit_price, quantity)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [randomUUID(), inquiryId, product.id, volume.id, product.name, product.brand, volume.size, unit, item.quantity],
    ];
  });

  // Retry on the (very unlikely) reference-code collision.
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = referenceCode();
    if (await one('SELECT 1 FROM inquiries WHERE reference_code = $1', [code])) continue;
    await transaction([
      [
        `INSERT INTO inquiries (id, user_id, reference_code, customer_name, customer_email, customer_phone,
           delivery_address, city, province, facebook_profile, additional_notes, payment_method, shipping_fee,
           delivery_type, estimated_delivery_days, status, total_estimated_price)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'pending', $16)`,
        [inquiryId, user?.id ?? null, code, v.customer_name, v.customer_email, v.customer_phone, v.delivery_address,
          v.city, v.province, v.facebook_profile ?? null, v.additional_notes ?? null, v.payment_method,
          v.shipping_fee, v.delivery_type, v.estimated_delivery_days, Math.round(total * 100) / 100],
      ],
      ...itemStatements,
    ]);
    const inquiry = await one('SELECT * FROM inquiries WHERE id = $1', [inquiryId]);
    const [loaded] = await withInquiryRelations([inquiry]);
    return json({ message: 'Order placed successfully.', reference_code: code, inquiry: loaded }, 201);
  }
  abort(500, 'Could not generate a unique reference code.');
}

async function myInquiries({ user, url }) {
  // Laravel used a fixed ->paginate(10) here.
  const { page } = pageParams(url, 10);
  const perPage = 10;
  const [{ count }] = await query('SELECT count(*)::int AS count FROM inquiries WHERE user_id = $1', [user.id]);
  const rows = await query(
    `SELECT * FROM inquiries WHERE user_id = $1 ORDER BY created_at DESC LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`,
    [user.id],
  );
  return json(paginate({ data: await withInquiryRelations(rows), total: count, page, perPage, path: url.origin + url.pathname }));
}

async function myInquiry({ user, params }) {
  const row = isUuid(params.id) ? await one('SELECT * FROM inquiries WHERE id = $1 AND user_id = $2', [params.id, user.id]) : null;
  if (!row) abort(404, 'Inquiry not found.');
  return json((await withInquiryRelations([row]))[0]);
}

// ─── Admin: inquiries ────────────────────────────────────────────────────────

async function adminInquiries({ url }) {
  const b = sqlBuilder();
  const where = [];
  if (filled(url, 'status')) where.push(`status = ${b.p(url.searchParams.get('status'))}`);
  if (filled(url, 'start_date')) where.push(`created_at::date >= ${b.p(url.searchParams.get('start_date'))}::date`);
  if (filled(url, 'end_date')) where.push(`created_at::date <= ${b.p(url.searchParams.get('end_date'))}::date`);
  if (filled(url, 'search')) {
    const term = `%${url.searchParams.get('search').toLowerCase()}%`;
    where.push(`(LOWER(reference_code) LIKE ${b.p(term)} OR LOWER(customer_name) LIKE ${b.p(term)} OR LOWER(customer_email) LIKE ${b.p(term)})`);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { page, perPage, offset } = pageParams(url, 15);
  const [{ count }] = await query(`SELECT count(*)::int AS count FROM inquiries ${clause}`, b.params);
  const rows = await query(`SELECT * FROM inquiries ${clause} ORDER BY created_at DESC LIMIT ${perPage} OFFSET ${offset}`, b.params);
  return json(paginate({ data: await withInquiryRelations(rows, { user: true }), total: count, page, perPage, path: url.origin + url.pathname }));
}

async function adminInquiry({ params }) {
  const row = isUuid(params.id) ? await one('SELECT * FROM inquiries WHERE id = $1', [params.id]) : null;
  if (!row) abort(404, 'Inquiry not found.');
  return json((await withInquiryRelations([row], { user: true }))[0]);
}

async function adminInquiryStatus({ params, body }) {
  const row = isUuid(params.id) ? await one('SELECT id FROM inquiries WHERE id = $1', [params.id]) : null;
  if (!row) abort(404, 'Inquiry not found.');
  const v = validate(body, { status: `required|string|in:${STATUSES.join(',')}` });
  const updated = await one('UPDATE inquiries SET status = $1, updated_at = now() WHERE id = $2 RETURNING *', [v.status, params.id]);
  return json({ message: 'Inquiry status updated successfully.', inquiry: (await withInquiryRelations([updated], { user: true }))[0] });
}

// ─── Admin: catalog ──────────────────────────────────────────────────────────

const PRODUCT_RULES = (strict) => ({
  name: 'required|string|max:255',
  brand: 'required|string|max:255',
  scent_profile: 'required|string|max:255',
  demographic: 'required|string|in:Masculine,Feminine,Unisex',
  image_url: 'nullable|string|max:2048',
  performance: 'required|array',
  'performance.longevity': 'required|string|max:255',
  'performance.sillage': 'required|string|max:255',
  usage: 'required|array',
  'usage.day': 'required|boolean',
  'usage.night': 'required|boolean',
  'usage.seasons': 'required|array',
  'usage.seasons.spring': 'required|boolean',
  'usage.seasons.summer': 'required|boolean',
  'usage.seasons.autumn': 'required|boolean',
  'usage.seasons.winter': 'required|boolean',
  rating: `${strict ? 'required' : 'nullable'}|numeric|min:0|max:5`,
  rating_count: `${strict ? 'required' : 'nullable'}|integer|min:0`,
  is_active: `${strict ? 'required' : 'nullable'}|boolean`,
  accords: 'nullable|array|max:5',
  'accords.*.name': 'required|string|max:255',
  'accords.*.percentage': 'required|integer|min:1|max:100',
});

const PRODUCT_COLUMNS = ['name', 'brand', 'scent_profile', 'demographic', 'image_url', 'performance', 'usage', 'rating', 'rating_count', 'is_active'];

function productValues(v) {
  const out = {};
  for (const c of PRODUCT_COLUMNS) {
    if (v[c] === undefined || v[c] === null) {
      if (c === 'image_url' && v[c] === null) out[c] = null;
      continue;
    }
    out[c] = c === 'performance' || c === 'usage' ? JSON.stringify(v[c]) : v[c];
  }
  return out;
}

function accordStatements(productId, accords) {
  return (accords || []).map((a, i) => [
    'INSERT INTO product_accords (product_id, name, percentage, sort_order) VALUES ($1, $2, $3, $4)',
    [productId, a.name, a.percentage, i],
  ]);
}

async function adminProducts({ url }) {
  const b = sqlBuilder();
  const where = [];
  if (filled(url, 'search')) {
    const term = `%${url.searchParams.get('search').toLowerCase()}%`;
    where.push(`(LOWER(name) LIKE ${b.p(term)} OR LOWER(brand) LIKE ${b.p(term)})`);
  }
  if (filled(url, 'brand')) where.push(`brand = ${b.p(url.searchParams.get('brand'))}`);
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { page, perPage, offset } = pageParams(url, 20);
  const [{ count }] = await query(`SELECT count(*)::int AS count FROM products ${clause}`, b.params);
  const rows = await query(`SELECT * FROM products ${clause} ORDER BY name ASC LIMIT ${perPage} OFFSET ${offset}`, b.params);
  return json(paginate({ data: await withRelations(rows), total: count, page, perPage, path: url.origin + url.pathname }));
}

async function adminCreateProduct({ body }) {
  const v = validate(body, PRODUCT_RULES(false));
  const values = productValues(v);
  const id = randomUUID();
  const cols = ['id', ...Object.keys(values)];
  const casts = cols.map((c, i) => `$${i + 1}${c === 'performance' || c === 'usage' ? '::jsonb' : ''}`);
  await transaction([
    [`INSERT INTO products (${cols.join(', ')}) VALUES (${casts.join(', ')})`, [id, ...Object.values(values)]],
    ...(Array.isArray(body?.accords) ? accordStatements(id, v.accords) : []),
  ]);
  return json({ message: 'Product created successfully.', product: await findProduct(id) }, 201);
}

async function adminUpdateProduct({ params, body }) {
  if (!(isUuid(params.id) && (await one('SELECT 1 FROM products WHERE id = $1', [params.id])))) abort(404, 'Product not found.');
  const v = validate(body, PRODUCT_RULES(true));
  const values = productValues(v);
  const keys = Object.keys(values);
  const sets = keys.map((k, i) => `${k} = $${i + 1}${k === 'performance' || k === 'usage' ? '::jsonb' : ''}`).join(', ');
  const statements = [[`UPDATE products SET ${sets}, updated_at = now() WHERE id = $${keys.length + 1}`, [...Object.values(values), params.id]]];
  if (body && Object.prototype.hasOwnProperty.call(body, 'accords')) {
    statements.push(['DELETE FROM product_accords WHERE product_id = $1', [params.id]]);
    statements.push(...accordStatements(params.id, v.accords));
  }
  await transaction(statements);
  return json({ message: 'Product updated successfully.', product: await findProduct(params.id) });
}

async function adminToggleProduct({ params }) {
  const row = isUuid(params.id)
    ? await one('UPDATE products SET is_active = NOT is_active, updated_at = now() WHERE id = $1 RETURNING is_active', [params.id])
    : null;
  if (!row) abort(404, 'Product not found.');
  return json({ message: 'Product status toggled successfully.', is_active: row.is_active, product: await findProduct(params.id) });
}

async function adminDeleteProduct({ params }) {
  const row = isUuid(params.id) ? await one('DELETE FROM products WHERE id = $1 RETURNING id', [params.id]) : null;
  if (!row) abort(404, 'Product not found.');
  return json({ message: 'Product deleted successfully.' });
}

// ─── Admin: image uploads (Netlify Blobs instead of public/uploads) ──────────

const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp' };

function uploads() {
  return getStore({ name: 'uploads', consistency: 'strong' });
}

function safeName(name) {
  return `${Math.floor(Date.now() / 1000)}_${String(name).replace(/[^A-Za-z0-9._-]/g, '')}`;
}

async function adminUpload({ req, body, url }) {
  let bytes;
  let filename;
  let contentType;

  if (body && body.image_base64) {
    const match = /^data:image\/(\w+);base64,/.exec(body.image_base64);
    if (!match) abort(422, 'Did not match data URI with base64 data.');
    const type = match[1].toLowerCase();
    if (!IMAGE_TYPES[type]) abort(422, 'Invalid image type.');
    bytes = Buffer.from(body.image_base64.slice(body.image_base64.indexOf(',') + 1), 'base64');
    filename = safeName(body.filename || `upload_${Math.floor(Date.now() / 1000)}.png`);
    contentType = IMAGE_TYPES[type];
  } else {
    const form = req.__form;
    const file = form?.get('file');
    if (!file || typeof file === 'string') validationError({ file: ['The file field is required.'] });
    const ext = String(file.name).split('.').pop().toLowerCase();
    if (!IMAGE_TYPES[ext] || !String(file.type).startsWith('image/')) {
      validationError({ file: ['The file field must be a file of type: jpeg, png, jpg, gif, svg, webp.'] });
    }
    if (file.size > 8192 * 1024) validationError({ file: ['The file field must not be greater than 8192 kilobytes.'] });
    bytes = Buffer.from(await file.arrayBuffer());
    filename = safeName(file.name);
    contentType = IMAGE_TYPES[ext];
  }

  await uploads().set(filename, bytes, { metadata: { contentType } });
  return json({ url: `${url.origin}/uploads/${filename}`, path: `uploads/${filename}` });
}

async function adminListUploads({ url }) {
  const { blobs } = await uploads().list();
  return json(blobs.map((b) => ({ filename: b.key, url: `${url.origin}/uploads/${b.key}` })));
}

// ─── Admin: volume pricing ───────────────────────────────────────────────────

async function adminAddVolume({ params, body }) {
  if (!(isUuid(params.productId) && (await one('SELECT 1 FROM products WHERE id = $1', [params.productId])))) abort(404, 'Product not found.');
  const v = validate(body, { size: `required|string|in:${SIZES}`, price: 'required|numeric|min:0', is_available: 'nullable|boolean' });
  if (await one('SELECT 1 FROM volume_pricing WHERE product_id = $1 AND size = $2', [params.productId, v.size])) {
    abort(422, `A pricing tier for size '${v.size}' already exists on this product.`);
  }
  const volume = await one(
    'INSERT INTO volume_pricing (product_id, size, price, is_available) VALUES ($1, $2, $3, $4) RETURNING *',
    [params.productId, v.size, v.price, v.is_available ?? true],
  );
  return json({ message: 'Volume pricing tier added successfully.', volume }, 201);
}

async function adminUpdateVolume({ params, body }) {
  if (!(isUuid(params.id) && (await one('SELECT 1 FROM volume_pricing WHERE id = $1', [params.id])))) abort(404, 'Volume pricing tier not found.');
  const v = validate(body, { price: 'required|numeric|min:0', is_available: 'required|boolean' });
  const volume = await one(
    'UPDATE volume_pricing SET price = $1, is_available = $2, updated_at = now() WHERE id = $3 RETURNING *',
    [v.price, v.is_available, params.id],
  );
  return json({ message: 'Volume pricing tier updated successfully.', volume });
}

async function adminDeleteVolume({ params }) {
  const row = isUuid(params.id) ? await one('DELETE FROM volume_pricing WHERE id = $1 RETURNING id', [params.id]) : null;
  if (!row) abort(404, 'Volume pricing tier not found.');
  return json({ message: 'Volume pricing tier deleted successfully.' });
}

// ─── Admin: dashboard stats ──────────────────────────────────────────────────

async function adminStats() {
  const [statusRows, revenue, productCounts, popular, recent] = await Promise.all([
    query('SELECT status, count(*)::int AS count FROM inquiries GROUP BY status'),
    one(`SELECT COALESCE(sum(total_estimated_price), 0) AS total FROM inquiries WHERE status IN ('confirmed', 'fulfilled')`),
    one('SELECT count(*)::int AS total, count(*) FILTER (WHERE is_active)::int AS active FROM products'),
    query(`SELECT product_brand AS brand, count(*)::int AS count, sum(quantity)::int AS items_sold
           FROM inquiry_items GROUP BY product_brand ORDER BY count DESC LIMIT 5`),
    query('SELECT * FROM inquiries ORDER BY created_at DESC LIMIT 5'),
  ]);
  const counts = Object.fromEntries(statusRows.map((r) => [r.status, r.count]));
  const statusCounts = Object.fromEntries(STATUSES.map((s) => [s, counts[s] || 0]));
  return json({
    metrics: {
      total_inquiries: Object.values(statusCounts).reduce((a, b) => a + b, 0),
      status_counts: statusCounts,
      total_estimated_revenue: Number(revenue.total),
      products: { total: productCounts.total, active: productCounts.active, inactive: productCounts.total - productCounts.active },
    },
    popular_brands: popular,
    recent_inquiries: await withInquiryRelations(recent),
  });
}

// ─── Live chat ───────────────────────────────────────────────────────────────

const FAQS = [
  { keywords: ['shipping', 'delivery', 'nationwide', 'tagum', 'courier', 'ship'],
    answer: 'We offer **free delivery within Tagum City** for all orders 🚚. We also ship nationwide across the Philippines via local couriers. Just fill in your delivery address at checkout!' },
  { keywords: ['decant', 'fresh decant', 'what is', 'bottle'],
    answer: 'A **Fresh Decant** is the original luxury perfume poured straight into a clean, premium travel-size glass bottle. We bottle it by hand using sterile syringes right when you order, so the scent stays 100% fresh and untouched ✨.' },
  { keywords: ['original', 'authentic', 'full bottle', 'retail', 'fake'],
    answer: "You're getting a **premium travel-size decant** (e.g., 2ml, 5ml, 10ml) from the original authentic bottle — NOT the full retail bottle. It's the perfect way to test a luxury scent before investing in the full price. All our fragrances are 100% authentic and sourced directly 🏆." },
  { keywords: ['order', 'checkout', 'payment', 'gcash', 'cod', 'cash', 'maya', 'bank', 'rcbc'],
    answer: 'To order, add your chosen decants to your inquiry bag and head to checkout. We accept **Cash on Delivery (COD), GCash, Maya, and RCBC Online Banking**. A premium digital invoice is generated instantly after checkout 📜.' },
  { keywords: ['price', 'cost', 'how much', 'ml', 'volume', 'size'],
    answer: 'Our decants start at around ₱490 for 2ml samples up to ₱4,890 for 30ml of ultra-premium fragrances. Each product page shows exact pricing by volume. Check the shop to find your perfect size! 💛' },
  { keywords: ['louis vuitton', 'lv', 'imagination', 'ombre nomade', 'symphony', 'attrape reves'],
    answer: 'We carry several Louis Vuitton fragrances including **Imagination, Ombre Nomade, Symphony**, and more. You can browse all LV decants in our shop. Want me to help find a specific one? 🌸' },
  { keywords: ['creed', 'aventus', 'green irish', 'silver mountain'],
    answer: 'We stock Creed fragrances like **Aventus** and others. Head to the Shop and filter by brand to see all available Creed decants! 👑' },
  { keywords: ['track', 'tracking', 'where is my order', 'status'],
    answer: 'After your order is placed, you can track its status by logging into your account and checking **My Orders**. Our team processes orders within 1-2 business days. For urgent tracking questions, click **Talk to Seller** and we\'ll update you right away! 📦' },
  { keywords: ['return', 'refund', 'exchange', 'cancel'],
    answer: "Since our decants are freshly poured by hand per order, we generally do not accept returns for hygiene reasons. However, if there's an issue with your order (damaged, wrong item), please contact us immediately via **Talk to Seller** and we'll make it right! 🤝" },
  { keywords: ['contact', 'seller', 'human', 'help', 'support', 'talk'],
    answer: "Sure! Click the **Talk to Seller** button below and I'll connect you with our team right away 👇" },
];

async function addMessage(sessionId, sender, message) {
  return one('INSERT INTO chat_messages (chat_session_id, sender, message) VALUES ($1, $2, $3) RETURNING *', [sessionId, sender, message]);
}

async function findSession(id) {
  return isUuid(id) ? one('SELECT * FROM chat_sessions WHERE id = $1', [id]) : null;
}

async function displayInfo(sessions) {
  const ids = [...new Set(sessions.map((s) => s.user_id).filter(Boolean))];
  const users = ids.length ? await query('SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[])', [ids]) : [];
  const map = new Map(users.map((u) => [u.id, u]));
  return sessions.map((s) => ({
    display_name: s.guest_name ?? map.get(s.user_id)?.full_name ?? 'Anonymous',
    display_email: s.guest_email ?? map.get(s.user_id)?.email ?? '',
  }));
}

async function startChat({ user, body }) {
  if (!user) {
    const v = validate(body, { guest_name: 'required|string|max:100', guest_email: 'required|email|max:255' });
    const errors = checkNameEmail(v.guest_name, v.guest_email, 'guest_name', 'guest_email');
    if (Object.keys(errors).length) validationError(errors);
    body = v;
  }
  const session = await one(
    'INSERT INTO chat_sessions (guest_name, guest_email, user_id) VALUES ($1, $2, $3) RETURNING *',
    [user ? null : body.guest_name, user ? null : body.guest_email, user?.id ?? null],
  );
  const [{ display_name }] = await displayInfo([session]);
  const welcome = await addMessage(session.id, 'system',
    `👋 Hello ${display_name || 'there'}! I'm the Luxury Scent AI assistant. I can help you with shipping info, fragrance questions, pricing, and more. Type your question below, or click **Talk to Seller** anytime to chat with our team directly!`);
  return json({ session, welcome_message: welcome }, 201);
}

async function chatMessages({ params }) {
  const session = await findSession(params.sessionId);
  if (!session) abort(404, 'Chat session not found.');
  const messages = await query('SELECT * FROM chat_messages WHERE chat_session_id = $1 ORDER BY created_at ASC', [session.id]);
  return json({ session, messages });
}

async function autoReply(text) {
  const lower = text.toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const faq of FAQS) {
    const score = faq.keywords.reduce((s, k) => (lower.includes(k) ? s + k.length : s), 0);
    if (score > bestScore) {
      bestScore = score;
      best = faq;
    }
  }
  if (bestScore >= 4) return { text: best.answer, escalate: false };

  const b = sqlBuilder();
  const conds = [
    `LOWER(name) LIKE ${b.p(`%${lower}%`)}`,
    `LOWER(brand) LIKE ${b.p(`%${lower}%`)}`,
    `LOWER(scent_profile) LIKE ${b.p(`%${lower}%`)}`,
  ];
  for (const token of lower.split(/\s+/)) {
    if (token.length >= 3) conds.push(`LOWER(name) LIKE ${b.p(`%${token}%`)}`, `LOWER(brand) LIKE ${b.p(`%${token}%`)}`);
  }
  const rows = await query(`SELECT * FROM products WHERE (${conds.join(' OR ')}) AND is_active = true LIMIT 3`, b.params);
  if (rows.length) {
    const products = await withRelations(rows, ['volumes', 'accords']);
    const lines = ['Here are some fragrances I found that match your query 🌸\n'];
    for (const p of products) {
      const cheapest = [...p.volumes].sort((x, y) => Number(x.price) - Number(y.price))[0];
      const price = cheapest ? `from ₱${Math.round(Number(cheapest.price)).toLocaleString('en-US')}` : '';
      lines.push(`**${p.name}** by ${p.brand} — ${p.scent_profile} ${price}`);
    }
    lines.push('\nYou can browse and add them to your bag in our **Shop**. Need more info? Click **Talk to Seller**!');
    return { text: lines.join('\n'), escalate: false };
  }
  return {
    text: "I couldn't find a specific answer to that question in our database 🙏. I'm connecting you with our seller now — they'll get back to you shortly!",
    escalate: true,
  };
}

async function sendChatMessage({ params, body }) {
  const session = await findSession(params.sessionId);
  if (!session) abort(404, 'Chat session not found.');
  if (session.is_closed) abort(403, 'This conversation has been closed.');
  const v = validate(body, { message: 'required|string|max:2000' });
  if (hasBadWord(v.message)) validationError({ message: ['Prohibited language detected. Please keep messages clean.'] });

  const userMsg = await addMessage(session.id, 'user', v.message);
  await query('UPDATE chat_sessions SET last_message_at = now(), updated_at = now() WHERE id = $1', [session.id]);
  if (session.is_escalated) return json({ message: userMsg });

  const reply = await autoReply(v.message);
  const replyMsg = await addMessage(session.id, 'system', reply.text);
  if (reply.escalate) await query('UPDATE chat_sessions SET is_escalated = true, updated_at = now() WHERE id = $1', [session.id]);
  return json({ message: userMsg, ai_reply: replyMsg, escalated: reply.escalate });
}

async function escalateChat({ params }) {
  const session = await findSession(params.sessionId);
  if (!session) abort(404, 'Chat session not found.');
  if (session.is_closed) abort(403, 'Cannot escalate a closed conversation.');
  const updated = await one('UPDATE chat_sessions SET is_escalated = true, updated_at = now() WHERE id = $1 RETURNING *', [session.id]);
  const msg = await addMessage(session.id, 'system', "✅ Got it! You've been connected to our seller. Please hold on — we'll get back to you shortly! 🙏");
  return json({ session: updated, message: msg });
}

// ─── Admin: live chat ────────────────────────────────────────────────────────

function sessionSummary(s, info) {
  return {
    id: s.id,
    display_name: info.display_name,
    display_email: info.display_email,
    is_escalated: s.is_escalated,
    is_closed: s.is_closed,
    created_at: s.created_at,
  };
}

async function adminChatSessions() {
  const sessions = await query(`
    SELECT s.*, (SELECT m.message FROM chat_messages m WHERE m.chat_session_id = s.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
    FROM chat_sessions s
    ORDER BY s.is_escalated DESC, s.last_message_at DESC NULLS LAST, s.created_at DESC`);
  const info = await displayInfo(sessions);
  return json({
    data: sessions.map((s, i) => ({
      id: s.id,
      display_name: info[i].display_name,
      display_email: info[i].display_email,
      is_escalated: s.is_escalated,
      is_closed: s.is_closed,
      last_message_at: s.last_message_at,
      created_at: s.created_at,
      last_message: s.last_message ?? null,
    })),
  });
}

async function adminChatSession({ params }) {
  const session = await findSession(params.sessionId);
  if (!session) abort(404, 'Session not found.');
  const [info] = await displayInfo([session]);
  const messages = await query('SELECT id, sender, message, created_at FROM chat_messages WHERE chat_session_id = $1 ORDER BY created_at ASC', [session.id]);
  return json({ session: sessionSummary(session, info), messages });
}

async function adminChatReply({ params, body }) {
  const session = await findSession(params.sessionId);
  if (!session) abort(404, 'Session not found.');
  if (session.is_closed) abort(403, 'Cannot reply to a closed session.');
  const v = validate(body, { message: 'required|string|max:2000' });
  const msg = await addMessage(session.id, 'admin', v.message);
  await query('UPDATE chat_sessions SET last_message_at = now(), updated_at = now() WHERE id = $1', [session.id]);
  return json({ message: msg });
}

async function adminChatClose({ params }) {
  const session = await findSession(params.sessionId);
  if (!session) abort(404, 'Session not found.');
  const updated = await one('UPDATE chat_sessions SET is_closed = true, updated_at = now() WHERE id = $1 RETURNING *', [session.id]);
  const msg = await addMessage(session.id, 'system', '🔒 This conversation has been closed by the seller.');
  const [info] = await displayInfo([updated]);
  return json({ session: sessionSummary(updated, info), message: msg });
}

// ─── Router ──────────────────────────────────────────────────────────────────
// auth: undefined = public, 'optional', 'required', 'admin'

const routes = [
  ['POST', 'auth/register', register],
  ['POST', 'auth/login', login],
  ['POST', 'auth/logout', logout, 'required'],

  ['GET', 'products', listProducts],
  ['GET', 'products/:id', showProduct],
  ['GET', 'brands', brands],
  ['GET', 'filters', filters],

  ['POST', 'inquiries', createInquiry, 'optional'],
  ['POST', 'chat/sessions', startChat, 'optional'],
  ['GET', 'chat/sessions/:sessionId/messages', chatMessages, 'optional'],
  ['POST', 'chat/sessions/:sessionId/messages', sendChatMessage, 'optional'],
  ['POST', 'chat/sessions/:sessionId/escalate', escalateChat, 'optional'],

  ['GET', 'me', showMe, 'required'],
  ['PUT', 'me', updateMe, 'required'],
  ['POST', 'me/logout', meLogout, 'required'],
  ['GET', 'inquiries', myInquiries, 'required'],
  ['GET', 'inquiries/:id', myInquiry, 'required'],

  ['GET', 'admin/inquiries', adminInquiries, 'admin'],
  ['GET', 'admin/inquiries/:id', adminInquiry, 'admin'],
  ['PATCH', 'admin/inquiries/:id/status', adminInquiryStatus, 'admin'],
  ['GET', 'admin/products', adminProducts, 'admin'],
  ['POST', 'admin/products', adminCreateProduct, 'admin'],
  ['PUT', 'admin/products/:id', adminUpdateProduct, 'admin'],
  ['PATCH', 'admin/products/:id/toggle', adminToggleProduct, 'admin'],
  ['POST', 'admin/products/upload', adminUpload, 'admin'],
  ['GET', 'admin/uploads', adminListUploads, 'admin'],
  ['DELETE', 'admin/products/:id', adminDeleteProduct, 'admin'],
  ['POST', 'admin/products/:productId/volumes', adminAddVolume, 'admin'],
  ['PUT', 'admin/volumes/:id', adminUpdateVolume, 'admin'],
  ['DELETE', 'admin/volumes/:id', adminDeleteVolume, 'admin'],
  ['GET', 'admin/stats', adminStats, 'admin'],
  ['GET', 'admin/chat/sessions', adminChatSessions, 'admin'],
  ['GET', 'admin/chat/sessions/:sessionId', adminChatSession, 'admin'],
  ['POST', 'admin/chat/sessions/:sessionId/reply', adminChatReply, 'admin'],
  ['POST', 'admin/chat/sessions/:sessionId/close', adminChatClose, 'admin'],
].map(([method, pattern, handler, auth]) => {
  const names = [];
  const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, n) => { names.push(n); return '([^/]+)'; })}/?$`);
  return { method, re, names, handler, auth };
});

function match(method, path) {
  let pathMatched = false;
  for (const r of routes) {
    const m = r.re.exec(path);
    if (!m) continue;
    pathMatched = true;
    if (r.method !== method) continue;
    const params = Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
    return { route: r, params };
  }
  return { route: null, pathMatched };
}

export async function handle(req) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^.*?\/api\/v1\/?/, '');
  const method = req.method.toUpperCase();

  if (method === 'OPTIONS') return new Response(null, { status: 204 });

  try {
    const { route, params, pathMatched } = match(method, path);
    if (!route) {
      return pathMatched ? json({ message: `The ${method} method is not supported for route api/v1/${path}.` }, 405) : json({ message: 'Not Found' }, 404);
    }

    let body = {};
    const type = req.headers.get('content-type') || '';
    if (type.includes('multipart/form-data')) {
      req.__form = await req.formData();
      body = Object.fromEntries([...req.__form.entries()].filter(([, v]) => typeof v === 'string'));
    } else if (!['GET', 'HEAD', 'DELETE'].includes(method)) {
      const text = await req.text();
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          abort(400, 'Invalid JSON body.');
        }
      }
    }

    let user = null;
    if (route.auth) {
      const mode = route.auth === 'optional' ? 'optional' : 'required';
      user = await authenticate(req, mode, { isLogoutRoute: path.replace(/\/$/, '') === 'me/logout' });
      if (route.auth === 'admin') requireAdmin(user);
    }

    return await route.handler({ req, url, params, body, user });
  } catch (err) {
    if (err instanceof HttpError) return json(err.body, err.status);
    console.error(err);
    return json({ message: 'Server Error' }, 500);
  }
}

export default handle;

export const config = {
  path: '/api/v1/*',
};
