# M13 Product Catalogue — Import and Verification Report

## 1. Implementation summary

M13 adds an 80-product demo catalogue with 80 distinct, licence-verified, locally stored photographs and complete attribution records.

**Publication status:** the local demo catalogue is now approved, stocked and visible in the running storefront. Live evidence is recorded in [`M13_STOREFRONT_VERIFICATION.md`](./M13_STOREFRONT_VERIFICATION.md).

Work already present in the worktree (GitHub Copilot and earlier tooling) was preserved and extended:

- `backend/catalogue/m13-products.json` — 80 neutral demo catalogue records.
- `backend/catalogue/import-m13-catalogue.js` — transactional, idempotent, dry-run-capable importer.
- `backend/catalogue/init-m13-demo-database.js` — isolated M13 database bootstrap.
- `backend/catalogue/m13-image-acquisition.js` — licensed-source search and SSRF-safe fetching.
- `backend/catalogue/acquire-m13-images.js` — automated acquisition with perceptual duplicate checks.
- `backend/catalogue/create-m13-contact-sheet.js` — visual review sheet.
- `backend/db.js` migration 37 — additive `products.catalogue_seed_key` column and unique index.
- `backend/imageRights.js`, `backend/productRoutes.js`, `backend/publicProductCard.js`, `backend/index.js`, `backend/adminImageSourceRoutes.js` — verified demo-attribution visibility path kept separate from farmer/admin image rights.
- `frontend/src/imageUrlModel.js` — gallery admits a legacy image only when a verified demo attribution exists.
- `backend/test/m13Catalogue.test.js` — importer, safety, rollback, idempotency and visibility tests.

Added or completed in this pass:

- `backend/catalogue/curate-m13-images.js` and `backend/catalogue/m13-image-picks.json` — repeatable curated-import path for the reviewed Commons files.
- Licence verification now normalises Commons `http`/`deed.en` licence URLs and accepts Commons' `CC0` short name.
- Commons thumbnail fallback through `commons.wikimedia.org/w/thumb.php` avoids anonymous `upload.wikimedia.org` throttling.
- All 80 photographs were sourced, re-verified, downloaded, normalized, reviewed and imported.
- Contact sheet and full attribution appendix generated.
- Existing migration-version assertions were advanced from 36 to 37 (no test was removed or weakened).

## 2. Product count and distribution

Exact database count: **80** products with `catalogue_seed_key` beginning `m13:`.

| Category group | Products | Required |
|---|---:|---:|
| Fruits | 15 | 15 |
| Vegetables | 20 | 20 |
| Grains and cereals | 10 | 10 |
| Pulses and legumes | 8 | 8 |
| Spices and herbs | 8 | 8 |
| Dairy and eggs | 7 | 7 |
| Nuts, honey and other farm products | 12 | 12 |
| **Total** | **80** | **80** |

Category names are resolved from the live `product_categories` table by normalized name. All 80 mapped categories are active and their ancestry has no inactive or cyclic parent.

## 3. Image count and source verification

Exact imported photographs: **80**.
Exact attribution rows: **80**.
Exact distinct provider assets: **80**.
Exact local image files present: **80**.

| Provider | Photographs |
|---|---:|
| Wikimedia Commons (`wikimedia-commons`) | 80 |
| Openverse-only assets | 0 |

The acquisition module searches Openverse first and re-checks any Openverse/Wikimedia record against Commons `imageinfo` metadata. For the final curated set every selected file was resolved and independently re-verified through the Commons MediaWiki API, including `LicenseShortName`, `LicenseUrl`, `Artist`, `ObjectName`, source page, original file URL and MIME type. No Openverse-only record was accepted without authoritative source verification.

### Licence distribution

| Licence | Version(s) | Count |
|---|---|---:|
| CC BY-SA | 2.0, 2.5, 3.0, 4.0 | 61 |
| CC BY | 2.0, 2.5, 3.0, 4.0 | 12 |
| CC0 | 1.0 | 7 |
| **Total** | | **80** |

No CC BY-NC, CC BY-ND, CC BY-NC-SA, CC BY-NC-ND, unknown, missing or unverifiable licence was imported. Public-domain files with no authoritative licence URL were deliberately not used.

### Attribution verification

