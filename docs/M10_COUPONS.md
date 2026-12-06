# M10 coupons and discounts

Migration 33 adds coupon configuration, restrictions, redemption reservations, and order discount evidence. It is additive and runs in the existing transactional startup migration. If any migration statement fails, the transaction rolls back. The migration is forward-only: there is no destructive downgrade. To revert an installation, stop the application and restore a verified pre-migration database backup; do not delete coupon or order rows manually.

## Rules and amounts

- One coupon can be applied to an order; discounts do not stack.
- Codes are trimmed, uppercased, and looked up case-insensitively.
- Percentage values are integer hundredths of a percent (`1250` means 12.50%). The percentage calculation floors to the nearest minor unit. Fixed discounts and every subtotal, allocation, and payable value use integer paise.
- The minimum is checked against the eligible subtotal. An optional maximum discount caps the result, and the discount never exceeds that eligible subtotal.
- Eligibility restrictions combine: farmer, product, and directly assigned product category. A category restriction does not implicitly include descendant categories. Other lines remain at their original price.
- Active reservations count against global and per-customer limits. The default per-customer limit is one; a null global or per-customer limit is unlimited.
- A discount that would reduce the order to zero is rejected because the existing payment lifecycle requires a positive captured amount.
- Coupon validation is a preview only. Checkout re-reads current server prices and coupon state inside its inventory transaction, then atomically creates the order and reserves the redemption. Client-supplied prices or discount amounts are rejected.

## API

All management routes require the existing authenticated administrator authorization and its production MFA requirements.

| Method and path | Purpose |
|---|---|
| `GET /api/admin/coupons/options` | Return active approved farmers and active categories for the editor |
| `GET /api/admin/coupons?q=&status=` | List at most 200 coupons; status is `active`, `inactive`, `expired`, or `archived` |
| `POST /api/admin/coupons` | Create a coupon |
| `PATCH /api/admin/coupons/:id` | Edit an unarchived coupon |
| `POST /api/admin/coupons/:id/archive` | Deactivate and soft-archive a coupon |
| `POST /api/orders/coupons/validate` | Authenticated customer's non-reserving server quote |
| `POST /api/orders` | Revalidate and reserve a coupon with a new order; send `couponCode` to apply one |

Admin create/update fields are `code`, `discountType` (`percentage` or `fixed`), integer `value`, `minimumSubtotalMinor`, optional `maximumDiscountMinor`, nullable `maxRedemptions` and `maxRedemptionsPerUser`, nullable `farmerUserId`, timezone-qualified `startsAt` and `expiresAt`, boolean `active`, and optional arrays `productIds` and `categoryIds`. Unknown fields are rejected. Monetary fields are integer minor units, not decimal rupees. Validation accepts `code` and cart `items` (`productId`, `quantity`), and returns subtotal, eligible subtotal, discount, and payable amounts in minor units. Invalid coupon responses explain the eligibility failure without exposing other customers' usage or identity.

The order response and customer order history include `couponCode`, `discountMinor`, `subtotalMinor`, `payableMinor`, and per-line `lineDiscountMinor` values. Historical discount values are read from the immutable order snapshot, not recomputed from a coupon that may since have been edited or archived.

## Redemption and order lifecycle

Checkout uses SQLite `BEGIN IMMEDIATE` and inserts the order, immutable discount snapshot, and unique order redemption in the same transaction as the inventory reservation. The serialized transaction makes concurrent checkouts count earlier reservations before accepting another redemption. The checkout idempotency key includes the normalized coupon choice: an identical retry returns the original order; changing items, address, or coupon with that key is a conflict.

The reservation becomes `consumed` only when the existing verified successful-payment lifecycle consumes the inventory reservation. Unpaid customer cancellation, reservation expiry, and internal payment failure release it once. Duplicate lifecycle transitions are idempotent. A refund leaves the consumed redemption and the order's discount snapshot unchanged; coupon usage is not automatically restored. The payment lifecycle is an internal integration seam only. M10 adds no payment gateway, public payment callback, or claim of gateway readiness.

Migration 33 adds `coupons`, `coupon_products`, `coupon_categories`, and append-only `coupon_redemptions`; foreign keys, uniqueness constraints, indexes, and transition triggers protect their relationships. Orders gain integer financial snapshot columns and coupon reference/code/JSON snapshot fields. Database triggers prevent modifying the financial snapshot or changing/deleting a redemption after its single terminal transition.
