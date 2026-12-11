# Phase 3 — Farmer discovery and price comparison

Backend reference for the farmer-discovery and price-comparison capabilities. Phase 3 extends
the M5.2 marketplace module; it does not replace it. UI research and screen redesign are
deliberately out of scope.

## What already existed before Phase 3

| Capability | Endpoint | Notes |
|---|---|---|
| Directory discovery by city / locality / PIN | `GET /api/marketplace/farmers` | Approved application + explicit `directory_consent=1` + active farmer account, and at least one currently available product. Administrative-area matches only; coordinates rejected. |
| Product-name / category suggestions | `GET /api/marketplace/suggestions` | Public product-linked names. |
| Price comparison groups | `GET /api/marketplace/price-comparison` | Exact normalised name + category + unit. |
| Per-product offers | `GET /api/marketplace/products/:id/offers` | Same identity rule; 404 for anything not publicly visible. |
| Farmer directory consent toggle | `PATCH /api/farmer-applications/me/directory-visibility` | Owner-scoped, writes an application event. |

All of these use the shared visibility rules in `productVisibility.js` and
`publicProductCard.js`, the public image-rights predicate, and the marketplace read rate
limiter. Phase 3 reuses them rather than adding a parallel visibility model.

## What Phase 3 added

### Public farmer identifiers

A public farm is addressed by an opaque, server-generated **UUID v4** stored in
`farmer_applications.public_id`, never by an internal id. The internal keys (`users.id`,
`farmer_applications.id`, `products.owner_user_id`) remain internal to the database and server
logic.

* Generated with Node's `crypto.randomUUID()` in every application write path, and backfilled
  by migration 18 for rows that predate the column.
* Stable: the value is minted once and preserved across approval, rejection, reopening and
  directory-visibility changes. A public URL therefore keeps working.
* A lookup key only. No route derives ownership, authorization or account identity from it;
  ownership continues to come from the authenticated session (`req.user.id`).
* `public_id` is not an accepted request field (`POST`/`PATCH /farmer-applications` reject it as
  an unsupported field), so a client cannot choose or spoof its farm's identifier.
* Uniqueness is enforced by `idx_farmer_applications_public_id` (SQLite allows multiple `NULL`s;
  a row without a public id simply has no public URL and fails closed).
* Path parameters are validated against a strict v4 pattern. A malformed value is `400`; a
  well-formed but unknown or ineligible farm is the same `404` as any hidden farm.

### Public farmer profile — `GET /api/marketplace/farmers/:publicId`

Gated exactly like directory discovery: application `approved`, `directory_consent=1`,
user `role='farmer'`, user `status='active'`. Every other case — pending, rejected, private,
customer, suspended, unknown — returns the same `404 {"error":"Farmer not found"}` so an
application cannot be probed by ID.

Returned fields: `public_id`, `farm_name`, `description`, `city`, `district`, `state`,
`pincode`, `location`, `location_basis`, `farming_type`, `primary_crops`,
`additional_crop_info`, `farm_size`, `farm_size_unit`, `years_experience`,
`farming_practices`, `product_count` (available today), `listed_product_count` (approved
listings including out of stock), up to six `products`, plus `distance: null` and
`distance_available: false`.

Never returned: account email, contact phone, contact email, street address, `full_name`,
password hash, tokens, coordinates, exact distance, orders or any other account data.

A farm with no currently available products is a valid profile: `products: []`,
`product_count: 0`. It simply does not appear in the locality discovery list, which requires
at least one available product.

### Farmer product listings — `GET /api/marketplace/farmers/:publicId/products`

Same farmer gate. Query parameters:

| Parameter | Values | Default |
|---|---|---|
| `limit` | 1–50 | 12 |
| `offset` | 0–100000 | 0 |
| `availability` | `available`, `unavailable`, `all` | `available` |
| `sort` | `price_asc`, `price_desc`, `name`, `newest` | `name` |

