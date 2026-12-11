# M21 — Coupons & Promotions

M21 extends the existing M10 coupon system. It reuses migration 33, the existing coupon APIs, server-side checkout calculation, payment lifecycle, and M20 append-only audit stream. No parallel promotion store, payment gateway integration, or new database migration is introduced. The administrative coupon list now supports bounded pagination and a distinct scheduled status.

## Coupon types and eligibility

- A coupon has one unique normalized code and one discount: percentage (stored as integer hundredths of a percent, so `1250` means 12.50%) or a fixed amount in INR minor units (paise).
- Optional rules include a minimum eligible subtotal, a maximum percentage discount, start and expiry timestamps, active state, global redemption limit, and per-customer redemption limit. A missing global limit or an explicit `null` per-customer limit means unlimited; the default per-customer limit is one.
- A platform coupon can apply to all eligible farmers' products. A farmer-specific coupon is restricted to products whose owner ID, loaded from the database, matches the configured approved farmer. Product and category restrictions can further narrow eligibility. Restrictions combine with AND; category matching is against the product's assigned category only, without implicit descendants.
- For a mixed-farmer cart, only qualifying lines contribute to the minimum, percentage base, and discount. Products from unrelated farmers remain undiscounted. The customer cannot send trusted owner IDs or eligible line IDs.
- Only one coupon applies per order; discounts do not stack. The coupon amount cannot exceed the eligible subtotal. Free orders are rejected by the existing checkout policy.

## Calculation and allocation

All calculations use server-loaded current product prices and integer paise. A percentage discount is floored using integer arithmetic: `eligible subtotal × percentage hundredths / 10,000`. A fixed discount is capped at the eligible subtotal. The optional maximum discount is then applied, followed by the eligible-subtotal cap.

The resulting discount is allocated proportionally over eligible lines. Each line receives the floored share based on its line subtotal; any remaining paise are distributed in checkout item order, never beyond a line's value. The persisted order line snapshot records each line discount. This is deterministic for a given checkout request and ensures unrelated lines receive zero discount.

## Checkout and redemption lifecycle

`POST /api/orders/coupons/validate` is an authenticated preview. It returns useful rejection reasons such as an invalid or unknown code (`invalid_code` / `unknown_code`), an inactive coupon (`inactive`), a coupon that has not started yet (`not_started`; the admin list shows these as Scheduled), an expired coupon (`expired`), a reached usage limit (`limit_reached` / `customer_limit_reached`), a minimum that is not met (`minimum_not_met`), and no eligible items (`no_eligible_items`). Preview does not reserve usage. The frontend may apply or remove a preview; its amounts are display-only.

`POST /api/orders` accepts `couponCode` but rejects client-supplied totals or discount amounts. Within the existing `BEGIN IMMEDIATE` checkout transaction, the backend reloads the coupon, prices and ownership, checks limits and eligibility, reserves inventory, creates the pending unpaid order and its redemption reservation, and records the financial snapshot. If any step fails, the transaction rolls back both stock and coupon usage. The idempotency key includes coupon choice.

Reservations count against global and per-customer limits while the order is pending. The existing verified payment-success lifecycle consumes the reservation. Unpaid cancellation, reservation expiry, or verified internal payment failure releases it exactly once. Pending payment is not treated as purchase, revenue, or review eligibility. A later refund does not restore coupon capacity or rewrite the historical discount. No payment gateway or public payment-success callback is added in M21.

## Administrative API and access

All coupon administration remains under `/api/admin/coupons` and uses the existing authenticated-admin, verified-email and MFA application gates. Create, edit, active/inactive state changes, and archive are persisted transactionally with an M20 activity record. Audit metadata records only the coupon entity, discount type and active state where applicable; it excludes code, customer identity, credentials, and tokens.

| Endpoint | Behavior |
| --- | --- |
| `GET /api/admin/coupons/options` | Active approved farmers and active categories for the editor |
| `GET /api/admin/coupons?q=&status=&limit=&offset=` | Search/filter and page the admin list; `limit` is 1–200 (default 200), `offset` is 0–1,000,000 (default 0). Status includes active, scheduled, inactive, expired and archived. Response includes `pagination` metadata. |
| `POST /api/admin/coupons` | Create a coupon |
| `PATCH /api/admin/coupons/:id` | Edit an unarchived coupon, including activation/deactivation |
| `POST /api/admin/coupons/:id/archive` | Deactivate and soft-archive a coupon |
| `POST /api/orders/coupons/validate` | Preview a customer coupon against server-loaded cart data |
| `POST /api/orders` | Revalidate, reserve, and snapshot a coupon with checkout |

## Database and compatibility

Migration 33 already provides `coupons`, product/category restriction tables, append-only redemption state, order financial snapshots, foreign keys, uniqueness constraints, indexes, and validation/immutability triggers. M21 makes no schema changes. Existing routes and response fields remain; coupon list responses add `pagination`, and callers that omit paging parameters retain the prior maximum 200-row behavior. The frontend requests 25 rows at a time.

## Verification and limitations

Backend tests exercise migration upgrade/rollback, server-only pricing, percentage/fixed math, farmer-scoped mixed carts, usage limits under concurrent checkout, idempotency, payment/cancellation/expiry/refund transitions, and audit events. The admin UI paginates and exposes scheduled coupons; checkout displays preview savings and payable totals while the server independently revalidates.

The current catalogue and order currency implementation is INR-only. Product/category attribution uses current product ownership/category rows, while historical discount values use immutable order snapshots. Coupons cannot be stacked, free orders are unsupported, and a reserved unpaid order uses coupon capacity until it is cancelled, expires, or payment failure is recorded. These constraints follow the existing M10 order and payment lifecycle.
