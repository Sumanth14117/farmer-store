# M12 Delivery, Location and ETA

Migration 36 is additive and runs through the existing transactional SQLite migration runner. It creates customer delivery addresses, farmer delivery profiles and supported PINs, immutable order/farmer-group quotes, quote-to-fulfillment links, current fulfillment ETA state, and auditable delivery exceptions. It adds delivery-address reference and request-fingerprint columns to orders. Migrations 1–35 are unchanged. Historical orders receive no invented delivery quote.

## Address and location privacy

Customer address APIs are under `/api/customer/addresses`; farmer settings are under `/api/farmer/delivery-settings`. They require a verified account with the matching role. Reads and writes are scoped to the authenticated user, write endpoints use the existing bounded per-user rate limiters, responses use `Cache-Control: no-store`, and address deletion is soft. Saved addresses and private farmer location/pickup data are encrypted with AES-256-GCM using a purpose-specific authenticated context and `DELIVERY_LOCATION_ENCRYPTION_KEY`. Generate this 32-byte key independently; never reuse the email-outbox key. Missing or invalid key configuration prevents private location persistence. Keep a recoverable, access-controlled copy of the key: losing it makes encrypted location data unreadable.

Customers may provide coordinates as an optional numeric pair. Partial pairs, numeric strings, non-finite numbers and out-of-range values are rejected. `0,0` is valid but the interface asks for confirmation. A customer's precise coordinates are not stored in delivery-quote rows, and private farmer service-point coordinates and pickup details are not public marketplace data. Editing or deleting a saved address does not change the textual address snapshot on an existing order.

## Coverage and checkout

Farmers explicitly configure delivery and/or pickup, preparation bounds, location-use consent, and one coverage mode: radius or supported PIN codes. Radius mode requires a private service point; PIN mode uses normalized supported PINs and cannot also have a radius. Public directory consent does not configure delivery consent. Existing farmers remain unconfigured until they save settings.

`POST /api/orders/delivery-options` returns server-derived choices by farmer group. Checkout repeats product, active-farmer, address-ownership, delivery-setting and coverage checks transactionally. The client cannot authoritatively provide farmer IDs, coverage, distance, radius or ETA. Mixed delivery and pickup methods are supported across groups. Delivery outside configured coverage is rejected; pickup is available only when configured and selected. During the legacy grace period, unconfigured farmers retain the prior order path with `coverage: unknown` and no distance or ETA. The grace-period end date and rollout policy require separate production approval; no date is encoded by this milestone.

## Distance and ETA

Distance uses Haversine great-circle distance and Earth radius `6,371,008.8 m`. Coverage uses the unrounded distance; customers receive a coarsened rounded distance explicitly labeled **straight-line distance**, not a road or route distance. No maps, geocoding, routing, carrier service, delivery partner, or live GPS integration is included.

ETA is an approximate range, not a promise. It combines farmer preparation bounds, explicit modeled travel-speed bounds, a straight-line-to-road factor, a buffer, outward display rounding, and a model version. Configure all of these values together:

- `DELIVERY_ETA_PREP_MIN_MINUTES`
- `DELIVERY_ETA_PREP_MAX_MINUTES`
- `DELIVERY_ETA_SPEED_MIN_KMH`
- `DELIVERY_ETA_SPEED_MAX_KMH`
- `DELIVERY_ETA_ROAD_FACTOR`
- `DELIVERY_ETA_BUFFER_MINUTES`
- `DELIVERY_ETA_ROUNDING_MINUTES`
- `DELIVERY_ETA_MODEL_VERSION`

The application does not supply universal travel-speed or buffer assumptions. Missing, malformed, or inconsistent values disable ETA output instead of falling back to defaults. Each checkout quote records the estimate inputs, model version and approximate window. After verified payment, the existing `createPaidOrderFulfillments` gate links the appropriate quote to each fulfillment and publishes its initial ETA through M11 events/notifications. Later authorized farmer/admin changes update the current ETA and append auditable events; retries use the existing event/notification idempotency protections.

## Authorization and operations

Farmer order delivery details are limited to that farmer's fulfillment; customers see only their own order tracking. Admin exception creation/resolution and ETA correction require admin authorization and are recorded with the related fulfillment event. Neither the delivery endpoints nor M12 changes perform payment capture or refund execution. Payment state remains separate from fulfillment state, cancellation and refund behavior stays in the M11 workflow, and fulfillment creation remains gated on verified payment.

For production, provide `DELIVERY_LOCATION_ENCRYPTION_KEY` in the secret manager/production env file. The production Compose service requires it and forwards all ETA settings; leave ETA settings blank unless an explicitly reviewed model is ready. Rotate keys only with an explicit data re-encryption/retention plan. Back up the database and key together. Do not run migration tests on production or protected databases.

## Verification

The focused M12 suite is:

```powershell
node --test backend\test\deliveryModel.test.js backend\test\m12-delivery.test.js
```

It covers coordinate validation, radius and PIN boundaries, encryption-purpose binding and fail-closed behavior, ETA configuration and rounding, migration upgrade/repeat/failure rollback and integrity, address ownership and snapshot behavior, quote creation/payment linking, legacy unknown coverage, pickup and delivery coverage, farmer isolation, and audited admin corrections. The broader backend/frontend suites and production build should also be run before release.
