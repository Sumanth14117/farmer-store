-- Migration 0012: mark imported demo catalogue listings.
--
-- Adds a boolean column to products so listings imported from the recovered
-- demo catalogue can be identified without relying on farmer accounts or
-- seed-key naming.

ALTER TABLE "products"
ADD COLUMN "is_demo" BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX "idx_products_is_demo"
ON "products" ("is_demo", "approval_status", "available");