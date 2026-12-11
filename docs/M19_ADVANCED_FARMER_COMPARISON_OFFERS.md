# M19 — Advanced farmer comparison and offers

## Scope

M19 upgrades the M5.2 price comparison into a comparison and offers screen that a customer can
trust. It compares the same product across several farmers, shows the stated price and the price
per base unit, reports stock and rating honestly, and says when a comparison or a sort is not
possible.

In scope:

* advanced product comparison across farmers and farms;
* sorting by stated price, normalised unit price, rating and newest offer;
* category, price-range, rating, farmer, location and availability filters;
* clearer offer presentation, including low stock and sold out;
* trust and rating display from stored reviews;
* responsive layout, keyboard use, screen-reader text and Light/Dark/System themes;
* regression tests, feature tests and documentation.

Out of scope, and deliberately not implemented:

* distance and proximity sorting (the platform stores no public farm coordinate);
* discounts, original prices, promotional claims and offer expiry dates (no such data exists);
* new payment behaviour, gateways, or any change to the order lifecycle.

## What already existed before M19

* `GET /api/marketplace/price-comparison` grouped offers by normalised product name, category and
  physical unit dimension, with a bounded 5,000-row scan.
* `GET /api/marketplace/products/:id/offers` returned the offers for one listing.
* `backend/units.js` parsed stated units and derived a price per kg, litre or item, and refused
  ambiguous units.
* Visible offers already excluded pending, rejected, archived and out-of-stock listings, farms
  without an approved application, suspended accounts and products in an inactive category.
* `reviews` existed, and every review already required the reviewer's own paid, confirmed order.
* `/compare` already had a search form, an availability control, pagination and an add-to-cart
  action that re-read the product before adding.

M19 adds no new endpoint, no new table and no migration.

## Architecture

* Comparison is still a read-only public API surface (`GET`), grouped in
  `backend/marketplaceRoutes.js`. The visibility predicates `VISIBLE_PRODUCT`,
  `LISTED_PRODUCT`, `OWNER_IS_PUBLIC_FARMER` and `PUBLIC_FARMER_WHERE` are unchanged.
* The server owns grouping, ranking, filtering, price, stock and rating. The frontend sends only
  search text, bounded filter values and a sort name.
* The screen is `frontend/src/ComparePrices.jsx`. Pure formatting and control helpers live in
  `frontend/src/comparisonModel.js`, so labels and query building are unit-tested without a
  browser.
* Existing design tokens and card/table classes are reused. M19 adds a filter grid, a status
  pill for low stock, a skeleton state and a small number of layout rules in `index.css`.
* The cart never keeps a displayed price: `validateOfferForCart` re-reads
  `GET /api/products/:id`, and `POST /api/orders` validates price, stock and availability again.

## API contract

### `GET /api/marketplace/price-comparison`

| Parameter | Values | Notes |
| --- | --- | --- |
| `q` | text, ≤ 100 characters | NFKC-normalised, whitespace-collapsed, locale-lowercased |
| `category` | category name | compared with the stored category's normalised key (Unicode NFKC, whitespace-collapsed, lower-cased), not ASCII-only `NOCASE` |
| `farmer` | text, ≤ 100 characters | farm name contains-match |
| `location` | text, ≤ 100 characters | administrative area or six-digit PIN |
| `min_price` / `max_price` | amount, up to two decimals | compared with the stored integer price |
| `min_rating` | whole number 1–5 | applies to each listing's own review average |
| `availability` | `available` (default), `unavailable`, `all` | sold-out rows are only returned on request |
| `sort` | `name`, `stated_price_asc`, `stated_price_desc`, `price_asc`, `price_desc`, `unit_price_asc`, `unit_price_desc`, `rating_desc`, `newest` | group order |
| `offerSort` | `price_asc`, `price_desc`, `stated_price_asc`, `stated_price_desc`, `unit_price_asc`, `unit_price_desc`, `rating_desc`, `newest`, `farmer`, `delivery_time` | order inside a group |
| `limit` / `offset` | 1–50 / 0–100000 | pagination |

