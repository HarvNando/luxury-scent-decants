// End-to-end test of netlify/functions/api.mjs against an in-memory Postgres
// (PGlite) loaded with db/schema.sql. Usage: npm run test:api
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import bcrypt from 'bcryptjs';
import { setDriver } from '../netlify/lib/db.mjs';
import { handle } from '../netlify/functions/api.mjs';

process.env.JWT_SECRET = 'test-secret-for-local-runs-only';
process.env.ADMIN_EMAIL = 'admin@luxuryscentdecants.com';

const db = new PGlite();
await db.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
setDriver({
  query: async (text, params = []) => (await db.query(text, params)).rows,
  transaction: (statements) =>
    db.transaction(async (tx) => {
      const out = [];
      for (const [text, params] of statements) out.push((await tx.query(text, params || [])).rows);
      return out;
    }),
});

// ─── Seed: an admin whose password hash is in Laravel's $2y$ format ──────────
const laravelHash = (await bcrypt.hash('AdminPass123', 10)).replace(/^\$2[ab]\$/, '$2y$');
await db.query(`INSERT INTO users (supabase_auth_id, full_name, email, password, role)
                VALUES (gen_random_uuid(), 'Store Admin', 'admin@luxuryscentdecants.com', $1, 'admin')`, [laravelHash]);
const mk = async (name, brand, profile, demo, rating, usage, sillage, prices) => {
  const { rows: [p] } = await db.query(
    `INSERT INTO products (name, brand, scent_profile, demographic, rating, performance, usage)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb) RETURNING id`,
    [name, brand, profile, demo, rating, JSON.stringify({ longevity: 'Long', sillage }), JSON.stringify(usage)],
  );
  for (const [size, price] of prices) {
    await db.query('INSERT INTO volume_pricing (product_id, size, price) VALUES ($1, $2, $3)', [p.id, size, price]);
  }
  await db.query(`INSERT INTO product_accords (product_id, name, percentage, sort_order) VALUES ($1, 'Woody', 80, 0), ($1, 'Citrus', 60, 1)`, [p.id]);
  await db.query(`INSERT INTO product_notes (product_id, layer, note_name, sort_order) VALUES ($1, 'top', 'Bergamot', 0)`, [p.id]);
  return p.id;
};
const summer = { day: true, night: false, seasons: { spring: true, summer: true, autumn: false, winter: false } };
const winter = { day: false, night: true, seasons: { spring: false, summer: false, autumn: true, winter: true } };
const aventus = await mk('Aventus', 'Creed', 'Fruity', 'Masculine', 4.8, summer, 'Strong', [['10ml', 1890], ['2ml', 490], ['5ml', 990]]);
const imagination = await mk('Imagination', 'Louis Vuitton', 'Citrus', 'Unisex', 4.5, winter, 'Moderate', [['10ml', 2290]]);

// ─── Tiny test harness ───────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
async function call(method, path, { body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await handle(new Request(`https://example.test/api/v1/${path}`, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
  }));
  return { status: res.status, data: JSON.parse(await res.text()) };
}
function check(name, cond, detail) {
  if (cond) passed++;
  else {
    failed++;
    console.log(`✗ ${name}`, detail !== undefined ? JSON.stringify(detail).slice(0, 300) : '');
  }
}

// Auth
let r = await call('POST', 'auth/register', { body: { name: 'Juan Dela Cruz', email: 'juan@gmail.com', password: 'secret1', password_confirmation: 'secret1' } });
check('register 201', r.status === 201 && r.data.token && !('password' in r.data.user), r.data);
const userToken = r.data.token;
r = await call('POST', 'auth/register', { body: { name: 'Juan', email: 'juan@gmail.com', password: 'secret1', password_confirmation: 'secret1' } });
check('duplicate email 422', r.status === 422 && r.data.errors.email, r.data);
r = await call('POST', 'auth/register', { body: { name: 'gago', email: 'x@mailinator.com', password: 'secret1', password_confirmation: 'secret1' } });
check('profanity + troll domain 422', r.status === 422 && r.data.errors.name && r.data.errors.email, r.data);
r = await call('POST', 'auth/register', { body: { name: 'Ana', email: 'ana@gmail.com', password: 'secret1', password_confirmation: 'nope' } });
check('password confirmation 422', r.status === 422 && r.data.errors.password, r.data);
r = await call('POST', 'auth/login', { body: { email: 'juan@gmail.com', password: 'wrong' } });
check('bad login 401', r.status === 401, r.data);
r = await call('POST', 'auth/login', { body: { email: 'juan@gmail.com', password: 'secret1' } });
check('login 200', r.status === 200 && r.data.token, r.data);

