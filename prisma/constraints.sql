-- Extra PostgreSQL integrity constraints enforcing dispatch invariants at the DB layer.
-- Safe to run multiple times (idempotent).

-- 1. Guarantee NO order can ever have more than one ACCEPTED dispatch offer.
CREATE UNIQUE INDEX IF NOT EXISTS "dispatch_offers_one_accepted_per_order_idx"
  ON "dispatch_offers" ("order_id")
  WHERE "status" = 'ACCEPTED';

-- 2. Guarantee rider active_order_count is always bounded in [0, capacity].
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'riders_active_order_count_bounds'
  ) THEN
    ALTER TABLE "riders"
      ADD CONSTRAINT "riders_active_order_count_bounds"
      CHECK ("active_order_count" >= 0 AND "active_order_count" <= "capacity");
  END IF;
END $$;