Unknown parameters stay ignored, as before. Coordinate parameters (`latitude`, `longitude`,
`distance`, `maxDistanceKm`, `maxDistanceBand`) are rejected with `400`. `sort=distance` and
`offerSort=distance` are rejected with `400` and the message "Distance sorting is not available".

Response additions to the M5.2 shape:

* group: `rating_average`, `review_count`, `newest_listing`, `low_stock_offer_count`;
* offer: `low_stock`, `listed_at` (the listing's last update), `farmer_profile_available` (true
  only when the same predicate as the public profile route returns that profile);
* top level: `sorts`, `offer_sorts`, `filters` (`category`, `location`, `farmer`, `min_price`,
  `max_price`, `min_rating`), `distance_available: false`, `distance_note`,
  `low_stock_threshold`, `rating_source`.

`rating_average` is a review-count weighted mean of the ratings inside a group. It is `null` when
no listing in the group has a review. An offer without reviews has `rating_average: null` and
`review_count: 0`; it is never shown as 0 stars. The group value is rounded to one decimal in
the response. An offer's `rating_average` is the raw SQL average (for example
`4.333333333333333`); the interface formats it to one decimal for display.

### `GET /api/marketplace/products/:id/offers`

Accepts `limit`, `offset`, `availability`, `sort`, `location`, `farmer` and `min_rating`. The sort
vocabulary is the offer list above. The `comparison` object gains `rating_average`, `review_count`,
`low_stock_offer_count` and `newest_listing`; the response gains `offer_sorts`,
`distance_available`, `distance_note`, `low_stock_threshold` and `rating_source`. Any other
parameter is rejected with `400`, exactly as before.

## Sorting behaviour

* `stated_price_asc` / `stated_price_desc` order by the farmer's own price, which is what the row
  displays. Inside one offer list that is each offer's stated price. For a product group the
  summary value is `cheapest_stated_price`, the stated price of the group's cheapest comparable
  available offer, so `stated_price_desc` puts the group whose cheapest offer has the highest
  stated price first.
* `price_asc` / `price_desc` are the legacy M5.2 names and stay accepted for compatibility. They
  rank by the same normalised comparison price per kg, litre or item as `unit_price_asc` /
  `unit_price_desc`; the explicit names describe the ranking, the legacy names do not change it.
  A ₹30 / 250 g offer is compared with a ₹150 / kg offer on the same footing. Inside a group with
  one unconvertible unit the stated price and the unit price are the same value.
* `rating_desc` puts rated offers first, ordered by average, then by unit price. Unrated offers
  follow and are never given a score.
* `newest` orders by the listing's last update, newest first.
* `price_desc` and `stated_price_desc` place a group that has no available offer last instead of
  pretending it has a price.
* Purchasable offers always come before sold-out offers inside a group, whatever the sort.

## Filtering behaviour

Filters combine in one query and in one SQL pass, before the bounded scan, so a narrow filter does
not lose its group to cheaper unrelated rows. `category`, `farmer` and `location` restrict which
listings are compared; `min_price` and `max_price` use the stored integer price; `min_rating`
excludes listings without a rating, because they have nothing reliable to compare; `availability`
chooses between purchasable, sold-out and all approved listings. Invalid values (`min_price=abc`,
`max_price=1.234`, `min_price=500&max_price=100`, `min_rating=6`) return `400`.

## Unit normalisation rules

Unchanged from Phase 3:

* mass — `mg`, `g`, `kg` and prefixed amounts such as `250 g`, reported per **kg**;
* volume — `ml`, `litre`, reported per **litre**;
* count — `each`, `piece`, `dozen`, reported per **item**;
* anything else (`bunch`, `packet`, `500 g box`, a misspelling) is compared only with the identical
  unit and has no unit price.

The stated price and unit are never rewritten. `price_per_base_unit` is `null` when the unit has no
reliable conversion, and the UI then shows "Not comparable" instead of a derived figure.

## Offer presentation rules

An offer row shows the farmer (linked through `farmer_public_id` only when
`farmer_profile_available` is true, and otherwise shown as plain text), the
administrative-area location, the stated price and unit, the derived price per comparison unit, the
stock figure, the rating with its review count, and the delivery or pickup setting with a
preparation time when the farmer configured one.

