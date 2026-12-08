-- Luxury Scent Decants — Neon (PostgreSQL) schema.
-- Translated 1:1 from the Laravel migrations (see the `laravel` branch).
-- Safe to run more than once. Needs PostgreSQL 13+ (gen_random_uuid is built in).


CREATE TABLE IF NOT EXISTS users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  supabase_auth_id   uuid UNIQUE,
  full_name          varchar(255) NOT NULL,
  email              varchar(255) NOT NULL UNIQUE,
  phone              varchar(30),
  delivery_address   varchar(255),
  city               varchar(100),
  province           varchar(100),
  facebook_profile   varchar(255),
  role               varchar(255) NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin')),
  password           varchar(255),
  current_session_id varchar(255),
  last_active_at     integer,
  created_at         timestamptz DEFAULT now(),
  updated_at         timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS products (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          varchar(255) NOT NULL,
  brand         varchar(255) NOT NULL,
  scent_profile varchar(255) NOT NULL,
  demographic   varchar(255) NOT NULL CHECK (demographic IN ('Masculine', 'Feminine', 'Unisex')),
  image_url     varchar(2048),
  performance   jsonb,
  usage         jsonb,
  rating        numeric(3, 1) NOT NULL DEFAULT 0,
  rating_count  integer NOT NULL DEFAULT 0 CHECK (rating_count >= 0),
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz DEFAULT now(),
  updated_at    timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS products_is_active_idx ON products (is_active);
CREATE INDEX IF NOT EXISTS products_brand_active_idx ON products (brand, is_active);
CREATE INDEX IF NOT EXISTS products_scent_active_idx ON products (scent_profile, is_active);
CREATE INDEX IF NOT EXISTS products_demo_active_idx ON products (demographic, is_active);

CREATE TABLE IF NOT EXISTS volume_pricing (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id   uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  size         varchar(255) NOT NULL CHECK (size IN ('2ml', '3ml', '5ml', '10ml', '15ml', '30ml')),
  price        numeric(10, 2) NOT NULL,
  is_available boolean NOT NULL DEFAULT true,
  created_at   timestamptz DEFAULT now(),
  updated_at   timestamptz DEFAULT now(),
  UNIQUE (product_id, size)
);
CREATE INDEX IF NOT EXISTS volume_pricing_product_available_idx ON volume_pricing (product_id, is_available);

CREATE TABLE IF NOT EXISTS product_accords (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  name       varchar(100) NOT NULL,
  percentage smallint NOT NULL,
  sort_order smallint NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS product_accords_product_idx ON product_accords (product_id);
CREATE INDEX IF NOT EXISTS product_accords_name_idx ON product_accords (name);

CREATE TABLE IF NOT EXISTS product_notes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  layer      varchar(255) NOT NULL CHECK (layer IN ('top', 'middle', 'base')),
  note_name  varchar(100) NOT NULL,
  sort_order smallint NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS product_notes_product_layer_idx ON product_notes (product_id, layer);
CREATE INDEX IF NOT EXISTS product_notes_name_idx ON product_notes (note_name);

CREATE TABLE IF NOT EXISTS inquiries (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid REFERENCES users (id) ON DELETE SET NULL,
  reference_code          varchar(30) NOT NULL UNIQUE,
  customer_name           varchar(255) NOT NULL,
  customer_email          varchar(255) NOT NULL,
  customer_phone          varchar(30),
  delivery_address        varchar(255),
  city                    varchar(100),
  province                varchar(100),
  facebook_profile        varchar(255),
  additional_notes        text,
  payment_method          varchar(255),
  shipping_fee            numeric(12, 2) NOT NULL DEFAULT 0,
  delivery_type           varchar(255),
  estimated_delivery_days varchar(255),
  status                  varchar(255) NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'contacted', 'confirmed', 'fulfilled', 'cancelled')),
  total_estimated_price   numeric(12, 2) NOT NULL DEFAULT 0,
  messenger_message       text,
  created_at              timestamptz DEFAULT now(),
  updated_at              timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inquiries_user_idx ON inquiries (user_id);
CREATE INDEX IF NOT EXISTS inquiries_status_idx ON inquiries (status);
CREATE INDEX IF NOT EXISTS inquiries_created_idx ON inquiries (created_at);
CREATE INDEX IF NOT EXISTS inquiries_status_created_idx ON inquiries (status, created_at);

CREATE TABLE IF NOT EXISTS inquiry_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inquiry_id        uuid NOT NULL REFERENCES inquiries (id) ON DELETE CASCADE,
  product_id        uuid REFERENCES products (id) ON DELETE SET NULL,
  volume_pricing_id uuid REFERENCES volume_pricing (id) ON DELETE SET NULL,
  product_name      varchar(255) NOT NULL,
  product_brand     varchar(255) NOT NULL,
  volume_size       varchar(10) NOT NULL,
  unit_price        numeric(10, 2) NOT NULL,
  quantity          smallint NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS inquiry_items_inquiry_idx ON inquiry_items (inquiry_id);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guest_name      varchar(255),
  guest_email     varchar(255),
  user_id         uuid REFERENCES users (id) ON DELETE SET NULL,
  is_escalated    boolean NOT NULL DEFAULT false,
  is_closed       boolean NOT NULL DEFAULT false,
  last_message_at timestamptz,
  created_at      timestamptz DEFAULT now(),
  updated_at      timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  sender          varchar(255) NOT NULL CHECK (sender IN ('user', 'admin', 'system')),
  message         text NOT NULL,
  created_at      timestamptz DEFAULT now(),
  updated_at      timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_messages_session_idx ON chat_messages (chat_session_id, created_at);
