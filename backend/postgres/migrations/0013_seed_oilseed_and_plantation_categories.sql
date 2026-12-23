-- Migration 0013: seed the M14 catalogue top-level categories.
--
-- This is an additive, idempotent seed-only migration. It creates no tables
-- and does not add, update or delete users, products, orders or images.
-- Mirrors the Oilseeds and Plantation & Commercial Crops entries in
-- backend/catalogueSchema.js CATEGORY_SEEDS.
--
-- Existing category rows are never overwritten. A row is inserted only when
-- neither its normalized name nor its slug already exists. If the same
-- normalized name or slug already belongs to a different or mismatched row,
-- the migration fails with a diagnostic instead of changing data.

DO $$
DECLARE
  v_name text;
  v_normalized_name text;
  v_slug text;
  v_display_order integer;
  v_existing_by_name product_categories%ROWTYPE;
  v_existing_by_slug product_categories%ROWTYPE;
BEGIN
  -- Oilseeds
  v_name := 'Oilseeds';
  v_normalized_name := 'oilseeds';
  v_slug := 'oilseeds';
  v_display_order := 52;

  SELECT * INTO v_existing_by_name
  FROM product_categories
  WHERE normalized_name = v_normalized_name;

  SELECT * INTO v_existing_by_slug
  FROM product_categories
  WHERE slug = v_slug;

  IF v_existing_by_name.id IS NOT NULL
     AND v_existing_by_slug.id IS NOT NULL
     AND v_existing_by_name.id <> v_existing_by_slug.id THEN
    RAISE EXCEPTION
      'Migration 0013 conflict: normalized name % and slug % belong to different product_categories rows (ids % and %)',
      v_normalized_name, v_slug, v_existing_by_name.id, v_existing_by_slug.id;
  END IF;

  IF v_existing_by_name.id IS NOT NULL THEN
    IF v_existing_by_name.name <> v_name
       OR v_existing_by_name.slug <> v_slug THEN
      RAISE EXCEPTION
        'Migration 0013 conflict: existing product_categories row % has normalized name % but name/slug %/% instead of %/%',
        v_existing_by_name.id, v_normalized_name,
        v_existing_by_name.name, v_existing_by_name.slug, v_name, v_slug;
    END IF;
  ELSIF v_existing_by_slug.id IS NOT NULL THEN
    RAISE EXCEPTION
      'Migration 0013 conflict: slug % is already used by product_categories row % with normalized name %',
      v_slug, v_existing_by_slug.id, v_existing_by_slug.normalized_name;
  ELSE
    INSERT INTO "product_categories"
      ("name", "normalized_name", "description", "active", "slug", "parent_id",
       "display_order", "attribute_schema_json", "updated_at")
    VALUES
      (v_name, v_normalized_name, '', TRUE, v_slug, NULL, v_display_order,
       '[]'::jsonb, CURRENT_TIMESTAMP);
  END IF;

  -- Plantation & Commercial Crops
  v_name := 'Plantation & Commercial Crops';
  v_normalized_name := 'plantation & commercial crops';
  v_slug := 'plantation-commercial-crops';
  v_display_order := 55;

  SELECT * INTO v_existing_by_name
  FROM product_categories
  WHERE normalized_name = v_normalized_name;

  SELECT * INTO v_existing_by_slug
  FROM product_categories
  WHERE slug = v_slug;

  IF v_existing_by_name.id IS NOT NULL
     AND v_existing_by_slug.id IS NOT NULL
     AND v_existing_by_name.id <> v_existing_by_slug.id THEN
    RAISE EXCEPTION
      'Migration 0013 conflict: normalized name % and slug % belong to different product_categories rows (ids % and %)',
      v_normalized_name, v_slug, v_existing_by_name.id, v_existing_by_slug.id;
  END IF;

  IF v_existing_by_name.id IS NOT NULL THEN
    IF v_existing_by_name.name <> v_name
       OR v_existing_by_name.slug <> v_slug THEN
      RAISE EXCEPTION
        'Migration 0013 conflict: existing product_categories row % has normalized name % but name/slug %/% instead of %/%',
        v_existing_by_name.id, v_normalized_name,
        v_existing_by_name.name, v_existing_by_name.slug, v_name, v_slug;
    END IF;
  ELSIF v_existing_by_slug.id IS NOT NULL THEN
    RAISE EXCEPTION
      'Migration 0013 conflict: slug % is already used by product_categories row % with normalized name %',
      v_slug, v_existing_by_slug.id, v_existing_by_slug.normalized_name;
  ELSE
    INSERT INTO "product_categories"
      ("name", "normalized_name", "description", "active", "slug", "parent_id",
       "display_order", "attribute_schema_json", "updated_at")
    VALUES
      (v_name, v_normalized_name, '', TRUE, v_slug, NULL, v_display_order,
       '[]'::jsonb, CURRENT_TIMESTAMP);
  END IF;
END
$$;
