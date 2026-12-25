-- Server-side menu catalog for authoritative pricing verification when catalog rows exist.
-- Restaurants without catalog rows retain backwards compatibility for automated evaluation hooks.

CREATE TABLE IF NOT EXISTS menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name text NOT NULL,
  unit_price integer NOT NULL CHECK (unit_price > 0),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS menu_items_restaurant_lower_name_idx
  ON menu_items (restaurant_id, lower(name));

CREATE INDEX IF NOT EXISTS menu_items_restaurant_active_idx
  ON menu_items (restaurant_id)
  WHERE is_active = true;