The data model has no original price, no discount percentage and no offer start or end date.
M19 therefore shows none of these. No discount, expiry or promotional claim is invented or
estimated.

## Availability and freshness

* **Available** — the server reports the listing as purchasable.
* **Low stock** — a display rule: the listing is purchasable and its real quantity is 5 or less
  (`low_stock_threshold`). The quantity itself is always shown; the label adds no stock data.
* **Sold out** — `available: false` or zero quantity. The row has no add-to-cart action and no
  public detail link, because the listing has no public page or image.
* Only an available listing can be added to the cart, and the product endpoint is re-read before
  the cart is changed. The order endpoint validates again.

There is no offer validity window in the schema, so an expired offer cannot be shown or created.
A listing withdrawn by its farmer appears as sold out when `availability=all` or
`availability=unavailable` is requested.

## Trust and ratings

Ratings come only from the `reviews` table. The review creation route accepts a review only when
the reviewer's own order for that product is paid and confirmed or fulfilled, and M19 displays the
average to one decimal place with the review count. The comparison response says so in
`rating_source`.

The comparison aggregation depends on that review route as the only writer: it counts stored
reviews and applies no verified-purchase predicate of its own. A review that was eligible when it
was submitted stays in the aggregate if the order is refunded later; M19 does not delete reviews
and does not change review eligibility. There is no farmer-level rating table and no seeded or
synthetic rating anywhere. Ratings are per listing, not per farm.

## Location behaviour

Comparison shows the same administrative-area fields the public profile shows: city or village,
district and state. It never shows a street address, a contact detail, a coordinate or a
calculated distance. Grouping is independent of location; the `location` filter matches the same
administrative areas as nearby discovery, including the `Bangalore` / `Bengaluru` alias.

## Privacy and security

* No internal identifier is returned: offers expose `farmer_public_id` and the derived boolean
  `farmer_profile_available` only. The boolean applies `PUBLIC_FARMER_WHERE`, the same predicate
  as the public profile route, so the comparison screen never links to a profile that answers 404.
* Directory consent gates the nearby directory and the public farmer profile. A product-linked
  offer stays public under the existing Phase 3 rule, and it can expose the approved farm's public
  administrative area (city or village, district, state) even when directory consent is disabled,
  because that area already appears on the public product listing. M19 does not widen that rule
  and does not expose any new farm field. Street address, PIN, contact details, coordinates and
  internal user IDs are never returned.
* Every price, quantity and availability figure in the response comes from the database.
  A client cannot send a price, stock value or rating that changes a result.
* Coordinates and distance parameters are rejected. Distance sorting is refused with an explicit
  error rather than a synthetic order.
* The comparison screen stays behind the existing protected route. Cart, checkout, orders,
  profile, farmer and admin routes are unchanged.
* All SQL values are bound parameters. Search values are bounded, control characters are rejected
  and the scan stays within its existing safety limit.

## Payment-related exclusions

M19 does not touch payment. No gateway is integrated. An unpaid order still does not consume
inventory permanently, does not qualify a review and does not count as revenue. The platform keeps
its online-payment-later architecture.

## User interface

* `frontend/src/ComparePrices.jsx` — filter form, sorting controls, offer tables, loading skeleton,
  empty state, error with retry, pagination and add-to-cart feedback.
* `frontend/src/comparisonModel.js` — sort and filter vocabularies, query building, price-range
  validation, labels for availability, stock, rating and unit price, and result summaries.
* `frontend/src/ProductDetail.jsx` — the comparable-offer table now shows the same unit price,
  stock and rating text.
* Accessibility: every control has a visible label, tables have a caption and `scope="col"`
  headers, the result count is announced through `aria-live="polite"`, errors use `role="alert"`,
  the loading state sets `aria-busy`, and the disabled distance option states that the sort is not
  available. The hints explain that a rating filter hides unrated listings, and that review
  eligibility is checked at submission time. Native controls keep keyboard behaviour.
* Themes: all new rules use existing custom properties, so Light, Dark and System themes follow
  the application theme, and reduced-motion users get a static skeleton.

## Tests

