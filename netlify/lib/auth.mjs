// JWT auth — same token format as the Laravel AuthController
// (HS256, sub = users.supabase_auth_id, sid = session id, 30-day expiry),
// including the "one admin session at a time" lock.
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { one, query } from './db.mjs';
import { HttpError } from './http.mjs';

const TEN_MINUTES = 600;

function secret() {
  const s = process.env.JWT_SECRET || process.env.SUPABASE_JWT_SECRET;
  if (!s) throw new HttpError(500, { message: 'Server configuration error: JWT secret not set.' });
  return s;
}

export function adminEmail() {
  return (process.env.ADMIN_EMAIL || 'admin@luxuryscentdecants.com').toLowerCase();
}

export function publicUser(user) {
  if (!user) return user;
  const { password, ...rest } = user;
  return rest;
}

export async function issueToken(user) {
  const sid = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  if (user.role === 'admin') {
    await query('UPDATE users SET current_session_id = $1, last_active_at = $2, updated_at = now() WHERE id = $3', [sid, now, user.id]);
  }
  return jwt.sign(
    {
      iss: 'luxury-scent-decants-api',
      sub: user.supabase_auth_id,
      email: user.email,
      user_metadata: { full_name: user.full_name },
      sid,
      iat: now,
      exp: now + 60 * 60 * 24 * 30,
    },
    secret(),
    { algorithm: 'HS256', noTimestamp: true },
  );
}

function verify(token) {
  const s = secret();
  // Laravel tried the base64-decoded secret first, then the raw one.
  const keys = [];
  if (/^[A-Za-z0-9+/=]+$/.test(s) && s.length % 4 === 0) keys.push(Buffer.from(s, 'base64'));
  keys.push(s);
  let lastErr;
  for (const key of keys) {
    try {
      return jwt.verify(token, key, { algorithms: ['HS256'], clockTolerance: 60 });
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// mode: 'required' | 'optional'. Returns the user row (or null for optional guests).
export async function authenticate(req, mode, { isLogoutRoute = false } = {}) {
  const header = req.headers.get('authorization') || '';
  if (!header.startsWith('Bearer ')) {
    if (mode === 'optional') return null;
    throw new HttpError(401, { message: 'Unauthenticated. Missing or invalid Authorization header.' });
  }
  const token = header.slice(7);

  let decoded;
  try {
    decoded = verify(token);
  } catch (e) {
    if (mode === 'optional') return null;
    throw new HttpError(401, { message: 'Unauthenticated. Token is invalid or expired.', error: e.message });
  }

  if (!decoded.sub) {
    if (mode === 'optional') return null;
    throw new HttpError(401, { message: 'Invalid token payload: missing sub claim.' });
  }

  let user = await one('SELECT * FROM users WHERE supabase_auth_id = $1', [decoded.sub]);
  if (!user && decoded.email) {
    user = await one('SELECT * FROM users WHERE lower(email) = lower($1)', [decoded.email]);
    if (user) {
      user = await one('UPDATE users SET supabase_auth_id = $1, updated_at = now() WHERE id = $2 RETURNING *', [decoded.sub, user.id]);
    }
  }
  if (!user) {
    if (mode === 'optional') return null;
    throw new HttpError(401, { message: 'Unauthenticated. Token is invalid or expired.' });
  }

  if (user.role === 'admin' && !isLogoutRoute) {
    const sessionId = decoded.sid || token;
    const now = Math.floor(Date.now() / 1000);
    const last = user.last_active_at || 0;
    if (user.current_session_id && user.current_session_id !== sessionId && now - last < TEN_MINUTES) {
      throw new HttpError(409, { message: 'This account is being used by another admin.' });
    }
    await query('UPDATE users SET current_session_id = $1, last_active_at = $2, updated_at = now() WHERE id = $3', [sessionId, now, user.id]);
    user.current_session_id = sessionId;
    user.last_active_at = now;
  }
  return user;
}

export function requireAdmin(user) {
  if (!user || user.role !== 'admin') {
    throw new HttpError(403, { message: 'Forbidden. Admin access required.' });
  }
}

export const ADMIN_LOCK_SECONDS = TEN_MINUTES;