- All 80 rows contain provider, provider asset ID, original image URL, source page URL, title, creator, licence, licence version, licence URL, attribution text, verified source licence URL, original metadata and import timestamp.
- `verified_source_license_url` equals `license_url` for all 80 rows.
- Creator and attribution text are non-empty for all 80 rows.
- CC BY-SA obligations are recorded: creator, source, licence name/version/URL and share-alike status are stored with the image and rendered by the storefront attribution component. The locally stored WebP is a modified derivative and remains under the same CC BY-SA terms.
- Full per-product attribution: [`M13_IMAGE_ATTRIBUTIONS.md`](./M13_IMAGE_ATTRIBUTIONS.md).

## 4. Image storage and dimensions

Local storage directory:

`C:\project\farmer-store-m13\backend\data\m13-demo\uploads`

- Format: WebP for all 80 files.
- Total stored size: 29,908,454 bytes (about 28.5 MiB).
- Largest stored file: 1,418,070 bytes.
- Smallest dimensions: 500 × 375.
- Largest dimensions: 1920 × 3416.
- All files passed signature detection, Sharp decode, EXIF/IPTC/XMP removal and WebP re-encoding.
- The original reviewed downloads are retained under `backend\data\m13-demo\acquired`; imports read from there and write normalized copies into `uploads`.

## 5. Duplicate detection

- 80 distinct `(provider, provider_asset_id)` pairs.
- 80 distinct SHA-256 hashes.
- Difference-hash comparison found no pair at Hamming distance ≤ 4.
- One product maps to one image; no image is assigned to more than one product.
- The importer refuses duplicate provider assets, byte-identical images and near-duplicate perceptual hashes before writing.

## 6. Database

- Database: `C:\project\farmer-store-m13\backend\data\m13-demo\m13-demo.sqlite`
- Migration version: **37**
- Importer-created backups before the two apply runs:
  - `m13-demo.sqlite.m13-backup-2026-12-07T14-09-15-238Z-c713e2c9.sqlite`
  - `m13-demo.sqlite.m13-backup-2026-12-07T14-10-44-422Z-77ce32ba.sqlite`

Database checks:

- `PRAGMA integrity_check`: `ok`
- `PRAGMA foreign_key_check`: 0 violations
- Products: 80
- Product images: 80
- Demo attributions: 80
- Approved M13 products: 80
- Available M13 products with positive demo stock: 80 (24 units each)
- Publication backup: `m13-demo.sqlite.m13-publish-backup-2026-12-07T14-41-18-385Z-e38c7e68.sqlite`

### Existing data preservation

The M13 database was created new from migration 1–37, so there was no pre-existing customer, order or farmer inventory in it. The importer nevertheless snapshots `users`, `orders`, `reviews`, `legacy_inventory_events`, non-M13 products and non-M13 images and compares the snapshot before and after import; the comparison passed. A second apply imported **0** new images, confirming idempotency.

The original existing customer (`id=1`) remains active with role `customer`; existing orders and reviews remain at 0. A local reviewer identity was used for the batch moderation step inside the isolated demo database; the database, its reviewer rows and all credentials are excluded from Git.

The original `C:\project\farmer-store\backend\db.sqlite`, the M12 worktree and the M12 database were not opened, copied over or modified.

## 7. Import and safety behaviour

- `--database`, `--images`, `--uploads` are required and must be absolute paths under `backend/data/m13-demo`.
- `--apply` is required for writes; `--dry-run` performs no writes.
- The protected default `backend/db.sqlite`, the M12 worktree path and symbolic-link database paths are rejected.
- A unique backup is created before each apply against an existing database.
- Import runs in a transaction; a forced failure test confirms database rows roll back and newly stored images are removed.
- Products are matched by the stable `m13:<product-key>` seed key, never by name. Existing conflicting products are not overwritten.
- Imported products are ownerless, `approval_status = 'pending'`, `available = 0`, `quantity = 0`.
- Publication is a separate moderation step. The demo catalogue was reviewed via the 80-image contact sheet and published through `product_moderation_history` and `legacy_inventory_events`; imported rows remain pending until that step runs.
- No farmer account, organic claim, origin claim or real-inventory claim is fabricated. Prices are illustrative demo values.

## 8. Storefront integration

The existing product cards, detail page, gallery, search, category filters, sorting, pagination and admin product screens are unchanged. Imported images already flow through the existing local-image path:

- Public list/detail responses expose `primary_image.url = /api/product-images/<storage-key>`.
- The public image predicate admits an image only when the product is public and a complete verified demo attribution exists.
- `activeGalleryImages` admits a `legacy_unverified` image only when `demo_attribution_verified` is true.
- Cards use a 4:3 aspect ratio with `object-fit: cover`, lazy loading, async decoding and an `onError` fallback.
- The detail gallery uses the same aspect ratio, a fallback and the attribution component.
- No remote image URL is used by the storefront.

