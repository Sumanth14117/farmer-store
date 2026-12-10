# M18.1 — Public farmer profiles and storefronts

Frontend milestone for the public farm profile and individual farmer storefront. It uses the
existing M5.2 / Phase 3 marketplace endpoints. No backend, database, OAuth, service-worker or
environment change is part of this milestone.

## Features

* Public farm profile at `/farmers/:publicId`.
* Profile fields: farm name, description, city/district/state, farming type, primary crops,
  additional crop information, farm size (when provided), years of experience (when provided),
  farming practices, available listing count and total approved listing count.
* Storefront product grid below the profile, with:
  * product image, name, price and unit;
  * availability ("In stock" / "Sold out");
  * a product detail link only for a purchasable listing;
  * an add-to-cart action only for a purchasable listing;
  * pagination (12 per page);
  * sorting by name, price ascending, price descending and newest;
  * availability filter: available, unavailable or all approved listings.
* Farm names on nearby discovery cards link to the profile when a valid public identifier is
  present.
* Price comparison links farmer names to the profile through `farmer_public_id` and adds an
  availability filter (available only / all approved listings).

## Routes

| Route | Component | Access |
|---|---|---|
| `/farmers/:publicId` | `frontend/src/FarmerProfile.jsx` | Public. Rendered inside the normal application shell without `ProtectedRoute`. |

Global route protection is unchanged for every other route. `/cart`, `/checkout`, `/orders`,
`/profile`, the farmer pages and the admin pages still use the authenticated `page()` wrapper.

### Guest access

A signed-out visitor can open a shared `/farmers/:publicId` URL directly and can refresh it.
The profile and its approved public listings are read from the public marketplace endpoints,
which need no session. The page uses the same `Shell` (navigation, offline banner, install and
update notices) as the rest of the application, so no layout is duplicated.

A guest sees a **Sign in to add to cart** link instead of an add-to-cart button. The cart,
checkout and all account pages stay behind `ProtectedRoute`. The existing sign-in flow always
returns to `/store`; it does not keep a return path, so a guest who signs in after following
the link lands on the storefront, not back on the profile.

## API contracts

### `GET /api/marketplace/farmers/:publicId`

Request: no query parameters are accepted. A malformed identifier is `400`; an unknown,
pending, rejected, private or suspended farm is the same `404 {"error":"Farmer not found"}`.

Response `farmer` fields: `public_id`, `farm_name`, `description`, `city`, `district`, `state`,
`pincode`, `location`, `location_basis`, `farming_type`, `primary_crops`,
`additional_crop_info`, `farm_size`, `farm_size_unit`, `years_experience`,
`farming_practices`, `product_count` (available today), `listed_product_count` (approved
listings, including out of stock), `products` (up to six available preview listings),
`distance` (always `null`) and `distance_available` (always `false`).

The UI reads every one of these fields except `pincode`, `location_basis`, `products`,
`distance` and `distance_available`.

`pincode` is the postal code entered on the farm application. It is coarse-area information:
a postal code covers many addresses and does not identify a building, a field or a point on a
map. It is not a street address and not a coordinate. The endpoint returns it because the
nearby-farms list shows it on the card and because the platform uses administrative areas,
including the postal code, for coarse location matching. The profile page does not render it.

`location_basis` names the administrative level that the `location` string was taken from
(`state`, `district`, `city` or `pincode`). The profile page does not render it either. The
profile shows the location only as `city, district, state` and states that it is an
administrative-area match.

### `GET /api/marketplace/farmers/:publicId/products`

| Parameter | Values | Default |
|---|---|---|
| `limit` | 1–50 | 12 |
| `offset` | 0–100000 | 0 |
| `availability` | `available`, `unavailable`, `all` | `available` |
| `sort` | `price_asc`, `price_desc`, `name`, `newest` | `name` |

Each listing returns `id`, `name`, `price`, `unit`, `quantity`, `available`, `availability`,
`category`, `image` and `primary_image`. An unavailable listing returns `image: null` and
`primary_image: null`, because the public image route does not serve non-purchasable
products.

Frontend helpers (`frontend/src/api.js`):

