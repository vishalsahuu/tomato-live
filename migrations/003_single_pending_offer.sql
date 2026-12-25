-- Enforce at most ONE active PENDING dispatch offer per order at the database level.
-- First expire any older duplicate PENDING rows if present, keeping only the most recent one.
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY created_at DESC, id DESC) AS rn
  FROM rider_offers
  WHERE status = 'PENDING'
)
UPDATE rider_offers
SET status = 'EXPIRED', updated_at = now()
WHERE id IN (SELECT id FROM ranked WHERE rn > 1);

CREATE UNIQUE INDEX IF NOT EXISTS rider_offers_one_pending_per_order_idx
  ON rider_offers (order_id)
  WHERE status = 'PENDING';