Live verification against the running API: the public list returned **80** products, all **80** unique local WebP images returned HTTP 200 with verified attribution, and the `Vegetables` filter returned **20**. Full details and browser screenshots are in [`M13_STOREFRONT_VERIFICATION.md`](./M13_STOREFRONT_VERIFICATION.md).

## 9. Test, lint and build results

| Check | Result |
|---|---|
| M13 focused suite (`test/m13Catalogue.test.js`) | 11 / 11 pass |
| Full backend suite | 312 / 312 pass |
| Backend lint (`npm run lint`) | pass |
| Frontend suite | 91 / 91 pass |
| Frontend lint (`npm run lint`) | pass |
| Frontend production build (`npm run build`) | pass |

The build emits the pre-existing Recharts circular-chunk advisory; it is not an M13 failure.

## 10. Known limitations

1. All 80 products are **approved ownerless demo entries with 24 illustrative units each**. They are public in the local demo database but are not real farmer inventory.
2. Prices, units and descriptions are illustrative demo values, not real farmer offers.
3. Every final photograph comes from Wikimedia Commons. The Openverse-first search path is implemented, but no Openverse-only asset passed authoritative source verification for the final curated set.
4. The local storefront copies are normalized/downscaled WebP derivatives, not the original uploads. Original source URLs are preserved in the manifest and attribution table.
5. Previously downloaded but visually rejected candidates remain preserved in `backend/data/m13-demo/acquired` and under `rejectedItems` in the manifest for audit; they are not referenced by any catalogue product or shown publicly.
6. No product image has been marked `admin_verified` or `farmer_attested`; imported demo images are represented truthfully through `demo_image_attributions`.

No product image could not be sourced: **0 missing photographs**.

## 11. Running the M13 application

Backend (Git Bash, from the M13 worktree):

```bash
cd C:/project/farmer-store-m13/backend
DB_FILE="C:/project/farmer-store-m13/backend/data/m13-demo/m13-demo.sqlite" \
UPLOAD_DIR="C:/project/farmer-store-m13/backend/data/m13-demo/uploads" \
JWT_SECRET="replace-with-a-random-secret-of-at-least-32-characters" \
PORT=4000 npm start
```

Frontend, in a second terminal:

```bash
cd C:/project/farmer-store-m13/frontend
VITE_API_BASE_URL=http://localhost:4000/api npm run dev
```

Open `http://localhost:5173`. The storefront route currently requires a signed-in session (pre-existing `ProtectedRoute` behaviour). The local `.env` must keep `DB_FILE` and `UPLOAD_DIR` pointed at the same demo database/upload pair or product images will 404.

## 12. Reviewing and approving the catalogue

The local demo catalogue has already been reviewed and published. For a future re-import or another environment:

1. Create an account through the normal sign-up flow and complete the existing administrator bootstrap/MFA enrollment.
2. Open **Admin → Products**. Newly imported products appear as `pending`.
3. Use the existing approve/reject controls; decisions are written to `product_moderation_history`.
4. For an approved ownerless demo product, use **legacy inventory** to set a positive whole-number quantity. That control sets `available = 1` when stock is positive.
5. The product then appears in the storefront with its locally stored photograph, attribution, demo price and unit.

Do not force approval or inventory directly in production. The importer deliberately leaves every newly imported entry pending so a human moderator decides what becomes public.

## 13. Evidence files

- `docs/M13_STOREFRONT_VERIFICATION.md` — live diagnosis, publication record and API/browser evidence.
- `docs/M13_STOREFRONT_ALL_PRODUCTS_EVIDENCE.png` — storefront showing 80 products and local photos.
- `docs/M13_STOREFRONT_VEGETABLES_EVIDENCE.png` — `Vegetables (20)` filter and real vegetable photos.
- `docs/M13_PRODUCT_DETAIL_EVIDENCE.png` — Radish detail with local photo and CC0 attribution.
- `docs/M13_CATALOGUE_CONTACT_SHEET.jpg` — 80-image labeled contact sheet.
- `docs/M13_IMAGE_ATTRIBUTIONS.md` — per-product creator, title, licence and Commons source.
- `backend/catalogue/m13-image-manifest.json` — provider metadata, hashes, dimensions, local filenames and rejected-candidate audit trail.
- `backend/catalogue/m13-products.json` — catalogue source of truth.
- `backend/catalogue/m13-image-picks.json` — curated Commons page IDs for repeatable re-import.