```js
getFarmerProfile(publicId)                 // /marketplace/farmers/:publicId
getFarmerProducts(publicId, params = {})   // /marketplace/farmers/:publicId/products
```

Both use `encodeURIComponent` for the path segment, drop empty query values and pass
`auth: false`, matching the other public marketplace helpers.

## Privacy restrictions

The public profile endpoint returns the fields listed above, including `pincode` and
`location_basis`. The profile UI does not render those two fields. The UI never shows:

* the account email;
* a private or contact phone number;
* a contact email;
* a street address;
* the postal code (`pincode`);
* an internal user id or application id;
* farm coordinates;
* an invented or measured distance.

The farm address is never requested, and no distance is calculated or displayed. The profile
states that the location is an administrative-area match only.

## Availability behaviour

* "Available only" (default) returns listings a customer can buy today.
* "All approved listings" and "Unavailable only" also return approved listings whose
  availability flag is off or whose stock is zero. Pending, rejected and archived listings are
  never returned.
* A sold-out listing is styled distinctly, shows "Sold out" and "cannot be added to the cart",
  has no product-detail link and no add-to-cart button.
* The comparison page never marks an unavailable offer as cheapest. The server calculates
  `cheapest_price` only from purchasable offers; when none is available the UI shows
  "No available offer".
* Adding to the cart reuses `validateOfferForCart` from `frontend/src/cartFeedback.js`. It
  fetches the current public product record, refuses an unavailable product, and stores the
  server-priced listing. `POST /api/orders` validates availability, stock and price again at
  checkout, so a client value can never decide a charge.

## Retry behaviour

The profile header and the product list retry independently.

* A profile error shows **Retry**, which reloads only the profile request.
* A listings error shows **Retry**, which increments a listings reload counter. The counter is
  part of the listings effect dependencies, so a new request to
  `/marketplace/farmers/:publicId/products` is sent. The profile header is not reloaded.
* Both requests ignore a response that arrives after a newer request or after unmount, so a
  stale response cannot overwrite a newer result.

## Tests

`frontend/test/farmerProfile.test.js` covers:

* API helper URL construction, path encoding, empty query filtering, `auth: false` and network
  error propagation;
* valid and invalid public identifiers (numeric ids, uppercase, v1 UUIDs, non-strings);
* profile view states, sort/availability query building, farm-size and experience labels;
* purchasable rules and detail-link rules;
* a rendered profile: loading, public fields, privacy (no email, phone, address, coordinates or
  PIN), available and sold-out cards, availability filter, pagination, add-to-cart validation,
  invalid-identifier handling and 404 handling;
* guest reading of the profile and listings, the sign-in action instead of add-to-cart, and no
  guest cart change;
* a failed listings request that shows the error, retries, sends a second products request and
  recovers;
* a failed profile request that reloads only the profile: a new profile request is sent, the
  listings request count does not change and the profile recovers;
* discovery and comparison links, sold-out presentation and cart restrictions;
* the public route composition (outside `ProtectedRoute`) and the protected cart and checkout
  routes;
* theme-token and reduced-motion styles.

There is **no dedicated M18.1 E2E workflow**. The existing E2E suite covers the marketplace,
discovery, comparison, cart, orders and admin flows, but it does not open a farmer profile.
Profile coverage is the DOM test above plus manual browser verification.

## Known limitations

* The sign-in flow has no return path. A guest who signs in from the profile lands on
  `/store`, not back on the profile.
* The profile endpoint also returns up to six preview products. The page ignores them and uses
  the listings endpoint for sorting, filtering and pagination, so the preview is a redundant
  payload. No API change was made.
* Farm comparison on the profile page is not implemented; the comparison page is separate.
* Distance is not shown. It is blocked until the location requirements in
  `docs/PHASE3_FARMER_DISCOVERY.md` are met.
* The demo catalogue has one offer per comparison group, so multi-farmer comparison is proven
  by backend fixtures, not by demo data.
* The add-to-cart flow relies on the browser being online to fetch the current product record.
  The existing cart reconciliation removes listings that become unavailable.
