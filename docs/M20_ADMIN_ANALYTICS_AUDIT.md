# M20 — Admin Analytics & Audit

## Scope and architecture

M20 adds read-only analytics and exports under the existing Express/SQLite admin experience, plus an append-only administrative activity stream. It reuses the existing account roles, admin authentication/MFA mount, order lifecycle, payment refund ledger, product and farmer schemas, React dashboard, and Recharts dependency. Migration 40 adds one activity table and three lookup indexes; it does not rewrite existing customer, farmer, product, order, payment, refund, or M13 catalogue records.

Orders store their purchased line snapshots in `orders.items` as JSON; there is no `order_items` table. Refund values come only from `payment_refund_events`. Farmer analytics join snapshots to current product IDs to derive category/product/farmer attribution. No payment gateway or live payment behavior is added.

## Dashboard and metric definitions

The admin dashboard at `/dashboard` now includes customer and farmer totals, farmer application status counts, product availability/category inventory counts, products without eligible sales, orders by canonical lifecycle state, pending payment order value, eligible revenue, daily revenue/order/customer trends, category and best-selling product breakdowns, farmer performance, and recent administrative activity. Tables/charts display explicit empty states; the date filter uses UTC calendar dates, inclusive at both ends, and supports up to 366 days.

- **Placed INR order value** is the sum of INR order totals created in the selected range, including unpaid, legacy, or cancelled INR orders. It is not revenue. Total order counts and status counts remain across currencies.
- **Pending payment value** includes INR non-legacy `payment_status='pending'` orders whose canonical status is `pending payment`.
- **Eligible realized revenue** includes INR non-legacy orders with `payment_status='paid'` and a canonical status outside the repository's `EXCLUDED_ORDER_STATUSES` deny list. The current lifecycle deny list excludes cancelled/canceled, refunded, partially refunded, refund pending, payment failed, failed, and voided. Revenue is gross paid order total less the authoritative refund ledger amount, floored at zero per order. Monetary analytics and the sales CSV use the canonical `currencyMinorUnits('INR')` precision and exclude currencies not recognized by the current currency utility; no mixed-currency sum or conversion occurs. The overview separately reports the count of orders whose currency is unsupported by current monetary analytics. The orders CSV retains each row's currency alongside its unaggregated order value.
- **Revenue trend** is daily eligible net realized revenue. **Order trend/status** counts all orders in-range, without implying they were paid.
- **Category, product, and farmer line values** are derived from purchased line snapshots on eligible paid orders and represent pre-refund line value; the payment/refund schema does not provide reliable line-level refund allocation. UI labels identify these as line sales/value and the revenue definition remains order-level net of refunds.
- **Farmer performance** is limited to eligible INR sales and reports selected-period eligible order count/units plus current non-archived listing and available-listing counts. It uses grouped CTEs so listing joins do not multiply sales. Farm display names are shown; personal account details are not.
- **Repeat customers** counts distinct customer accounts with more than one eligible paid order in the selected period. It is an aggregate and exposes no customer identifiers.
- **Low-stock thresholds** are not displayed because the existing schema has no configured low-stock threshold. Sold-out and availability counts use the existing quantity/availability/approval/archive fields.
- **Products without eligible sales** are matched against current product IDs in eligible INR order lines for the selected range and capped at ten display rows. The report does not claim an item had no lifetime sales outside the selected window.

## API

All routes are mounted below `/api/admin/analytics`, require an authenticated administrator, and inherit the existing verified-email and admin MFA gate from the `/api/admin` application mount. Responses set `Cache-Control: no-store`.

| Endpoint | Query | Response |
| --- | --- | --- |
| `GET /summary` | Optional `from=YYYY-MM-DD`, `to=YYYY-MM-DD` (UTC, inclusive, max 366 days) | `range`, `overview`, `trends`, `categories`, `bestSellingProducts`, and `farmerPerformance` aggregates |
| `GET /audit` | Date range; optional `action`, `entityType`; `limit` 1–100 (default 25), `offset` 0–100000 | Safe metadata events, total and pagination fields |
| `GET /reports/sales.csv` | Date range | Daily INR sales totals, gross captured, ledger refunds, and net realized amount |
| `GET /reports/orders.csv` | Date range | Minimal order lifecycle/payment fields; no customer PII |
| `GET /reports/farmers.csv` | Date range | Farm display name, application status, current listings, and period eligible sales aggregates |
| `GET /reports/inventory.csv` | Date range accepted for consistent validation (inventory is a current snapshot) | Non-archived product inventory and approval state |
| `GET /reports/audit.csv` | Date range | Bounded safe audit activity |

Invalid dates, reversed ranges, oversized ranges, invalid audit filters, unknown report kinds and invalid pagination are rejected. CSV uses UTF-8 BOM, RFC-style quoting for commas/quotes/newlines/Unicode, spreadsheet formula neutralization for formula-leading cells, `nosniff`, attachment disposition, no-store, and a 5,000-row cap.