`available` returns only approved, non-archived listings that are purchasable today.
`all` and `unavailable` also include approved listings whose `available` flag is off or whose
stock is zero. Pending, rejected and archived listings are never returned under any value.
Out-of-stock listings expose `image: null` because the public image route intentionally does
not serve images for non-purchasable products.

### Comparison with unit normalisation

`/price-comparison` and `/products/:id/offers` now group offers by normalised product name
and category **within one physical dimension**:

* mass — `g`, `kg`, and prefixed amounts such as `250 g`, reported per **kg**
* volume — `ml`, `litre`, reported per **litre**
* count — `each`, `piece`, `dozen`, reported per **item**
* anything else (`bunch`, `packet`, `500 g box`, misspellings) — compared only with the
  identical unit, never converted

Each offer keeps the farmer's stated `price` and `unit` and adds `base_unit`,
`price_per_base_unit` (null when not convertible), `normalized`, `available`,
`availability` (`available` / `unavailable`) and `price_rank`. Offers also carry
`farmer_public_id`, the opaque farm identifier, so a screen can link an offer to the public
profile without ever seeing `users.id`.

Groups add `units`, `comparison_basis` (`normalized` / `identical_unit`),
`available_offer_count`, `cheapest_price` (per comparison unit), `cheapest_stated_price`,
`cheapest_stated_unit` and `cheapest_product_id`. Ranking and "cheapest" only consider
purchasable offers, so a sold-out ₹80/kg never outranks a buyable ₹120/kg.

`availability` on both comparison endpoints accepts `available` (default), `unavailable` or
`all`. The default response is unchanged in shape for existing clients apart from the added
fields.

**Limitation:** identity is normalised name + category + dimension, not a canonical product
catalogue. `Tomato` and `Tomatoes`, different categories, or a product listed as `each` and
`kg` remain separate comparisons. That is intentional: a fuzzy match would be an invented
equivalence. Where a real product identity is needed, the next step is a shared product /
SKU catalogue rather than string similarity.

## Distance capability

`farmer_applications` has nullable `latitude` / `longitude` columns and the application form
validates ranges and requires both-or-neither. The M14 demo database stores coordinates on
every demo farmer application, but no public discovery route reads them and the seeder does
not use them for ranking or matching.

Consequences, all enforced in code and tests:

* no distance is computed, estimated or randomly generated;
* no demo farmer is described as geographically nearby; discovery reports
  `distance_available: false` and an administrative-area match only;
* coordinate query parameters are rejected with `400` (`latitude`, `longitude`,
  `maxDistanceKm`, `maxDistanceBand`, `distance`), and `sort=distance` is not accepted. A
  deterministic geometric response would be a coordinate oracle;
* profiles and listings return `distance: null`.

Requirements for a future distance feature (not implemented in Phase 3):

1. Farmers opt in to storing a coordinate pair, captured explicitly for discovery use, with a
   documented accuracy and an audit trail of when/how it was captured.
2. A documented privacy radius: return a coarse band (for example "within 25 km") rather than
   a precise value, and never a route, address or exact farm pin.
3. A separate, revocable consent flag for distance use, independent of directory visibility.
4. A tested great-circle calculation (haversine on WGS-84) in a pure module, with coordinate
   validation (finite, −90..90, −180..180, not 0,0), plus proof that missing coordinates omit
   the field instead of producing `null`-driven distances.
5. A review of the coordinate-oracle risk (repeated queries with chosen origins) before any
   origin-dependent sorting is exposed publicly.

Until then `/marketplace/farmers` continues to match on city/village, district, state or PIN
code and says so in `notes.proximity`. Common transliteration aliases such as
`Bangalore`/`Bengaluru` resolve to the same administrative area. Delivery PIN coverage
(`farmer_delivery_pincodes`) is not a location source and never qualifies a farmer for
administrative-area discovery.

## Frontend integration

The existing screens were reused without redesign:

