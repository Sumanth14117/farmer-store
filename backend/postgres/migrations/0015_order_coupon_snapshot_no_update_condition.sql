-- Migration 0015: allow non-financial updates to order coupon snapshots.
--
-- The historical trigger fs_trg_orders_coupon_snapshot_no_update raised on every
-- UPDATE touching an orders row. That blocked legitimate updates such as order
-- cancellation and address encryption, which do not change coupon financial
-- values. SQLite already implements the narrower condition; this migration
-- brings PostgreSQL to the same behavior.
--
-- Rollback consideration: restoring the old unconditional RAISE requires a
-- later forward migration that replaces this function again. Do not edit
-- migration 0003 or 0007.

CREATE OR REPLACE FUNCTION public.fs_trg_orders_coupon_snapshot_no_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (OLD.coupon_id IS NOT NULL AND CAST(ROUND(NEW.total * 100) AS INTEGER) IS DISTINCT FROM OLD.payable_minor)
    OR NEW.subtotal_minor IS DISTINCT FROM OLD.subtotal_minor
    OR NEW.discount_minor IS DISTINCT FROM OLD.discount_minor
    OR NEW.payable_minor IS DISTINCT FROM OLD.payable_minor
    OR COALESCE(NEW.coupon_id, 0) IS DISTINCT FROM COALESCE(OLD.coupon_id, 0)
    OR COALESCE(NEW.coupon_code_snapshot, '') IS DISTINCT FROM COALESCE(OLD.coupon_code_snapshot, '')
    OR COALESCE(NEW.coupon_snapshot_json::text, '') IS DISTINCT FROM COALESCE(OLD.coupon_snapshot_json::text, '')
  THEN
    RAISE EXCEPTION 'order coupon financial snapshot is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fs_trg_orders_coupon_snapshot_no_update() FROM PUBLIC;
