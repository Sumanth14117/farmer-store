-- P6.3 identity and concurrency hardening.
-- Lock ordering (all application writers must follow this order):
--   1. order creation: products (ascending id, FOR SHARE) -> orders insert.
--   2. payment ingestion insert: matching order row (FOR KEY SHARE) -> ingestion insert.
--   3. payment ledger insert: matching payment_event_ingestions row (FOR UPDATE) -> ledger insert.
--   4. product deletion: product row lock (held by DELETE) -> order reference check.
--   5. order deletion: order row lock (held by DELETE) -> ingestion/reconciliation check.
-- No path takes these locks in reverse order.

-- Make ingestion identity unique so concurrent inserts cannot both succeed.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_event_ingestions_provider_event
  ON public.payment_event_ingestions (lower(btrim(provider)), provider_event_id);

-- Normalize new ledger identities. NOT VALID keeps legacy rows readable while
-- enforcing the rule for every new or updated row.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_payment_events_provider_normalized'
      AND conrelid = 'public.payment_events'::regclass
  ) THEN
    ALTER TABLE public.payment_events
      ADD CONSTRAINT chk_payment_events_provider_normalized
      CHECK (provider = lower(btrim(provider)) AND provider <> '') NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_unmatched_payment_events_provider_normalized'
      AND conrelid = 'public.unmatched_payment_events'::regclass
  ) THEN
    ALTER TABLE public.unmatched_payment_events
      ADD CONSTRAINT chk_unmatched_payment_events_provider_normalized
      CHECK (provider = lower(btrim(provider)) AND provider <> '') NOT VALID;
  END IF;
END
$$;

-- Payment ledger identity guard. The ingestion row is the per-identity lock.
-- Both ledgers acquire it FOR UPDATE before checking either ledger or inserting.
CREATE OR REPLACE FUNCTION public.fs_trg_payment_events_identity_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_provider text := lower(btrim(NEW.provider));
  v_ingestion_id integer;
BEGIN
  IF v_provider IS NULL OR v_provider = '' OR NEW.provider_event_id IS NULL OR btrim(NEW.provider_event_id) = '' THEN
    RAISE EXCEPTION 'payment event identity is incomplete' USING ERRCODE = 'P0001';
  END IF;
  NEW.provider := v_provider;
  SELECT i.id INTO v_ingestion_id
  FROM public.payment_event_ingestions i
  WHERE i.provider = v_provider AND i.provider_event_id = NEW.provider_event_id
  FOR UPDATE;
  IF v_ingestion_id IS NULL THEN
    RAISE EXCEPTION 'payment event identity was not ingested or is already recorded' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.ingestion_id IS NOT NULL AND NEW.ingestion_id <> v_ingestion_id THEN
    RAISE EXCEPTION 'payment event ingestion linkage does not match its identity' USING ERRCODE = 'P0001';
  END IF;
  NEW.ingestion_id := v_ingestion_id;
  IF EXISTS (
       SELECT 1 FROM public.payment_events p
       WHERE lower(btrim(p.provider)) = v_provider AND p.provider_event_id = NEW.provider_event_id
     )
     OR EXISTS (
       SELECT 1 FROM public.unmatched_payment_events u
       WHERE lower(btrim(u.provider)) = v_provider AND u.provider_event_id = NEW.provider_event_id
     ) THEN
    RAISE EXCEPTION 'payment event identity was not ingested or is already recorded' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fs_trg_unmatched_payment_events_identity_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_provider text := lower(btrim(NEW.provider));
  v_ingestion_id integer;
