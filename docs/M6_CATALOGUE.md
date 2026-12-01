# M6 Catalogue, Categories, and Product Images

## Database and catalogue

Migration 12 is additive. It creates a hierarchical `product_categories` catalogue with unique
slugs, descriptions, activation and display-order fields, optional category imagery, and validated
attribute schemas. Products retain their IDs and existing relationships. Any legacy product
without a category is assigned to the seeded `Other Farm Products` category; no product listings,
farmer identities, stock, reviews, or certifications are seeded.

The initial taxonomy is reference data, not a closed product list. Administrators can add,
reorder, edit, activate/deactivate, and remove unused categories from **Admin → Product
moderation → Product categories**. Parent categories and their descendants can be browsed and
filtered dynamically. A category cannot be deleted while products or child categories reference
it. Parent cycles and inactive parents are rejected.

Category schemas support `text`, `number`, `boolean`, `date`, `select`, and `multiselect` values,
with optional required flags, labels, descriptions, units, numeric bounds, and allowlisted choices.
Child categories inherit their ancestors' fields and may override a field with the same key.
Schemas are data only: they are never evaluated as JavaScript or SQL, and category text is not
rendered as HTML. Schema edits that would invalidate existing product attributes are rejected;
update affected listings before changing or removing those definitions.

Farmer product writes validate the active category and all submitted attributes on the server.
Existing moderation remains authoritative: content changes to approved products return them to
review, and new listings remain hidden until approval.

Public product discovery requires an assigned, valid category whose complete ancestry is active
and cycle-free. Deactivating a category hides products assigned to it and its descendants from
public listings, search, product details, nearby discovery, price comparisons and offers; it does
not delete products or their stored attributes. Reactivating the full ancestry restores eligible
products without reassigning or rewriting them. Owners and administrators retain their
authenticated product-management and moderation views.

## Farmer-uploaded images

Farmers can attach up to eight images per product. The backend accepts JPEG, PNG, and WebP files,
checks file structure and dimensions, re-encodes with Sharp, strips metadata, and writes generated
filenames beneath `UPLOAD_DIR`. Client filenames are never used as storage paths. Upload count,
aggregate bytes, free disk space, product ownership, write rate and the 5 MiB per-file limit are
enforced server-side.

Before upload, the farmer must attest that they have permission to submit each photograph. This
records the farmer and timestamp; it is **not** independent verification, a transfer of copyright,
or a claim that the platform owns the photograph. Administrators can review an image's source and
licence details in **Image rights and source inventory**, recording an admin review or rejecting
the image. Rejected images are not served in public product galleries.

The image API returns opaque generated keys rather than filesystem paths. On every request, the
backend resolves the image key through its database product relationship and checks current
eligibility. Anonymous callers can retrieve an image only when its product is approved, active,
available, in stock, unarchived, owned by an eligible farmer, and assigned to a category with a
valid, fully active ancestry; images with rejected rights are never public. An authenticated,
eligible product owner can retrieve their own private product images, and an authenticated
administrator can retrieve images for moderation. Other private-image requests receive a
not-found response. UUID-style keys make guessing difficult but are not the authorization
control. Responses are `no-store`, and clients must not treat a known URL as continuing public
access after product, farmer, image-rights, or category status changes. Keep the configured
`UPLOAD_DIR` durable and writable by the non-root production process. Production Compose mounts
the `product_uploads` volume at `/data/uploads`.

Farmers can set a primary image, reorder or remove images, and preview pending uploads. Changes
to approved product images return the listing to moderation. Existing product IDs and historical
order data are not rewritten when imagery changes.

## Pexels integration

The optional integration uses the official Pexels Photos API only. Set `PEXELS_API_KEY` in the
backend environment or deployment secret manager; never put it in `VITE_*` variables, a browser
bundle, or a checked-in environment file. Production Compose forwards the optional value to the
backend container. Without a key, the Pexels search endpoint returns an explicit unavailable
response, while farmer uploads and existing catalogue images continue to work.

Administrators can search for and select a Pexels image for an existing product or category.
Selections are re-validated against the official API and store provider name, asset ID, approved
image CDN URL, original photo page, photographer, attribution text/link, Pexels licence name/link,
retrieval time, and selecting administrator. Images are hotlinked to the provider CDN; the
application does not accept arbitrary image URLs or download provider images. Search responses
are bounded, requests time out, returned image/source URLs must use the exact HTTPS Pexels hosts,
and provider errors do not block catalogue rendering.

Pexels API use requires a visible link to Pexels; photographer credit is included where available.
The interface links to both the photo page and photographer profile and identifies the Pexels
licence. Review the current [Pexels API documentation](https://www.pexels.com/api/documentation/)
and [Pexels licence](https://www.pexels.com/license/) before deployment; provider terms may
change. Provider-supplied licence metadata is recorded for attribution and review, not represented
as an independent legal opinion. No image is imported automatically from a search.

If a selected provider image fails to load, the UI uses the project-owned local fallback asset.
Marketplace rendering does not perform live provider searches. `images.pexels.com` is explicitly
allowed by the production frontend image CSP.

## Search and image-source records

The public product endpoint supports bounded pagination, deterministic ordering, name/description
search, active category and descendant filters, price bounds, farmer-name search, and category
attribute filters. Product visibility and pagination totals apply the complete active-ancestry
rule in the database. Attribute values and category identifiers are validated and SQL values are
parameterized. Category/product reads do not depend on the provider API.

Administrators can inspect farmer-upload rights states and provider-image metadata from the image
source inventory. Provider attribution remains separate from product descriptions. The bundled
asset list and third-party image rights policy are documented in
[`ASSET_LICENSES.md`](ASSET_LICENSES.md); third-party and farmer-submitted photos are not covered
by the repository's MIT source-code licence.

## Configuration and checks

For local development, set `PEXELS_API_KEY` in `backend/.env` only if provider search is needed.
For production, set it in the runtime secret source used with `production.env.example`. Keep
uploaded files on a durable volume and back up the SQLite database before migration. Migration 12
runs through the existing startup migration mechanism; do not manually delete or rewrite product
records.

Run the backend and frontend suites, linters and production build from their respective package
directories. Run the browser workflow with `cd e2e; npm test` where a supported local Chrome or
Edge installation is available; the E2E suite does not download browsers.
