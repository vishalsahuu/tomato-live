-- Phase 2 & 3 schema additions: order history, milestone timestamps, rider online presence, dispatch tracking.

ALTER TABLE riders
  ADD COLUMN IF NOT EXISTS is_online boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;

CREATE INDEX IF NOT EXISTS riders_online_available_idx
  ON riders (id)
  WHERE is_online = true AND is_available = true;

CREATE INDEX IF NOT EXISTS riders_last_seen_idx
  ON riders (last_seen_at)
  WHERE is_online = true;

CREATE INDEX IF NOT EXISTS rider_locations_updated_idx
  ON rider_locations (updated_at);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS ready_at timestamptz,
  ADD COLUMN IF NOT EXISTS picked_up_at timestamptz,
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispatch_status text NOT NULL DEFAULT 'NOT_STARTED'
    CHECK (dispatch_status IN ('NOT_STARTED','PENDING','OFFERED','ASSIGNED','NO_RIDER_AVAILABLE','CANCELLED')),
  ADD COLUMN IF NOT EXISTS last_payment_error text;

CREATE INDEX IF NOT EXISTS orders_dispatch_ready_idx
  ON orders (dispatch_status, updated_at)
  WHERE status = 'READY';

CREATE TABLE IF NOT EXISTS order_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status order_status,
  to_status order_status NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  actor_role text,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS order_status_history_order_idx
  ON order_status_history (order_id, created_at ASC);

CREATE INDEX IF NOT EXISTS rider_offers_order_status_idx
  ON rider_offers (order_id, status, expires_at);

CREATE INDEX IF NOT EXISTS rider_offers_expiry_idx
  ON rider_offers (expires_at)
  WHERE status = 'PENDING';