BEGIN
  IF v_provider IS NULL OR v_provider = '' OR NEW.provider_event_id IS NULL OR btrim(NEW.provider_event_id) = '' THEN
    RAISE EXCEPTION 'payment event identity is incomplete' USING ERRCODE = 'P0001';
  END IF;
  NEW.provider := v_provider;
  SELECT i.id INTO v_ingestion_id
  FROM public.payment_event_ingestions i
  WHERE i.provider = v_provider AND i.provider_event_id = NEW.provider_event_id
  FOR UPDATE;
  IF v_ingestion_id IS NULL THEN
    RAISE EXCEPTION 'payment event identity was not ingested or is already recorded' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.ingestion_id IS NOT NULL AND NEW.ingestion_id <> v_ingestion_id THEN
    RAISE EXCEPTION 'payment event ingestion linkage does not match its identity' USING ERRCODE = 'P0001';
  END IF;
  NEW.ingestion_id := v_ingestion_id;
  IF EXISTS (
       SELECT 1 FROM public.payment_events p
       WHERE lower(btrim(p.provider)) = v_provider AND p.provider_event_id = NEW.provider_event_id
     )
     OR EXISTS (
       SELECT 1 FROM public.unmatched_payment_events u
       WHERE lower(btrim(u.provider)) = v_provider AND u.provider_event_id = NEW.provider_event_id
     ) THEN
    RAISE EXCEPTION 'payment event identity was not ingested or is already recorded' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

-- Payment ingestion insert: preserve replacement protection and lock the
-- referenced order row so an order delete and ingestion insert serialize.
CREATE OR REPLACE FUNCTION public.fs_trg_payment_event_ingestions_no_replace()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.payment_event_ingestions
    WHERE id = NEW.id OR (provider = NEW.provider AND provider_event_id = NEW.provider_event_id)
  ) THEN
    RAISE EXCEPTION 'payment event ingestion identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.order_id IS NOT NULL THEN
    PERFORM 1 FROM public.orders WHERE id = NEW.order_id FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'payment ingestion references a missing order' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Order creation: preserve coupon snapshot validation and lock every referenced
-- product (ascending id, FOR SHARE) so a concurrent product deletion serializes.
CREATE OR REPLACE FUNCTION public.fs_trg_orders_coupon_snapshot_validate_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_product_id bigint;
BEGIN
  IF (NEW.coupon_id IS NULL AND (NEW.discount_minor <> 0 OR NEW.coupon_code_snapshot IS NOT NULL OR NEW.coupon_snapshot_json IS NOT NULL))
     OR (NEW.coupon_id IS NOT NULL AND (NEW.discount_minor <= 0 OR NEW.subtotal_minor <= NEW.discount_minor
         OR NEW.payable_minor <> NEW.subtotal_minor - NEW.discount_minor
         OR NEW.coupon_code_snapshot IS NULL OR NEW.coupon_snapshot_json IS NULL
         OR CAST(ROUND(NEW.total * 100) AS INTEGER) <> NEW.payable_minor)) THEN
    RAISE EXCEPTION 'order coupon financial snapshot is inconsistent' USING ERRCODE = 'P0001';
  END IF;
  FOR v_product_id IN
    SELECT DISTINCT ref.product_id
    FROM (
      SELECT CASE WHEN jsonb_typeof(item -> 'productId') = 'number' THEN (item ->> 'productId')::bigint END AS product_id
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(NEW.items) = 'object' THEN COALESCE(NEW.items -> 'items', '[]'::jsonb) ELSE NEW.items END
      ) AS item
      UNION
      SELECT CASE WHEN jsonb_typeof(item -> 'id') = 'number' THEN (item ->> 'id')::bigint END AS product_id
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(NEW.items) = 'object' THEN COALESCE(NEW.items -> 'items', '[]'::jsonb) ELSE NEW.items END
      ) AS item
    ) AS ref
    WHERE ref.product_id IS NOT NULL
    ORDER BY ref.product_id
  LOOP
    PERFORM 1 FROM public.products WHERE id = v_product_id FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'order references a missing product' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fs_trg_payment_events_identity_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fs_trg_unmatched_payment_events_identity_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fs_trg_payment_event_ingestions_no_replace() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fs_trg_orders_coupon_snapshot_validate_insert() FROM PUBLIC;
