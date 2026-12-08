# M14 Marketplace Upgrade — Demo Farmers, Offers and Price Comparison

## 1. Implementation summary

M14 turns each farmer-owned `products` row into a comparable offer linked to a canonical M13 catalogue product. No parallel offer subsystem was introduced; the existing product, cart, comparison and order flow was extended.

- Migration 38 adds `users.is_demo`, `products.catalogue_product_id`, `products.offer_seed_key` and the `registration_otp_challenges` table (shared with M15).
- `backend/demo/seedDemoMarketplace.js` seeds 11 clearly fictional demo farmers and 120 offers (10 popular products × 4 farmers + 70 catalogue products × 1 farmer + 10 popular products from the Bengaluru farm). All identities use `@demo.farmer-store.test`.
- Offers carry farmer name, location, demo flag, catalogue link, rating average/count, delivery availability, pickup, preparation window and stock.
- Discovery matches the farmer application's administrative area (city/village, district, state or PIN). `Bangalore` and `Bengaluru` are treated as the same place; delivery PIN coverage is never used as a farm location.
- Price comparison supports offer sorting (`price_asc`, `price_desc`, `farmer`, `delivery_time`) plus farmer/location filters.
- Cart stores the exact offer (`productId` = offer id) and revalidates price/stock through `GET /api/products/:id` before adding.
- Same product from two farmers works end to end because each offer is a distinct product id.

## 2. Verification

- Backend suite: 323/323 passing with `NODE_ENV=test` and `M3_TEST_SECURITY_BYPASS=true`.
- Frontend suite: 91/91 passing.
- Demo seed verified: 11 demo farmers, 120 offers, 10 popular products with 5 offers.
- API verified: `/api/marketplace/price-comparison?q=Mango` returns 5 demo offers for Alphonso/Kesar Mango.

## 3. Limitations

- Demo data is local-only under `backend/data/m13-demo`; do not copy to production.
- No real customer data is included; M13 database was not copied.