## Audit records

Migration 40 creates `admin_activity_events` with unique event IDs, actor user ID and admin role, action, entity type/ID, nullable correlation ID, JSON-safe metadata, and UTC-compatible timestamp. Indexes support newest-first listing, action filtering, and target lookup. Database triggers prevent update and delete.

Supported events include user role/status changes; farmer application reviews; product approval/rejection, availability, featuring/unfeaturing, inventory adjustments; category changes; coupon create/update/archive; admin order/fulfillment status changes; and admin image-rights decisions. Featured mutations and their audit inserts share a transaction. Image-rights decisions retain the dedicated `image_rights_events` history; a source trigger mirrors only successful `admin_reviewed` events into the unified stream, with only prior/final rights status in metadata. Licensing URLs, attribution strings, creator details, and other licensing data are not copied into audit metadata. No event is written for a failed or no-op featured mutation. Search, list, export, and other read-only actions are not audited. Failed mutations therefore do not claim success in the activity stream. Metadata is allowlisted by key shape and bounded; sensitive keys such as credentials, email, phone, address, request body, and tokens are removed. Audit list/export are read-only; normal application routes offer no event update/delete operation.

The unified stream records supported administrative activity from M20 onward; it is not a complete historical log. Earlier activity may remain in existing legacy tables such as `admin_audit_logs`, `product_moderation_history`, `image_rights_events`, `category_admin_events`, and order history. Absence from the unified stream does not demonstrate that no earlier action occurred. No historical event backfill is performed.

The current app does not generate a request correlation ID consistently, so `request_id` is nullable and remains empty unless a caller provides a server-trusted value to the helper. The implementation does not trust arbitrary client headers as correlation identifiers.

## Migration and security

Migration 40 is additive and transactional in the existing migration runner. It creates the audit table, the three indexes, immutability triggers, and source-event triggers. Startup runs an idempotent `CREATE TRIGGER IF NOT EXISTS` installer after migrations; this repairs missing source-mirroring triggers after a source-table rebuild removes them. It does not backfill rows, and recreating triggers does not duplicate existing events. Installation errors fail database startup instead of leaving the app running with an incomplete event stream. SQLite has no application-level reversible migration mechanism in this project; rollback would require an explicit future migration after exporting/retaining audit evidence.

SQLite connections created by the central database factory enable and verify `PRAGMA recursive_triggers=ON` before migrations and application use. The standalone `create_users.js` connection opts in as well. This protects append-only trigger behavior against `INSERT OR REPLACE` on these application-owned connections. The setting is connection-local: a privileged operator or separate client can open a connection with different settings or alter the database and is outside this guarantee.

Analytics SQL uses parameterized values and bounded queries. Date filters become half-open timestamp windows (`>= from 00:00:00`, `< day-after-to 00:00:00`) to avoid boundary omissions/double counts. JSON line data is expanded by SQLite `json_each` only after `json_valid` guards. Admin authorization is enforced server-side for every endpoint; frontend visibility is not an access control.

## Tests

`backend/test/m20-admin-analytics.test.js` covers unauthenticated/non-admin denial, date/range validation including the 366-day boundary, relative fixture dates, paid/cancelled/unpaid eligibility, unsupported currency exclusion, refund-ledger subtraction, farmer grouping without listing fan-out, featured and image-rights audit creation, failed mutation rollback, safe licensing metadata, trigger recreation/no duplicate source mirroring, application connection pragma and `INSERT OR REPLACE` protection, append-only triggers, protected CSV access and output, metadata privacy, and formula/Unicode CSV escaping. `frontend/test/m20AdminDashboard.test.js` renders the dashboard with an authenticated mocked API, verifies metric/chart/table content including `eligible_orders`, audit pagination loading and control state, stale response suppression, authenticated CSV download, retry/error, and empty states. Chart library rendering is isolated with a test-only Recharts stub; the production bundle uses the actual installed Recharts package. The browser suite adds admin/tenant authorization checks, featured/unfeatured audit visibility, a rendered audit workflow, relative date-range application, audit CSV download, and a 390px viewport check.

## Limitations

Product ownership/category are joined from current product rows rather than frozen product snapshots, so a later product transfer or category edit can alter historical attribution. Refunds are not allocated across order lines, so line-level category/product/farmer values are pre-refund values. Current order currency configuration and canonical minor-unit utility support INR only; other currency records are excluded from INR monetary metrics and counted as unsupported rather than converted. The legacy `/admin/stats` currency behavior (F-06) is explicitly deferred and unchanged. The dashboard is aggregate operational reporting, not a financial ledger or a substitute for payment reconciliation. Deployment and production operation are not claimed by this milestone.