// Admin login with a Laravel ($2y$) hash, then the one-session lock
r = await call('POST', 'auth/login', { body: { email: 'admin@luxuryscentdecants.com', password: 'AdminPass123' } });
check('admin login with Laravel hash', r.status === 200 && r.data.user.role === 'admin', r.data);
const adminToken = r.data.token;
r = await call('POST', 'auth/login', { body: { email: 'admin@luxuryscentdecants.com', password: 'AdminPass123' } });
check('second admin login blocked 409', r.status === 409, r.data);

// Profile
r = await call('GET', 'me', { token: userToken });
check('me', r.status === 200 && r.data.email === 'juan@gmail.com' && !('password' in r.data), r.data);
r = await call('PUT', 'me', { token: userToken, body: { full_name: 'Juan D. Cruz', city: 'Tagum City' } });
check('update me', r.status === 200 && r.data.user.full_name === 'Juan D. Cruz' && r.data.user.city === 'Tagum City', r.data);
r = await call('PUT', 'me', { token: userToken, body: { full_name: 'Juan', delivery_address: 'ulol st' } });
check('update me profanity 422', r.status === 422 && r.data.errors.delivery_address, r.data);
r = await call('GET', 'me');
check('me without token 401', r.status === 401, r.data);
r = await call('GET', 'me', { token: 'garbage' });
check('me with bad token 401', r.status === 401, r.data);

// Catalog
r = await call('GET', 'products');
check('products list', r.status === 200 && r.data.length === 2 && r.data[0].name === 'Aventus', r.data);
check('volumes sorted by size', r.data[0].volumes.map((v) => v.size).join() === '2ml,5ml,10ml', r.data[0].volumes);
check('accords + notes loaded', r.data[0].accords.length === 2 && r.data[0].notes.length === 1, r.data[0]);
r = await call('GET', 'products?sort_by=price-desc');
check('sort price-desc', r.data[0].name === 'Imagination', r.data.map((p) => p.name));
r = await call('GET', 'products?brands=Creed');
check('filter brands', r.data.length === 1 && r.data[0].brand === 'Creed', r.data);
r = await call('GET', 'products?seasons=winter');
check('filter seasons (json)', r.data.length === 1 && r.data[0].name === 'Imagination', r.data);
r = await call('GET', 'products?time_of_day=day');
check('filter time_of_day', r.data.length === 1 && r.data[0].name === 'Aventus', r.data);
r = await call('GET', 'products?volumes=2ml');
check('filter volumes', r.data.length === 1, r.data);
r = await call('GET', 'products?sillage=Moderate&accords=Woody');
check('filter sillage + accords', r.data.length === 1 && r.data[0].name === 'Imagination', r.data);
r = await call('GET', 'products?search=aven');
check('search', r.data.length === 1, r.data);
r = await call('GET', 'products?page=1&per_page=1');
check('paginated', r.data.total === 2 && r.data.last_page === 2 && r.data.data.length === 1, r.data);
r = await call('GET', `products/${aventus}`);
check('product show', r.status === 200 && r.data.id === aventus, r.data);
r = await call('GET', 'products/not-a-uuid');
check('product show 404', r.status === 404, r.data);
r = await call('GET', 'brands');
check('brands', JSON.stringify(r.data) === JSON.stringify(['Creed', 'Louis Vuitton']), r.data);
r = await call('GET', 'filters');
check('filters', r.data.brands.length === 2 && r.data.accords.includes('Woody') && r.data.sillage.length === 2, r.data);

