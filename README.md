# Luxury Scent Decants

Storefront and admin portal for a luxury fragrance decant shop: catalog with filters, inquiry/checkout flow, customer accounts, admin dashboard, and live chat with an FAQ auto-reply bot.

**Stack:** React + Vite + Tailwind · Netlify Functions (Node) · Neon (PostgreSQL) · Netlify Blobs (image uploads)

> The original Laravel + Supabase version is kept on the [`laravel`](../../tree/laravel) branch.

## Project layout

```
src/                     React storefront + admin portal
netlify/functions/api.mjs      All /api/v1/* endpoints (same URLs as the Laravel API)
netlify/functions/uploads.mjs  Serves uploaded images at /uploads/<file>
netlify/lib/             DB, auth (JWT), validation, profanity filter, catalog helpers
db/schema.sql            Database schema (from the Laravel migrations)
scripts/                 Schema setup, Supabase → Neon copy, API test
```

## Netlify environment variables

| Name | What it is |
|---|---|
| `DATABASE_URL` | Neon connection string |
| `JWT_SECRET` | Secret for signing login tokens. Reuse the old `SUPABASE_JWT_SECRET` value to keep existing logins valid |
| `ADMIN_EMAIL` | Email that gets the admin role on sign-up (default `admin@luxuryscentdecants.com`) |

Optional: `VITE_PUSHER_APP_KEY` / `VITE_PUSHER_APP_CLUSTER` turn on websockets for chat. Without them, chat refreshes every 4 seconds.

## Local development

```bash
npm install
npm run dev          # frontend only
npx netlify dev      # frontend + functions (needs DATABASE_URL and JWT_SECRET in .env)
npm run test:api     # API test against an in-memory Postgres
```

## Database setup / migration

Put the connection strings in `.migration.env` (gitignored):

```
SUPABASE_URL=postgresql://...
NEON_URL=postgresql://...
```

```bash
npm run db:schema           # create tables in Neon
npm run db:copy -- --check  # compare row counts
npm run db:copy             # copy all data from Supabase (safe to re-run)
```

## Notes

- Live chat uses polling instead of Laravel Reverb, since Netlify Functions can't hold websocket connections.
- Passwords copied from Laravel (bcrypt `$2y$`) still work, so existing accounts keep their passwords.
- Only one admin session is allowed at a time (10-minute lock), same as before.
