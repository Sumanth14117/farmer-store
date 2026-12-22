-- Migration 0011: seed the default product categories.
--
-- Source: backend/db.js SQLite migration 12 and backend/catalogueSchema.js
-- CATEGORY_SEEDS. This migration is additive and idempotent. It does not
-- create, update, or delete products, users, orders, images, or other
-- customer data.
--
-- The final UPDATE assigns uncategorised products to "Other Farm Products".
-- This mirrors SQLite migration 12. In a fresh production database it has no
-- effect because products is empty. It only affects rows where category_id IS
-- NULL and could reclassify intentionally uncategorised products if any
-- existed.

-- Top-level categories.
INSERT INTO "product_categories"
  ("name", "normalized_name", "description", "active", "slug", "parent_id", "display_order", "attribute_schema_json", "updated_at")
VALUES
  ('Fruits', 'fruits', '', TRUE, 'fruits', NULL, 10, '[{"key":"variety","label":"Variety","type":"text","required":false},{"key":"origin","label":"Origin","type":"text","required":false},{"key":"ripeness","label":"Ripeness","type":"select","required":false,"options":["Unripe","Semi-ripe","Ripe"]},{"key":"organic","label":"Organic","type":"boolean","required":false},{"key":"season","label":"Season","type":"text","required":false}]'::jsonb, CURRENT_TIMESTAMP),
  ('Vegetables', 'vegetables', '', TRUE, 'vegetables', NULL, 20, '[{"key":"variety","label":"Variety","type":"text","required":false},{"key":"organic","label":"Organic","type":"boolean","required":false},{"key":"farming_method","label":"Farming method","type":"select","required":false,"options":["Conventional","Organic","Natural"]}]'::jsonb, CURRENT_TIMESTAMP),
  ('Grains & Cereals', 'grains & cereals', '', TRUE, 'grains-cereals', NULL, 30, '[{"key":"variety","label":"Grain variety","type":"text","required":false},{"key":"grade","label":"Grade","type":"text","required":false},{"key":"moisture_percentage","label":"Moisture","type":"number","required":false,"unit":"%","min":0,"max":100},{"key":"processing_type","label":"Processing type","type":"text","required":false},{"key":"crop_year","label":"Crop year","type":"number","required":false,"min":1900,"max":2100}]'::jsonb, CURRENT_TIMESTAMP),
  ('Pulses & Legumes', 'pulses & legumes', '', TRUE, 'pulses-legumes', NULL, 40, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Spices & Herbs', 'spices & herbs', '', TRUE, 'spices-herbs', NULL, 50, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Dairy Products', 'dairy products', '', TRUE, 'dairy-products', NULL, 60, '[{"key":"product_type","label":"Product type","type":"text","required":false},{"key":"fat_percentage","label":"Fat percentage","type":"number","required":false,"unit":"%","min":0,"max":100},{"key":"production_date","label":"Production date","type":"date","required":false},{"key":"storage_requirements","label":"Storage requirements","type":"text","required":false}]'::jsonb, CURRENT_TIMESTAMP),
  ('Eggs & Poultry', 'eggs & poultry', '', TRUE, 'eggs-poultry', NULL, 70, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Honey & Natural Products', 'honey & natural products', '', TRUE, 'honey-natural-products', NULL, 80, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Nuts & Dry Fruits', 'nuts & dry fruits', '', TRUE, 'nuts-dry-fruits', NULL, 90, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Seeds & Seedlings', 'seeds & seedlings', '', TRUE, 'seeds-seedlings', NULL, 100, '[{"key":"seed_variety","label":"Seed variety","type":"text","required":false},{"key":"germination_percentage","label":"Germination","type":"number","required":false,"unit":"%","min":0,"max":100},{"key":"season","label":"Season","type":"text","required":false},{"key":"certification_information","label":"Certification information","type":"text","required":false}]'::jsonb, CURRENT_TIMESTAMP),
  ('Plants & Gardening', 'plants & gardening', '', TRUE, 'plants-gardening', NULL, 110, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Other Farm Products', 'other farm products', '', TRUE, 'other-farm-products', NULL, 120, '[]'::jsonb, CURRENT_TIMESTAMP)
ON CONFLICT ("normalized_name") DO NOTHING;

-- Child categories. Parent rows are inserted by the statement above.
INSERT INTO "product_categories"
  ("name", "normalized_name", "description", "active", "slug", "parent_id", "display_order", "attribute_schema_json", "updated_at")
VALUES
  ('Tropical Fruits', 'tropical fruits', '', TRUE, 'tropical-fruits', (SELECT "id" FROM "product_categories" WHERE "normalized_name" = 'fruits'), 10, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Citrus Fruits', 'citrus fruits', '', TRUE, 'citrus-fruits', (SELECT "id" FROM "product_categories" WHERE "normalized_name" = 'fruits'), 20, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Seasonal Fruits', 'seasonal fruits', '', TRUE, 'seasonal-fruits', (SELECT "id" FROM "product_categories" WHERE "normalized_name" = 'fruits'), 30, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Root Vegetables', 'root vegetables', '', TRUE, 'root-vegetables', (SELECT "id" FROM "product_categories" WHERE "normalized_name" = 'vegetables'), 10, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Leafy Vegetables', 'leafy vegetables', '', TRUE, 'leafy-vegetables', (SELECT "id" FROM "product_categories" WHERE "normalized_name" = 'vegetables'), 20, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Gourds', 'gourds', '', TRUE, 'gourds', (SELECT "id" FROM "product_categories" WHERE "normalized_name" = 'vegetables'), 30, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Rice', 'rice', '', TRUE, 'rice', (SELECT "id" FROM "product_categories" WHERE "normalized_name" = 'grains & cereals'), 10, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Millets', 'millets', '', TRUE, 'millets', (SELECT "id" FROM "product_categories" WHERE "normalized_name" = 'grains & cereals'), 20, '[]'::jsonb, CURRENT_TIMESTAMP),
  ('Wheat', 'wheat', '', TRUE, 'wheat', (SELECT "id" FROM "product_categories" WHERE "normalized_name" = 'grains & cereals'), 30, '[]'::jsonb, CURRENT_TIMESTAMP)
ON CONFLICT ("normalized_name") DO NOTHING;

-- Preserve SQLite migration 12 fallback behaviour. In an empty production
-- database this statement updates no rows.
UPDATE "products"
SET "category_id" = (
  SELECT "id"
  FROM "product_categories"
  WHERE "normalized_name" = 'other farm products'
)
WHERE "category_id" IS NULL;