* `backend/test/m19Comparison.test.js` — 9 tests: cross-farmer grouping, incompatible units kept
  apart, stated and normalised prices, cheapest ranking, stated-price and unit-price sorting,
  rating and newest sorting, distance rejection, group and offer rating aggregation, combined
  filters, Unicode category matching, invalid filters, pagination, client price rejection,
  per-product offers, low stock and sold-out behaviour, hidden and pending farm exclusion,
  directory-consent scope, no internal identifiers, unconvertible-unit stated-price ordering and
  profile-link availability.
* `frontend/test/comparison.test.js` — 7 tests: pure helpers and query building, rendered
  comparison with unit prices, ratings and sold-out offers, combined filters and sorts reaching
  the API, invalid price range, pagination, error and retry, add-to-cart revalidation, public and
  consent-off farmer-link visibility, route protection and theme-token use.
* The existing suites still pass: frontend 202 tests and backend 342 tests before the M19
  additions, 209 and 351 with them. No test was deleted or skipped. Three M18 source-shape
  assertions in `frontend/test/farmerProfile.test.js` were updated to the M19 query builder and
  handler (`comparisonQuery({ ...next, page: pageIndex })`,
  `update("availability", event.target.value, { immediate: true })`, `purchasable`) with the same
  guarantees: the availability filter reaches the API, a sold-out offer has no working action and
  only an available offer can be marked cheapest.
* `e2e/run.mjs` step 11 now also checks a stated-price sort, a price filter and the rating filter
  in a real browser. The suite still has fifteen workflows.

## Performance note

Measured on 2026-12-11 in a temporary database with the project schema and 5,000 approved offers
(the scan bound) plus 20,000 reviews (4 per offer, with `idx_reviews_product_created` present).
Nine runs after warm-up, median:

* bounded offer scan with the two rating aggregates each selected once: **36–37 ms**;
* the same scan with the duplicate aggregate terms that shipped in the first M19 draft (each
  aggregate was selected twice): **57–58 ms**;
* the full endpoint with 200 groups, median of seven requests: **259 ms** after the duplicate
  removal (297 ms before it).

The duplicate `rating_average` and `review_count` select terms were removed because they repeated
the same subquery. The remaining aggregates are selected once, no other query rewrite was made,
and the 5,000-row scan bound is unchanged. The current per-offer `rating_average` is the raw SQL
`AVG`; the interface rounds it to one decimal for display, and a group's `rating_average` is
rounded to one decimal in the response. The before and after figures come from separate runs on
the same dataset. The "before" variant was reconstructed from the first M19 draft, which was
never committed, so the two figures are indicative and not a controlled interleaved comparison.

## Known limitations

* Product identity is normalised name + category + unit dimension, not a canonical product
  catalogue. `Tomato` and `Tomatoes` stay separate comparisons by design.
* No original price, discount, expiry or promotional data exists, so no offer card can show them.
  Adding them needs a schema change and farmer offer management.
* No distance or proximity sorting. A future distance feature needs explicit coordinate consent,
  a documented coarse band and an oracle review before it can be exposed.
* The 5,000-row offer scan and the 25-offer group cap are safety bounds, not unlimited scale.
  `offers_truncated` and `total_is_lower_bound` disclose when a bound was reached.
* Low stock is a fixed display threshold (5). A per-listing threshold is not stored.
* Ratings exist per listing only. A farm-level rating would need a separate aggregate. The screen
  labels them "listing rating" for that reason.
* Catalogue-linked offers are grouped by `catalogue_product_id` and rely on the catalogue's unit:
  only the demo seeder writes the link, and it copies the catalogue unit. A future writer that
  links offers with a different unit would put incompatible units in one group, so the key would
  then need the unit dimension.
* Comparison stays behind the sign-in gate, as in M5.2 and M18. Only the farmer profile is public.
* The frozen `backend/catalogue/m13-image-manifest.json` working-tree change remains a
  local-only artefact and is not part of this milestone.

## Future improvements

1. A canonical product/SKU catalogue so different spellings, categories and pack sizes can be
   compared deliberately.
2. Farmer-managed offers with a real sale price, a validity window and an audit trail.
3. A review aggregate per farm, with a verified-purchase badge per review.
4. Distance bands, after the documented consent, coarse-band and oracle-review requirements.
5. Saved comparisons and a share link for a comparison of chosen products.