// Orders
const vol10 = (await call('GET', `products/${aventus}`)).data.volumes.find((v) => v.size === '10ml');
const order = {
  customer_name: 'Maria Santos', customer_email: 'maria@gmail.com', customer_phone: '09171234567',
  delivery_address: '123 Rizal St', city: 'Tagum City', province: 'Davao del Norte',
  payment_method: 'gcash', shipping_fee: 0, delivery_type: 'Free Delivery', estimated_delivery_days: '1-2 days',
  items: [{ product_id: aventus, volume_pricing_id: vol10.id, quantity: 2 }],
};
r = await call('POST', 'inquiries', { body: order });
check('guest order 201', r.status === 201 && /^LSD-\d{8}-[A-Z0-9]{6}$/.test(r.data.reference_code), r.data);
check('order total computed', Number(r.data.inquiry.total_estimated_price) === 3780 && r.data.inquiry.items.length === 1, r.data.inquiry);
r = await call('POST', 'inquiries', { body: { ...order, customer_name: 'tanga' } });
check('guest order profanity 422', r.status === 422 && r.data.errors.customer_name, r.data);
r = await call('POST', 'inquiries', { body: { ...order, items: [{ product_id: aventus, volume_pricing_id: '00000000-0000-0000-0000-000000000000', quantity: 1 }] } });
check('order with unknown volume 422', r.status === 422, r.data);
r = await call('POST', 'inquiries', { token: userToken, body: order });
check('user order 201', r.status === 201 && r.data.inquiry.user_id, r.data);
const userOrderId = r.data.inquiry.id;
r = await call('GET', 'inquiries', { token: userToken });
check('my orders', r.status === 200 && r.data.total === 1 && r.data.data[0].items.length === 1, r.data);
r = await call('GET', `inquiries/${userOrderId}`, { token: userToken });
check('my order show', r.status === 200 && r.data.id === userOrderId, r.data);

// Admin
r = await call('GET', 'admin/stats', { token: userToken });
check('customer blocked from admin 403', r.status === 403, r.data);
r = await call('GET', 'admin/inquiries', { token: adminToken });
check('admin inquiries', r.status === 200 && r.data.total === 2 && 'user' in r.data.data[0], r.data);
r = await call('GET', 'admin/inquiries?search=maria&status=pending', { token: adminToken });
check('admin inquiries filter', r.data.total === 2, r.data);
r = await call('PATCH', `admin/inquiries/${userOrderId}/status`, { token: adminToken, body: { status: 'confirmed' } });
check('admin set status', r.status === 200 && r.data.inquiry.status === 'confirmed', r.data);
r = await call('PATCH', `admin/inquiries/${userOrderId}/status`, { token: adminToken, body: { status: 'shipped' } });
check('admin bad status 422', r.status === 422, r.data);
r = await call('GET', 'admin/stats', { token: adminToken });
check('admin stats', r.status === 200 && r.data.metrics.total_inquiries === 2 && r.data.metrics.total_estimated_revenue === 3780
  && r.data.metrics.status_counts.confirmed === 1 && r.data.popular_brands[0].brand === 'Creed', r.data);

const newProduct = {
  name: 'Bleu', brand: 'Chanel', scent_profile: 'Woody', demographic: 'Masculine',
  performance: { longevity: 'Long', sillage: 'Moderate' },
  usage: { day: true, night: true, seasons: { spring: true, summer: false, autumn: true, winter: true } },
  accords: [{ name: 'Woody', percentage: 90 }, { name: 'Amber', percentage: 50 }],
};
r = await call('POST', 'admin/products', { token: adminToken, body: newProduct });
check('admin create product', r.status === 201 && r.data.product.accords.length === 2 && r.data.product.usage.seasons.winter === true, r.data);
const bleu = r.data.product?.id;
r = await call('PUT', `admin/products/${bleu}`, { token: adminToken, body: { ...newProduct, name: 'Bleu de Chanel', rating: 4.7, rating_count: 10, is_active: true, accords: [{ name: 'Fresh', percentage: 70 }] } });
check('admin update product', r.status === 200 && r.data.product.name === 'Bleu de Chanel' && r.data.product.accords.length === 1, r.data);
r = await call('PATCH', `admin/products/${bleu}/toggle`, { token: adminToken });
check('admin toggle product', r.status === 200 && r.data.is_active === false, r.data);
r = await call('GET', 'admin/products?search=bleu', { token: adminToken });
check('admin products list includes inactive', r.data.total === 1, r.data);
r = await call('POST', `admin/products/${bleu}/volumes`, { token: adminToken, body: { size: '5ml', price: 650 } });
check('admin add volume', r.status === 201 && r.data.volume.size === '5ml', r.data);
const volId = r.data.volume?.id;
r = await call('POST', `admin/products/${bleu}/volumes`, { token: adminToken, body: { size: '5ml', price: 700 } });
check('admin duplicate volume 422', r.status === 422, r.data);
r = await call('PUT', `admin/volumes/${volId}`, { token: adminToken, body: { price: 700, is_available: false } });
check('admin update volume', r.status === 200 && Number(r.data.volume.price) === 700 && r.data.volume.is_available === false, r.data);
r = await call('DELETE', `admin/volumes/${volId}`, { token: adminToken });
check('admin delete volume', r.status === 200, r.data);
r = await call('DELETE', `admin/products/${bleu}`, { token: adminToken });
check('admin delete product', r.status === 200, r.data);
r = await call('DELETE', `admin/products/${bleu}`, { token: adminToken });
check('admin delete missing 404', r.status === 404, r.data);