* `ComparePrices.jsx` copy now describes dimension-based comparison, and an offer whose stated
  unit differs from the group's comparison unit shows the derived per-kg/litre/item price next
  to the stated price. No layout, styling or navigation changed.
* Discovery cards and listing headers carry `public_id`; the farm-profile route links by it.

### M18 — public farmer profiles and storefronts (implemented)

The deferred UI items are now implemented. See `docs/M18_FARMER_PROFILES_STOREFRONTS.md` for
routes, contracts, privacy rules and tests.

1. **Implemented.** Route `/farmers/:publicId` renders
   `GET /api/marketplace/farmers/:publicId` and the storefront grid from
   `GET /api/marketplace/farmers/:publicId/products`
   (`frontend/src/FarmerProfile.jsx`).
2. **Implemented.** Farm names on nearby cards and on comparison offers link to the profile
   only when a valid `public_id` / `farmer_public_id` is present
   (`frontend/src/NearbyFarmers.jsx`, `frontend/src/ComparePrices.jsx`).
3. **Implemented.** Comparison has an availability control (`available` / `all`), a "sold out"
   row style, no detail link and no add-to-cart action for an unavailable offer.
4. **Still deferred.** Distance presentation remains blocked until the location requirements
   above are met. Profiles and listings keep `distance: null` and
   `distance_available: false`.

### M19 — advanced farmer comparison and offers (implemented)

`frontend/src/ComparePrices.jsx` and `frontend/src/comparisonModel.js` implement the advanced
comparison screen. Both existing comparison routes gained filters and sorting; no route, table
or migration was added.

1. **Sorting.** `stated_price_asc/desc`, `unit_price_asc/desc`, `rating_desc`, `newest` and the
   existing `name`, `price_asc/desc` group sorts; `farmer` and `delivery_time` remain offer
   sorts. `price_asc/desc` still ranks by the normalised per-base-unit price. `distance` is
   refused with `400` and a message that states no coordinate is stored.
2. **Filtering.** `category`, `min_price`, `max_price`, `min_rating` join the existing `q`,
   `farmer`, `location` and `availability` filters. Rating filters use each listing's own
   review average, so an unrated listing is excluded instead of treated as zero.
3. **Trust.** `visibleOffers` now aggregates stored reviews, so offers and groups carry real
   `rating_average` and `review_count` values. Reviews already require a paid, confirmed order.
4. **Availability.** Offers expose `low_stock` (quantity at or below the documented threshold
   of 5) and `listed_at`; a sold-out offer keeps no detail link and no add-to-cart action.
5. **Still deferred.** Distance presentation and distance sorting stay blocked until the
   location requirements above are met. Discounts, original prices and offer expiry dates are
   absent from the data model and are never displayed.

See `docs/M19_ADVANCED_FARMER_COMPARISON_OFFERS.md` for the full contract, rules and tests.

## Data notes

The demo catalogue (36 products, 6 approved farms) contains no two products sharing a
normalised name and category, so every comparison group currently has one offer. Correctness
for multi-farmer and mixed-unit comparisons is proven by isolated fixtures in
`backend/test/priceComparisonUnits.test.js`, not by the demo data. No demo record was added,
edited or reseeded in this phase.

## Tests

* `backend/test/farmerPublicId.test.js` — identifier format, uniqueness, stability, migration
  backfill, approved-only lookup, identical 404s, internal-id non-disclosure, invalid UUIDs,
  ownership, client-supplied identifiers, directory consent and offer identifiers.
* `backend/test/units.test.js` — parsing, conversion, refusal of ambiguous units.
* `backend/test/farmerDiscovery.test.js` — profile privacy, approved-only visibility,
  pending/rejected/private/suspended exclusion, product association, listing availability and
  sorting, invalid parameters, caller-independence, no writes.
* `backend/test/priceComparisonUnits.test.js` — cross-unit normalisation, count and volume
  units, unconvertible units, availability filtering, hidden-listing exclusion, invalid
  requests, unchanged stored prices.
