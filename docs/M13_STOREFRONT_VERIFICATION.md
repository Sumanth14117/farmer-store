# M13 Storefront Publication and Live Verification

## Outcome

The M13 catalogue is now visible in the running storefront at `http://localhost:5173/store`:

- Public catalogue: **80 products**
- Loaded local photographs: **80 unique WebP files, all HTTP 200**
- `Vegetables` filter: **20 products** (15 direct + 5 in child categories)
- Product detail image and attribution: verified on Radish (product 35)

![Storefront showing 80 products](M13_STOREFRONT_ALL_PRODUCTS_EVIDENCE.png)

![Vegetables filter showing 20 products](M13_STOREFRONT_VEGETABLES_EVIDENCE.png)

![Radish detail with local photo and CC0 attribution](M13_PRODUCT_DETAIL_EVIDENCE.png)

## Initial symptom and actual trace

The running API on port 4000 was using:

- `DB_FILE=./data/m13-demo/m13-demo.sqlite`
- database migration **37**
- **80** M13 products, all `pending`, `available=0`, `quantity=0`
- **1** existing customer, **0** orders, **0** reviews

The actual public responses were:

- `GET /api/products?limit=100` → `total: 0`
- `GET /api/products/categories` → every category `product_count: 0`
- The storefront therefore rendered the empty marketplace state.

An additional live defect appeared when the API was restarted during the investigation: the database still pointed at the demo catalogue, but `UPLOAD_DIR` was absent from `backend/.env`, so image requests returned 404 from the default `~/.farmer-store/uploads` path.

## Root causes

1. **Moderation state, not a category or API failure.** Imported products were correctly pending with zero stock. The public predicate requires `approved + available + quantity > 0`.
2. **Category labels counted direct assignments only.** The product filter recursively includes child categories, but `getPublicCategories` counted only `p.category_id = category.id`. Selecting `Vegetables` returned 20 while the label said 9; `Fruits` returned 15 while the label said 2.
3. **Local upload directory was not configured** for the restarted API process, producing 404s for otherwise valid local image records.

## Changes made

- Used a local reviewer identity in the isolated demo database and the project's existing moderation tables and rules to approve all 80 reviewed seed entries:
  - 80 `product_moderation_history` rows (`pending → approved`)
  - 80 `legacy_inventory_events` rows
  - `reviewed_by` and `reviewed_at` recorded
  - all 80 ownerless rows set to **24 available demo units**
- Added descendant aggregation to `getPublicCategories`, matching the recursive category filter. Top-level labels now show 15 Fruits, 20 Vegetables, 10 Grains & Cereals, and so on.
- Added a regression assertion to `backend/test/m13Catalogue.test.js`: approving Alphonso Mango must increment both `Fruits` and `Tropical Fruits` counts.
- Set `UPLOAD_DIR=./data/m13-demo/uploads` in the local ignored `backend/.env`.
- Created the three browser screenshots shown above.

## Live API evidence

The verification script queried the running API and every product detail/image:

```json
{
  "publicTotal": 80,
  "checkedImages": 80,
  "uniqueImageUrls": 80,
  "failures": [],
  "vegetablesFilterTotal": 20,
  "topLevelCounts": {
    "Fruits": 15,
    "Vegetables": 20,
    "Grains & Cereals": 10,
    "Pulses & Legumes": 8,
    "Spices & Herbs": 8,
    "Dairy Products": 5,
    "Eggs & Poultry": 2,
    "Honey & Natural Products": 1,
    "Nuts & Dry Fruits": 8,
    "Seeds & Seedlings": 2,
    "Plants & Gardening": 0,
    "Other Farm Products": 1
  }
}
```

For each of the 80 products, the check confirmed:

- a local `/api/product-images/<uuid>.webp` primary image;
- a unique image URL across the catalogue;
- product detail returns an upload image with `demo_attribution_verified`;
- attribution text, licence and source URL are present;
- the image response is HTTP 200, `image/webp`, and non-empty.

## Browser evidence

The browser session loaded `http://localhost:5173/store` after signing in:

- displayed **“Showing 1–12 of 80 available products”**;
- rendered real photographs for Jaggery, Sunflower Seeds, Sesame Seeds, Honey, Dry Coconut, Coconut, Dates, Raisins, Walnuts, Groundnuts, Cashews and Almonds;
- category selector showed `Vegetables (20)`;
- clicking **Vegetables** displayed **“Showing 1–12 of 20 available products”** with Radish, Beetroot, Pumpkin and Okra photographs;
- the Radish detail page loaded a **1920×1440** local image and displayed:
  - `Photo: Jeffery Martin`
  - `Licence: CC0 1.0`
  - `Original source`
  - `Jeffery Martin — Radish bunches (CC0)`

Network log check showed the product list, categories, product detail and every loaded image at HTTP 200. The only non-200 entries were expected: `POST /auth/refresh` 403 before sign-in, and `/marketplace/products/35/offers` 404 because ownerless demo entries have no farmer offers.

## Data preservation and safety

- Existing customer `id=1` remains unchanged: active, `customer`, unverified email.
- Orders: **0** before and after.
- Reviews: **0** before and after.
- A new unique database backup was created before publication:
  `m13-demo.sqlite.m13-publish-backup-2026-12-07T14-41-18-385Z-e38c7e68.sqlite`
- Database integrity: `ok`; foreign-key violations: **0**.
- The demo database, including reviewer account rows and credentials, is excluded from Git. No account credential is present in this repository.
- No commit, push, merge, deploy or production data change was made.

## Verification commands run

- Backend M13 focused suite: **11/11 pass**
- Full backend suite: **312/312 pass**
- Backend lint: **pass**
- Running API image verification: **80/80 pass**
- Browser storefront and product detail: visually checked and captured above

## Remaining limitations

- The storefront route is still wrapped in the existing `ProtectedRoute`; a signed-in session is required to browse. This was pre-existing and was not changed.
- Demo inventory is 24 units per product and prices are illustrative; these are not real farmer offers.
- Any local reviewer identity exists only in the ignored demo database and is not part of the published repository.