// Live chat
r = await call('POST', 'chat/sessions', { body: { guest_name: 'Pedro', guest_email: 'pedro@gmail.com' } });
check('guest chat start', r.status === 201 && r.data.welcome_message.message.includes('Hello Pedro'), r.data);
const sid = r.data.session.id;
r = await call('POST', 'chat/sessions', { body: { guest_name: 'Pedro', guest_email: 'p@yopmail.com' } });
check('guest chat troll email 422', r.status === 422 && r.data.errors.guest_email, r.data);
r = await call('POST', `chat/sessions/${sid}/messages`, { body: { message: 'Do you offer shipping to Davao?' } });
check('chat FAQ reply', r.status === 200 && r.data.ai_reply.message.includes('Tagum') && r.data.escalated === false, r.data);
r = await call('POST', `chat/sessions/${sid}/messages`, { body: { message: 'fruity' } });
check('chat product search reply', r.data.ai_reply?.message.includes('**Aventus** by Creed') && r.data.ai_reply.message.includes('from ₱490'), r.data);
r = await call('POST', `chat/sessions/${sid}/messages`, { body: { message: 'xyzzy plugh' } });
check('chat escalates on unknown', r.data.escalated === true, r.data);
r = await call('POST', `chat/sessions/${sid}/messages`, { body: { message: 'gago ka' } });
check('chat profanity 422', r.status === 422, r.data);
r = await call('GET', 'admin/chat/sessions', { token: adminToken });
check('admin chat list', r.status === 200 && r.data.data[0].display_name === 'Pedro' && r.data.data[0].is_escalated === true && r.data.data[0].last_message, r.data);
r = await call('POST', `admin/chat/sessions/${sid}/reply`, { token: adminToken, body: { message: 'Hi Pedro, yes we ship to Davao!' } });
check('admin chat reply', r.status === 200 && r.data.message.sender === 'admin', r.data);
r = await call('GET', `chat/sessions/${sid}/messages`);
check('customer sees admin reply', r.data.messages.some((m) => m.sender === 'admin'), r.data);
r = await call('GET', `admin/chat/sessions/${sid}`, { token: adminToken });
check('admin chat show', r.status === 200 && r.data.messages.length >= 7, r.data);
r = await call('POST', `admin/chat/sessions/${sid}/close`, { token: adminToken });
check('admin chat close', r.status === 200 && r.data.session.is_closed === true, r.data);
r = await call('POST', `chat/sessions/${sid}/messages`, { body: { message: 'hello?' } });
check('closed chat 403', r.status === 403, r.data);
r = await call('POST', 'chat/sessions', { token: userToken, body: {} });
check('logged-in chat start uses profile name', r.status === 201 && r.data.welcome_message.message.includes('Juan D. Cruz'), r.data);

// Logout releases the admin lock
r = await call('POST', 'me/logout', { token: adminToken });
check('admin me/logout', r.status === 200, r.data);
r = await call('POST', 'auth/login', { body: { email: 'admin@luxuryscentdecants.com', password: 'AdminPass123' } });
check('admin can log in again after logout', r.status === 200, r.data);

// Removed / unknown routes
r = await call('GET', 'temp-migrate');
check('temp-migrate removed (404)', r.status === 404, r.data);
r = await call('DELETE', 'products');
check('wrong method 405', r.status === 405, r.data);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
