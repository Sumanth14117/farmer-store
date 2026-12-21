# PostgreSQL Trigger Conversion Backlog (Milestone 2)

This backlog preserves the complete source inventory of **90 SQLite triggers** across 33 tables.
Milestone 2 deliberately creates **zero application triggers** in PostgreSQL; the triggers below are
milestone 3 implementation work. Machine-readable source details (including full SQL) are in
`backend/postgres/trigger-inventory.json`.

Generated from SQLite sqlite_master trigger inventory at source migrations 1-46.

## Family summary

| Family | Trigger count |
|---|---:|
| `admin_fanout` | 7 |
| `attribution_validation` | 1 |
| `conditional_delete_protection` | 3 |
| `cross_table_guard` | 2 |
| `default_assignment` | 2 |
| `evidence_guard` | 7 |
| `financial_identity_guard` | 2 |
| `immutability_delete_guard` | 27 |
| `immutability_update_guard` | 28 |
| `no_replace_guard` | 9 |
| `transition_validation` | 2 |

## Cross-cutting conversion strategy

- Write PostgreSQL trigger functions in PL/pgSQL (`SECURITY INVOKER`, fixed `search_path`), one function per family or shared function with `TG_ARGV`; revoke public execute where appropriate.
- Map `RAISE(ABORT, message)` to explicit SQLSTATEs and stable structured error codes so existing route error handling can be ported deliberately; never silently ignore a guard.
- Rewrite SQLite-only functions (`json_object`, `json_extract`, `randomblob`, `hex`, `datetime('now', ...)`) to PostgreSQL JSONB/operators, `gen_random_uuid()`, `now()`/`clock_timestamp()` and interval arithmetic.
- For cross-table guards, add row locks (`SELECT ... FOR UPDATE`) or advisory locks keyed by natural identity; SQLite's single writer no longer serializes check-then-act.
- Add concurrency tests (two sessions, deterministic barrier, rollback) for every identity/evidence/transition/delete-protection trigger family; add trigger catalog parity tests asserting all 90 exist, are enabled and have fixed function security.
- Do not approximate trigger invariants with application-only checks or ad hoc CHECK constraints; use declarative constraints only where the backlog identifies an equivalent.

## Complete 90-trigger inventory and backlog

| # | Trigger | Table | Timing / Event | Family | Conversion strategy | Concurrency / parity tests | Declarative-constraint opportunity | SQL SHA-256 (prefix) |
|---:|---|---|---|---|---|---|---|---|
| 1 | `admin_activity_events_no_delete` | `admin_activity_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `2232cfb9c57c` |
| 2 | `admin_activity_events_no_update` | `admin_activity_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `b70624ff121b` |
| 3 | `admin_activity_from_category` | `category_admin_events` | AFTER INSERT | `admin_fanout` | Implement as AFTER INSERT PL/pgSQL writer function (SECURITY INVOKER, pinned search_path) that inserts into admin_activity_events; rewrite SQLite randomblob/hex event IDs with gen_random_uuid() or digest and json_object/json_extract with jsonb_build_object/operators. | Insert source rows concurrently; assert exactly one immutable admin activity witness per source row, rollback removes both rows, and admin reader sees only committed rows. | Keep fan-out in trigger/outbox transaction; admin_activity_events.event_id UNIQUE plus NOT NULL constraints remain the declarative integrity anchor. | `84fe97782468` |
| 4 | `admin_activity_from_farmer_review` | `admin_audit_logs` | AFTER INSERT | `admin_fanout` | Implement as AFTER INSERT PL/pgSQL writer function (SECURITY INVOKER, pinned search_path) that inserts into admin_activity_events; rewrite SQLite randomblob/hex event IDs with gen_random_uuid() or digest and json_object/json_extract with jsonb_build_object/operators. | Insert source rows concurrently; assert exactly one immutable admin activity witness per source row, rollback removes both rows, and admin reader sees only committed rows. | Keep fan-out in trigger/outbox transaction; admin_activity_events.event_id UNIQUE plus NOT NULL constraints remain the declarative integrity anchor. | `0131ca5e876d` |
| 5 | `admin_activity_from_image_rights` | `image_rights_events` | AFTER INSERT | `admin_fanout` | Implement as AFTER INSERT PL/pgSQL writer function (SECURITY INVOKER, pinned search_path) that inserts into admin_activity_events; rewrite SQLite randomblob/hex event IDs with gen_random_uuid() or digest and json_object/json_extract with jsonb_build_object/operators. | Insert source rows concurrently; assert exactly one immutable admin activity witness per source row, rollback removes both rows, and admin reader sees only committed rows. | Keep fan-out in trigger/outbox transaction; admin_activity_events.event_id UNIQUE plus NOT NULL constraints remain the declarative integrity anchor. | `ac0ec3707fab` |
| 6 | `admin_activity_from_inventory` | `legacy_inventory_events` | AFTER INSERT | `admin_fanout` | Implement as AFTER INSERT PL/pgSQL writer function (SECURITY INVOKER, pinned search_path) that inserts into admin_activity_events; rewrite SQLite randomblob/hex event IDs with gen_random_uuid() or digest and json_object/json_extract with jsonb_build_object/operators. | Insert source rows concurrently; assert exactly one immutable admin activity witness per source row, rollback removes both rows, and admin reader sees only committed rows. | Keep fan-out in trigger/outbox transaction; admin_activity_events.event_id UNIQUE plus NOT NULL constraints remain the declarative integrity anchor. | `c9b381c707e6` |
| 7 | `admin_activity_from_order_status` | `order_status_events` | AFTER INSERT | `admin_fanout` | Implement as AFTER INSERT PL/pgSQL writer function (SECURITY INVOKER, pinned search_path) that inserts into admin_activity_events; rewrite SQLite randomblob/hex event IDs with gen_random_uuid() or digest and json_object/json_extract with jsonb_build_object/operators. | Insert source rows concurrently; assert exactly one immutable admin activity witness per source row, rollback removes both rows, and admin reader sees only committed rows. | Keep fan-out in trigger/outbox transaction; admin_activity_events.event_id UNIQUE plus NOT NULL constraints remain the declarative integrity anchor. | `c6489801dfac` |
| 8 | `admin_activity_from_product_moderation` | `product_moderation_history` | AFTER INSERT | `admin_fanout` | Implement as AFTER INSERT PL/pgSQL writer function (SECURITY INVOKER, pinned search_path) that inserts into admin_activity_events; rewrite SQLite randomblob/hex event IDs with gen_random_uuid() or digest and json_object/json_extract with jsonb_build_object/operators. | Insert source rows concurrently; assert exactly one immutable admin activity witness per source row, rollback removes both rows, and admin reader sees only committed rows. | Keep fan-out in trigger/outbox transaction; admin_activity_events.event_id UNIQUE plus NOT NULL constraints remain the declarative integrity anchor. | `baa76b5dca33` |
| 9 | `admin_activity_from_user_audit` | `admin_audit_logs` | AFTER INSERT | `admin_fanout` | Implement as AFTER INSERT PL/pgSQL writer function (SECURITY INVOKER, pinned search_path) that inserts into admin_activity_events; rewrite SQLite randomblob/hex event IDs with gen_random_uuid() or digest and json_object/json_extract with jsonb_build_object/operators. | Insert source rows concurrently; assert exactly one immutable admin activity witness per source row, rollback removes both rows, and admin reader sees only committed rows. | Keep fan-out in trigger/outbox transaction; admin_activity_events.event_id UNIQUE plus NOT NULL constraints remain the declarative integrity anchor. | `5e4c6809ac00` |
| 10 | `category_admin_events_no_delete` | `category_admin_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `dcd61f418d3c` |
| 11 | `category_admin_events_no_update` | `category_admin_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `eba2f8eeb004` |
| 12 | `coupon_redemptions_no_delete` | `coupon_redemptions` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `a02f61d679f7` |
| 13 | `coupon_redemptions_validate_update` | `coupon_redemptions` | BEFORE UPDATE | `transition_validation` | Implement PL/pgSQL BEFORE INSERT/UPDATE state-machine validator preserving allowed transitions and immutable snapshot columns; raise mapped SQLSTATE for illegal transitions. | Concurrent updates from same old state to competing new states must allow exactly one terminal transition; stale/duplicate transition aborts and leaves state unchanged. | CHECK constraints already cover static state shape; transition rules need trigger or conditional UPDATE ... WHERE old_state predicates with rowCount checks. | `2dceb818413e` |
| 14 | `demo_image_attributions_product_match` | `demo_image_attributions` | BEFORE INSERT | `attribution_validation` | Implement BEFORE INSERT validation trigger, or replace with composite FK once product_images(product_image_id, product_id) uniqueness is added; map mismatch to validation SQLSTATE. | Insert mismatched product_image_id/product_id concurrently; assert rejection and no attribution row; matching insert succeeds. | Strong candidate for declarative composite FOREIGN KEY (product_image_id, product_id) referencing product_images(id, product_id) after adding the referenced UNIQUE constraint. | `f0bb5aea826d` |
| 15 | `farmer_application_events_no_delete` | `farmer_application_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `6344083de18f` |
| 16 | `farmer_application_events_no_update` | `farmer_application_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `733e227b4060` |
| 17 | `fulfillment_assignment_events_no_delete` | `order_fulfillment_assignment_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `f366fa8ab216` |
| 18 | `fulfillment_assignment_events_no_update` | `order_fulfillment_assignment_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `ed00f9e633e2` |
| 19 | `fulfillment_responsibility_default_insert` | `order_fulfillments` | AFTER INSERT | `default_assignment` | Implement BEFORE INSERT/UPDATE trigger function that assigns default responsibility fields from NEW; verify NULL/COALESCE semantics under READ COMMITTED. | Concurrent inserts/updates without explicit responsibility fields must yield valid defaulted ownership; explicit values are preserved; constraint checks remain satisfiable. | Consider column DEFAULT or generated columns where values depend only on NEW; cross-row defaulting remains trigger logic. | `bdaa7e065921` |
| 20 | `fulfillment_responsibility_default_update` | `order_fulfillments` | AFTER UPDATE | `default_assignment` | Implement BEFORE INSERT/UPDATE trigger function that assigns default responsibility fields from NEW; verify NULL/COALESCE semantics under READ COMMITTED. | Concurrent inserts/updates without explicit responsibility fields must yield valid defaulted ownership; explicit values are preserved; constraint checks remain satisfiable. | Consider column DEFAULT or generated columns where values depend only on NEW; cross-row defaulting remains trigger logic. | `3142716da961` |
| 21 | `fulfillment_responsibility_events_no_delete` | `order_fulfillment_responsibility_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `f3a9ce41d0ca` |
| 22 | `fulfillment_responsibility_events_no_update` | `order_fulfillment_responsibility_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `3273a354e619` |
| 23 | `image_rights_events_no_delete` | `image_rights_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `91171820915c` |
| 24 | `image_rights_events_no_update` | `image_rights_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `b217cde80e77` |
| 25 | `inventory_reconciliation_events_no_delete` | `inventory_reconciliation_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `f7fd44e94158` |
| 26 | `inventory_reconciliation_events_no_update` | `inventory_reconciliation_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `8050441da6c0` |
| 27 | `inventory_reconciliation_no_replace` | `inventory_reconciliation_events` | BEFORE INSERT | `no_replace_guard` | Implement BEFORE INSERT/UPDATE/DELETE replacement guard as PL/pgSQL trigger; preserve the source table's identity/immutability policy and map abort to conflict-style SQLSTATE. | Race INSERT/UPDATE/DELETE against same identity key across two sessions; assert only the permitted insert survives and duplicate replacement aborts cleanly. | Add/verify UNIQUE natural-identity constraints and FKs on ledgers; replacement guards remain trigger-enforced unless normalized to append-only tables. | `09fbc21a5add` |
| 28 | `legacy_inventory_events_no_delete` | `legacy_inventory_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `0caa45ece176` |
| 29 | `legacy_inventory_events_no_update` | `legacy_inventory_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `a23baee3def2` |
| 30 | `order_cancellation_events_no_delete` | `order_cancellation_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `0dff1b178740` |
| 31 | `order_cancellation_events_no_update` | `order_cancellation_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `01ee5a8d0dec` |
| 32 | `order_delivery_exception_events_no_delete` | `order_delivery_exception_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `d61b7735fa4d` |
| 33 | `order_delivery_exception_events_no_update` | `order_delivery_exception_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `063c3f42cb6c` |
| 34 | `order_delivery_quotes_no_delete` | `order_delivery_quotes` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `1d8385c4d765` |
| 35 | `order_delivery_quotes_no_update` | `order_delivery_quotes` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `14bfda3104dd` |
| 36 | `order_refund_request_events_no_delete` | `order_refund_request_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `94ff4cda9571` |
| 37 | `order_refund_request_events_no_update` | `order_refund_request_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `19b844e7be9b` |
| 38 | `order_status_events_no_delete` | `order_status_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `a43b6a55276a` |
| 39 | `order_status_events_no_update` | `order_status_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `0c322ad612da` |
| 40 | `orders_coupon_snapshot_no_update` | `orders` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `8f1a827c4fc9` |
| 41 | `orders_coupon_snapshot_validate_insert` | `orders` | BEFORE INSERT | `transition_validation` | Implement PL/pgSQL BEFORE INSERT/UPDATE state-machine validator preserving allowed transitions and immutable snapshot columns; raise mapped SQLSTATE for illegal transitions. | Concurrent updates from same old state to competing new states must allow exactly one terminal transition; stale/duplicate transition aborts and leaves state unchanged. | CHECK constraints already cover static state shape; transition rules need trigger or conditional UPDATE ... WHERE old_state predicates with rowCount checks. | `60dc38c4a211` |
| 42 | `orders_no_delete_with_unresolved_payment_event` | `orders` | BEFORE DELETE | `conditional_delete_protection` | Implement BEFORE DELETE PL/pgSQL guard that evaluates dependent orders/reservations/payment evidence with indexed queries and locks relevant rows; raise mapped conflict SQLSTATE when protected references exist. | Race dependent insert/reservation with delete of product/order; verify delete cannot pass while a concurrent transaction commits a blocking reference; test cleanup then successful delete. | Normalize JSON order-item references to an order_items table with RESTRICT FKs (or add FK/join table) so most protection becomes declarative; JSON predicates remain trigger checks until then. | `366eb3c316e0` |
| 43 | `payment_event_ingestions_evidence_guard` | `payment_event_ingestions` | AFTER INSERT | `evidence_guard` | Implement PL/pgSQL evidence writer/guard that inserts the immutable witness row into payment_evidence_guard inside the same transaction; convert SQLite datetime/now expressions to timestamptz and preserve one-of-seven CHECK. | Concurrent inserts must create exactly one witness per source event; duplicate witness or invalid one-of-seven attempts abort and roll back both source and witness; verify FK/lock behavior. | Keep payment_evidence_guard one-of-seven CHECK, unique witness columns, and FKs declarative; witness creation remains trigger logic until normalized into an explicit application outbox. | `3180bfb9307a` |
| 44 | `payment_event_ingestions_no_delete` | `payment_event_ingestions` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `bfab03152376` |
| 45 | `payment_event_ingestions_no_replace` | `payment_event_ingestions` | BEFORE INSERT | `no_replace_guard` | Implement BEFORE INSERT/UPDATE/DELETE replacement guard as PL/pgSQL trigger; preserve the source table's identity/immutability policy and map abort to conflict-style SQLSTATE. | Race INSERT/UPDATE/DELETE against same identity key across two sessions; assert only the permitted insert survives and duplicate replacement aborts cleanly. | Add/verify UNIQUE natural-identity constraints and FKs on ledgers; replacement guards remain trigger-enforced unless normalized to append-only tables. | `a88470012971` |
| 46 | `payment_event_ingestions_no_update` | `payment_event_ingestions` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `d94a9d333f66` |
| 47 | `payment_event_outcomes_no_replace` | `payment_event_processing_outcomes` | BEFORE INSERT | `no_replace_guard` | Implement BEFORE INSERT/UPDATE/DELETE replacement guard as PL/pgSQL trigger; preserve the source table's identity/immutability policy and map abort to conflict-style SQLSTATE. | Race INSERT/UPDATE/DELETE against same identity key across two sessions; assert only the permitted insert survives and duplicate replacement aborts cleanly. | Add/verify UNIQUE natural-identity constraints and FKs on ledgers; replacement guards remain trigger-enforced unless normalized to append-only tables. | `592acf7996b3` |
| 48 | `payment_event_processing_outcomes_evidence_guard` | `payment_event_processing_outcomes` | AFTER INSERT | `evidence_guard` | Implement PL/pgSQL evidence writer/guard that inserts the immutable witness row into payment_evidence_guard inside the same transaction; convert SQLite datetime/now expressions to timestamptz and preserve one-of-seven CHECK. | Concurrent inserts must create exactly one witness per source event; duplicate witness or invalid one-of-seven attempts abort and roll back both source and witness; verify FK/lock behavior. | Keep payment_evidence_guard one-of-seven CHECK, unique witness columns, and FKs declarative; witness creation remains trigger logic until normalized into an explicit application outbox. | `79c47311401c` |
| 49 | `payment_event_processing_outcomes_no_delete` | `payment_event_processing_outcomes` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `bf0ebe024d72` |
| 50 | `payment_event_processing_outcomes_no_update` | `payment_event_processing_outcomes` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `fa22e3d9b798` |
| 51 | `payment_events_evidence_guard` | `payment_events` | AFTER INSERT | `evidence_guard` | Implement PL/pgSQL evidence writer/guard that inserts the immutable witness row into payment_evidence_guard inside the same transaction; convert SQLite datetime/now expressions to timestamptz and preserve one-of-seven CHECK. | Concurrent inserts must create exactly one witness per source event; duplicate witness or invalid one-of-seven attempts abort and roll back both source and witness; verify FK/lock behavior. | Keep payment_evidence_guard one-of-seven CHECK, unique witness columns, and FKs declarative; witness creation remains trigger logic until normalized into an explicit application outbox. | `c8e4348eb014` |
| 52 | `payment_events_identity_guard` | `payment_events` | BEFORE INSERT | `financial_identity_guard` | Implement BEFORE INSERT PL/pgSQL guard with explicit cross-table checks AND a row lock (SELECT ... FOR UPDATE on payment_event_ingestions) or advisory lock keyed by normalized (provider, provider_event_id); preserve canonical lower/btrim normalization and RAISE errors. | Concurrent inserts of same (provider, provider_event_id) into payment_events and unmatched_payment_events must yield one accepted identity and deterministic duplicate/conflict outcomes; verify rollback and lock release. | UNIQUE(provider, provider_event_id) on payment_events and unmatched_payment_events (already modeled) plus UNIQUE(ingestion_id) partial indexes; cross-table exclusivity still needs serialization/FK normalization. | `0ff778964c07` |
| 53 | `payment_events_no_delete` | `payment_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `6dba52479070` |
| 54 | `payment_events_no_replace` | `payment_events` | BEFORE INSERT | `no_replace_guard` | Implement BEFORE INSERT/UPDATE/DELETE replacement guard as PL/pgSQL trigger; preserve the source table's identity/immutability policy and map abort to conflict-style SQLSTATE. | Race INSERT/UPDATE/DELETE against same identity key across two sessions; assert only the permitted insert survives and duplicate replacement aborts cleanly. | Add/verify UNIQUE natural-identity constraints and FKs on ledgers; replacement guards remain trigger-enforced unless normalized to append-only tables. | `de891393b235` |
| 55 | `payment_events_no_update` | `payment_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `9f0268de942f` |
| 56 | `payment_events_validate_insert` | `payment_events` | BEFORE INSERT | `cross_table_guard` | Implement PL/pgSQL trigger porting the exact source WHEN/SELECT checks, with row/advisory locks for cross-table predicates and explicit custom SQLSTATE mapping; retain source error code semantics. | Two-session race exercising the guarded predicate and a rollback/failure path; assert invariant holds and locks are released. | Prefer CHECK/UNIQUE/FK constraints where the predicate is row-local; add normalization/FK only if independent evidence supports schema change. | `cd12444819ae` |
| 57 | `payment_evidence_guard_no_delete` | `payment_evidence_guard` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `f2eaee9f7aab` |
| 58 | `payment_evidence_guard_no_replace` | `payment_evidence_guard` | BEFORE INSERT | `no_replace_guard` | Implement BEFORE INSERT/UPDATE/DELETE replacement guard as PL/pgSQL trigger; preserve the source table's identity/immutability policy and map abort to conflict-style SQLSTATE. | Race INSERT/UPDATE/DELETE against same identity key across two sessions; assert only the permitted insert survives and duplicate replacement aborts cleanly. | Add/verify UNIQUE natural-identity constraints and FKs on ledgers; replacement guards remain trigger-enforced unless normalized to append-only tables. | `f3e9b2e88705` |
| 59 | `payment_evidence_guard_no_update` | `payment_evidence_guard` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `ba531bcbbb04` |
| 60 | `payment_intents_no_replace` | `payment_provider_intents` | BEFORE INSERT | `no_replace_guard` | Implement BEFORE INSERT/UPDATE/DELETE replacement guard as PL/pgSQL trigger; preserve the source table's identity/immutability policy and map abort to conflict-style SQLSTATE. | Race INSERT/UPDATE/DELETE against same identity key across two sessions; assert only the permitted insert survives and duplicate replacement aborts cleanly. | Add/verify UNIQUE natural-identity constraints and FKs on ledgers; replacement guards remain trigger-enforced unless normalized to append-only tables. | `7bb09416ec69` |
| 61 | `payment_provider_intents_evidence_guard` | `payment_provider_intents` | AFTER INSERT | `evidence_guard` | Implement PL/pgSQL evidence writer/guard that inserts the immutable witness row into payment_evidence_guard inside the same transaction; convert SQLite datetime/now expressions to timestamptz and preserve one-of-seven CHECK. | Concurrent inserts must create exactly one witness per source event; duplicate witness or invalid one-of-seven attempts abort and roll back both source and witness; verify FK/lock behavior. | Keep payment_evidence_guard one-of-seven CHECK, unique witness columns, and FKs declarative; witness creation remains trigger logic until normalized into an explicit application outbox. | `d021acd0cd1f` |
| 62 | `payment_provider_intents_no_delete` | `payment_provider_intents` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `efd809e3b397` |
| 63 | `payment_provider_intents_no_update` | `payment_provider_intents` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `087ccc24cc02` |
| 64 | `payment_reconciliations_evidence_guard` | `payment_reconciliations` | AFTER INSERT | `evidence_guard` | Implement PL/pgSQL evidence writer/guard that inserts the immutable witness row into payment_evidence_guard inside the same transaction; convert SQLite datetime/now expressions to timestamptz and preserve one-of-seven CHECK. | Concurrent inserts must create exactly one witness per source event; duplicate witness or invalid one-of-seven attempts abort and roll back both source and witness; verify FK/lock behavior. | Keep payment_evidence_guard one-of-seven CHECK, unique witness columns, and FKs declarative; witness creation remains trigger logic until normalized into an explicit application outbox. | `43dc4b975bce` |
| 65 | `payment_reconciliations_no_delete` | `payment_reconciliations` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `af80ebbdcb85` |
| 66 | `payment_reconciliations_no_replace` | `payment_reconciliations` | BEFORE INSERT | `no_replace_guard` | Implement BEFORE INSERT/UPDATE/DELETE replacement guard as PL/pgSQL trigger; preserve the source table's identity/immutability policy and map abort to conflict-style SQLSTATE. | Race INSERT/UPDATE/DELETE against same identity key across two sessions; assert only the permitted insert survives and duplicate replacement aborts cleanly. | Add/verify UNIQUE natural-identity constraints and FKs on ledgers; replacement guards remain trigger-enforced unless normalized to append-only tables. | `5a514c350a2d` |
| 67 | `payment_reconciliations_no_update` | `payment_reconciliations` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `72662c3d00a3` |
| 68 | `payment_refund_events_evidence_guard` | `payment_refund_events` | AFTER INSERT | `evidence_guard` | Implement PL/pgSQL evidence writer/guard that inserts the immutable witness row into payment_evidence_guard inside the same transaction; convert SQLite datetime/now expressions to timestamptz and preserve one-of-seven CHECK. | Concurrent inserts must create exactly one witness per source event; duplicate witness or invalid one-of-seven attempts abort and roll back both source and witness; verify FK/lock behavior. | Keep payment_evidence_guard one-of-seven CHECK, unique witness columns, and FKs declarative; witness creation remains trigger logic until normalized into an explicit application outbox. | `b75dc6e3ed9b` |
| 69 | `payment_refund_events_no_delete` | `payment_refund_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `bbbff9c7d227` |
| 70 | `payment_refund_events_no_update` | `payment_refund_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `1312d156f0fd` |
| 71 | `payment_refunds_no_replace` | `payment_refund_events` | BEFORE INSERT | `no_replace_guard` | Implement BEFORE INSERT/UPDATE/DELETE replacement guard as PL/pgSQL trigger; preserve the source table's identity/immutability policy and map abort to conflict-style SQLSTATE. | Race INSERT/UPDATE/DELETE against same identity key across two sessions; assert only the permitted insert survives and duplicate replacement aborts cleanly. | Add/verify UNIQUE natural-identity constraints and FKs on ledgers; replacement guards remain trigger-enforced unless normalized to append-only tables. | `7072253432fa` |
| 72 | `product_content_submissions_no_delete` | `product_content_submissions` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `8042d40fe809` |
| 73 | `product_content_submissions_no_update` | `product_content_submissions` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `74e9c732dbf1` |
| 74 | `product_image_order_events_no_delete` | `product_image_order_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `d4627a76d3bd` |
| 75 | `product_image_order_events_no_update` | `product_image_order_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `2221cc8e5c7d` |
| 76 | `product_moderation_no_delete` | `product_moderation_history` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `30cfcaef8508` |
| 77 | `product_moderation_no_update` | `product_moderation_history` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `3c798833e8a5` |
| 78 | `product_submission_events_no_delete` | `product_submission_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `76edfee10c22` |
| 79 | `product_submission_events_no_update` | `product_submission_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `ddb0744f143e` |
| 80 | `products_no_delete_with_active_reservation` | `products` | BEFORE DELETE | `conditional_delete_protection` | Implement BEFORE DELETE PL/pgSQL guard that evaluates dependent orders/reservations/payment evidence with indexed queries and locks relevant rows; raise mapped conflict SQLSTATE when protected references exist. | Race dependent insert/reservation with delete of product/order; verify delete cannot pass while a concurrent transaction commits a blocking reference; test cleanup then successful delete. | Normalize JSON order-item references to an order_items table with RESTRICT FKs (or add FK/join table) so most protection becomes declarative; JSON predicates remain trigger checks until then. | `1dc17108efca` |
| 81 | `products_no_delete_with_order_reference` | `products` | BEFORE DELETE | `conditional_delete_protection` | Implement BEFORE DELETE PL/pgSQL guard that evaluates dependent orders/reservations/payment evidence with indexed queries and locks relevant rows; raise mapped conflict SQLSTATE when protected references exist. | Race dependent insert/reservation with delete of product/order; verify delete cannot pass while a concurrent transaction commits a blocking reference; test cleanup then successful delete. | Normalize JSON order-item references to an order_items table with RESTRICT FKs (or add FK/join table) so most protection becomes declarative; JSON predicates remain trigger checks until then. | `98472f9c1036` |
| 82 | `security_events_no_delete` | `security_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `2e7dfa66219c` |
| 83 | `security_events_no_update` | `security_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `1d678aa12a6c` |
| 84 | `unmatched_payment_events_evidence_guard` | `unmatched_payment_events` | AFTER INSERT | `evidence_guard` | Implement PL/pgSQL evidence writer/guard that inserts the immutable witness row into payment_evidence_guard inside the same transaction; convert SQLite datetime/now expressions to timestamptz and preserve one-of-seven CHECK. | Concurrent inserts must create exactly one witness per source event; duplicate witness or invalid one-of-seven attempts abort and roll back both source and witness; verify FK/lock behavior. | Keep payment_evidence_guard one-of-seven CHECK, unique witness columns, and FKs declarative; witness creation remains trigger logic until normalized into an explicit application outbox. | `b006fc9b4466` |
| 85 | `unmatched_payment_events_identity_guard` | `unmatched_payment_events` | BEFORE INSERT | `financial_identity_guard` | Implement BEFORE INSERT PL/pgSQL guard with explicit cross-table checks AND a row lock (SELECT ... FOR UPDATE on payment_event_ingestions) or advisory lock keyed by normalized (provider, provider_event_id); preserve canonical lower/btrim normalization and RAISE errors. | Concurrent inserts of same (provider, provider_event_id) into payment_events and unmatched_payment_events must yield one accepted identity and deterministic duplicate/conflict outcomes; verify rollback and lock release. | UNIQUE(provider, provider_event_id) on payment_events and unmatched_payment_events (already modeled) plus UNIQUE(ingestion_id) partial indexes; cross-table exclusivity still needs serialization/FK normalization. | `113ce98f3d69` |
| 86 | `unmatched_payment_events_no_delete` | `unmatched_payment_events` | BEFORE DELETE | `immutability_delete_guard` | Implement BEFORE DELETE trigger function raising a mapped custom SQLSTATE; keep unconditional and conditional WHEN forms separate from ordinary FKs so delete errors remain distinguishable. | Attempt delete while dependent rows exist or are inserted concurrently; assert guard aborts delete and rollback preserves row; test cascade paths do not bypass guard. | Prefer foreign keys for referential actions; immutability itself requires trigger or role-level privilege revocation (no DELETE grant). | `8ae73eaa61c8` |
| 87 | `unmatched_payment_events_no_replace` | `unmatched_payment_events` | BEFORE INSERT | `no_replace_guard` | Implement BEFORE INSERT/UPDATE/DELETE replacement guard as PL/pgSQL trigger; preserve the source table's identity/immutability policy and map abort to conflict-style SQLSTATE. | Race INSERT/UPDATE/DELETE against same identity key across two sessions; assert only the permitted insert survives and duplicate replacement aborts cleanly. | Add/verify UNIQUE natural-identity constraints and FKs on ledgers; replacement guards remain trigger-enforced unless normalized to append-only tables. | `5b4f8ce2738b` |
| 88 | `unmatched_payment_events_no_update` | `unmatched_payment_events` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `0a1be7d47772` |
| 89 | `unmatched_payment_events_validate_insert` | `unmatched_payment_events` | BEFORE INSERT | `cross_table_guard` | Implement PL/pgSQL trigger porting the exact source WHEN/SELECT checks, with row/advisory locks for cross-table predicates and explicit custom SQLSTATE mapping; retain source error code semantics. | Two-session race exercising the guarded predicate and a rollback/failure path; assert invariant holds and locks are released. | Prefer CHECK/UNIQUE/FK constraints where the predicate is row-local; add normalization/FK only if independent evidence supports schema change. | `3f0a93975f21` |
| 90 | `user_notifications_read_only` | `user_notifications` | BEFORE UPDATE | `immutability_update_guard` | Implement BEFORE UPDATE trigger function raising a mapped custom SQLSTATE (or return NEW for explicitly allowed transitions where source WHEN permits them); preserve WHEN predicates and exact allow-listed columns. | Attempt concurrent UPDATE/DELETE against immutable rows; assert every disallowed update aborts and allowed transition (if any) commits atomically; verify rollback leaves original row. | No declarative equivalent for immutability; pair trigger with least-privilege runtime role lacking UPDATE/DELETE grants on append-only tables after roles milestone. | `d93e4d9ad92d` |

## Complete source SQL appendix (90 triggers)

### 1. `admin_activity_events_no_delete` on `admin_activity_events` (BEFORE DELETE)

```sql
CREATE TRIGGER admin_activity_events_no_delete
        BEFORE DELETE ON admin_activity_events BEGIN SELECT RAISE(ABORT,'admin activity events are immutable'); END
```

### 2. `admin_activity_events_no_update` on `admin_activity_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER admin_activity_events_no_update
        BEFORE UPDATE ON admin_activity_events BEGIN SELECT RAISE(ABORT,'admin activity events are immutable'); END
```

### 3. `admin_activity_from_category` on `category_admin_events` (AFTER INSERT)

```sql
CREATE TRIGGER admin_activity_from_category
        AFTER INSERT ON category_admin_events BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),NEW.admin_id,'admin','category.'||NEW.action,
            'category',CAST(NEW.category_id AS TEXT),json_object('event_id',NEW.id));
        END
```

### 4. `admin_activity_from_farmer_review` on `admin_audit_logs` (AFTER INSERT)

```sql
CREATE TRIGGER admin_activity_from_farmer_review
        AFTER INSERT ON admin_audit_logs WHEN NEW.action LIKE 'farmer_application_%' BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),NEW.admin_user_id,'admin',
            'farmer.application_reviewed','user',CAST(NEW.target_user_id AS TEXT),json_object('action',NEW.action,'from_status',NEW.old_value,'to_status',NEW.new_value));
        END
```

### 5. `admin_activity_from_image_rights` on `image_rights_events` (AFTER INSERT)

```sql
CREATE TRIGGER admin_activity_from_image_rights
        AFTER INSERT ON image_rights_events WHEN NEW.action='admin_reviewed' BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          SELECT lower(hex(randomblob(16))),NEW.actor_user_id,'admin','image.rights_decision','product_image',
            CAST(NEW.product_image_id AS TEXT),json_object('from_status',json_extract(NEW.before_json,'$.rights_status'),
              'to_status',json_extract(NEW.after_json,'$.rights_status'))
          WHERE EXISTS(SELECT 1 FROM users WHERE id=NEW.actor_user_id AND role='admin');
        END
```

### 6. `admin_activity_from_inventory` on `legacy_inventory_events` (AFTER INSERT)

```sql
CREATE TRIGGER admin_activity_from_inventory
        AFTER INSERT ON legacy_inventory_events BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),NEW.admin_user_id,'admin','product.inventory_changed',
            'product',CAST(NEW.product_id AS TEXT),json_object('from_quantity',NEW.previous_quantity,'to_quantity',NEW.new_quantity));
        END
```

### 7. `admin_activity_from_order_status` on `order_status_events` (AFTER INSERT)

```sql
CREATE TRIGGER admin_activity_from_order_status
        AFTER INSERT ON order_status_events WHEN NEW.actor_role='admin' AND NEW.actor_user_id IS NOT NULL BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),COALESCE(NEW.actor_user_id,0),'admin',
            CASE WHEN NEW.fulfillment_id IS NULL THEN 'order.status_changed' ELSE 'order.fulfillment_status_changed' END,
            CASE WHEN NEW.fulfillment_id IS NULL THEN 'order' ELSE 'fulfillment' END,
            CAST(COALESCE(NEW.fulfillment_id,NEW.order_id) AS TEXT),
            json_object('from_status',NEW.from_status,'to_status',NEW.to_status,'event_type',NEW.event_type,'order_id',NEW.order_id));
        END
```

### 8. `admin_activity_from_product_moderation` on `product_moderation_history` (AFTER INSERT)

```sql
CREATE TRIGGER admin_activity_from_product_moderation
        AFTER INSERT ON product_moderation_history BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),NEW.admin_id,'admin',
            CASE NEW.new_status WHEN 'approved' THEN 'product.approved' WHEN 'rejected' THEN 'product.rejected' ELSE 'product.moderation_changed' END,
            'product',CAST(NEW.product_id AS TEXT),json_object('from_status',NEW.previous_status,'to_status',NEW.new_status));
        END
```

### 9. `admin_activity_from_user_audit` on `admin_audit_logs` (AFTER INSERT)

```sql
CREATE TRIGGER admin_activity_from_user_audit
        AFTER INSERT ON admin_audit_logs WHEN NEW.action IN ('role_change','status_change') BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),NEW.admin_user_id,'admin',
            CASE NEW.action WHEN 'role_change' THEN 'user.role_changed' ELSE 'user.status_changed' END,
            'user',CAST(NEW.target_user_id AS TEXT),json_object('from_value',NEW.old_value,'to_value',NEW.new_value));
        END
```

### 10. `category_admin_events_no_delete` on `category_admin_events` (BEFORE DELETE)

```sql
CREATE TRIGGER category_admin_events_no_delete
        BEFORE DELETE ON category_admin_events BEGIN SELECT RAISE(ABORT, 'category history is immutable'); END
```

### 11. `category_admin_events_no_update` on `category_admin_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER category_admin_events_no_update
        BEFORE UPDATE ON category_admin_events BEGIN SELECT RAISE(ABORT, 'category history is immutable'); END
```

### 12. `coupon_redemptions_no_delete` on `coupon_redemptions` (BEFORE DELETE)

```sql
CREATE TRIGGER coupon_redemptions_no_delete
        BEFORE DELETE ON coupon_redemptions
        BEGIN SELECT RAISE(ABORT, 'coupon redemption history is immutable'); END
```

### 13. `coupon_redemptions_validate_update` on `coupon_redemptions` (BEFORE UPDATE)

```sql
CREATE TRIGGER coupon_redemptions_validate_update
        BEFORE UPDATE ON coupon_redemptions
        WHEN NEW.id != OLD.id OR NEW.coupon_id != OLD.coupon_id OR NEW.order_id != OLD.order_id
          OR NEW.customer_user_id != OLD.customer_user_id OR NEW.reserved_at != OLD.reserved_at
          OR NOT (OLD.status='reserved' AND NEW.status IN ('consumed','released'))
        BEGIN SELECT RAISE(ABORT, 'coupon redemption is immutable except for its single terminal transition'); END
```

### 14. `demo_image_attributions_product_match` on `demo_image_attributions` (BEFORE INSERT)

```sql
CREATE TRIGGER demo_image_attributions_product_match
        BEFORE INSERT ON demo_image_attributions
        WHEN NOT EXISTS (SELECT 1 FROM product_images WHERE id=NEW.product_image_id AND product_id=NEW.product_id)
        BEGIN SELECT RAISE(ABORT, 'demo image attribution must match its product image'); END
```

### 15. `farmer_application_events_no_delete` on `farmer_application_events` (BEFORE DELETE)

```sql
CREATE TRIGGER farmer_application_events_no_delete
        BEFORE DELETE ON farmer_application_events BEGIN
          SELECT RAISE(ABORT, 'farmer application history is immutable');
        END
```

### 16. `farmer_application_events_no_update` on `farmer_application_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER farmer_application_events_no_update
        BEFORE UPDATE ON farmer_application_events BEGIN
          SELECT RAISE(ABORT, 'farmer application history is immutable');
        END
```

### 17. `fulfillment_assignment_events_no_delete` on `order_fulfillment_assignment_events` (BEFORE DELETE)

```sql
CREATE TRIGGER fulfillment_assignment_events_no_delete
        BEFORE DELETE ON order_fulfillment_assignment_events BEGIN SELECT RAISE(ABORT,'fulfillment assignment history is immutable'); END
```

### 18. `fulfillment_assignment_events_no_update` on `order_fulfillment_assignment_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER fulfillment_assignment_events_no_update
        BEFORE UPDATE ON order_fulfillment_assignment_events BEGIN SELECT RAISE(ABORT,'fulfillment assignment history is immutable'); END
```

### 19. `fulfillment_responsibility_default_insert` on `order_fulfillments` (AFTER INSERT)

```sql
CREATE TRIGGER fulfillment_responsibility_default_insert
        AFTER INSERT ON order_fulfillments
        WHEN NEW.responsible_farmer_user_id IS NULL AND NEW.farmer_user_id IS NOT NULL
        BEGIN UPDATE order_fulfillments SET responsible_farmer_user_id=NEW.farmer_user_id WHERE id=NEW.id; END
```

### 20. `fulfillment_responsibility_default_update` on `order_fulfillments` (AFTER UPDATE)

```sql
CREATE TRIGGER fulfillment_responsibility_default_update
        AFTER UPDATE OF farmer_user_id ON order_fulfillments
        WHEN NEW.responsible_farmer_user_id IS NULL AND NEW.farmer_user_id IS NOT NULL
        BEGIN UPDATE order_fulfillments SET responsible_farmer_user_id=NEW.farmer_user_id WHERE id=NEW.id; END
```

### 21. `fulfillment_responsibility_events_no_delete` on `order_fulfillment_responsibility_events` (BEFORE DELETE)

```sql
CREATE TRIGGER fulfillment_responsibility_events_no_delete
        BEFORE DELETE ON order_fulfillment_responsibility_events BEGIN SELECT RAISE(ABORT,'fulfillment responsibility history is immutable'); END
```

### 22. `fulfillment_responsibility_events_no_update` on `order_fulfillment_responsibility_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER fulfillment_responsibility_events_no_update
        BEFORE UPDATE ON order_fulfillment_responsibility_events BEGIN SELECT RAISE(ABORT,'fulfillment responsibility history is immutable'); END
```

### 23. `image_rights_events_no_delete` on `image_rights_events` (BEFORE DELETE)

```sql
CREATE TRIGGER image_rights_events_no_delete
        BEFORE DELETE ON image_rights_events BEGIN SELECT RAISE(ABORT, 'image rights history is immutable'); END
```

### 24. `image_rights_events_no_update` on `image_rights_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER image_rights_events_no_update
        BEFORE UPDATE ON image_rights_events BEGIN SELECT RAISE(ABORT, 'image rights history is immutable'); END
```

### 25. `inventory_reconciliation_events_no_delete` on `inventory_reconciliation_events` (BEFORE DELETE)

```sql
CREATE TRIGGER inventory_reconciliation_events_no_delete
          BEFORE DELETE ON inventory_reconciliation_events BEGIN SELECT RAISE(ABORT, 'inventory reconciliation history is append-only: DELETE is not allowed'); END
```

### 26. `inventory_reconciliation_events_no_update` on `inventory_reconciliation_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER inventory_reconciliation_events_no_update
          BEFORE UPDATE ON inventory_reconciliation_events BEGIN SELECT RAISE(ABORT, 'inventory reconciliation history is append-only: UPDATE is not allowed'); END
```

### 27. `inventory_reconciliation_no_replace` on `inventory_reconciliation_events` (BEFORE INSERT)

```sql
CREATE TRIGGER inventory_reconciliation_no_replace
        BEFORE INSERT ON inventory_reconciliation_events
        WHEN EXISTS(SELECT 1 FROM inventory_reconciliation_events WHERE id=NEW.id)
        BEGIN SELECT RAISE(ABORT,'inventory reconciliation identity is immutable'); END
```

### 28. `legacy_inventory_events_no_delete` on `legacy_inventory_events` (BEFORE DELETE)

```sql
CREATE TRIGGER legacy_inventory_events_no_delete BEFORE DELETE ON legacy_inventory_events BEGIN SELECT RAISE(ABORT, 'legacy inventory history is immutable'); END
```

### 29. `legacy_inventory_events_no_update` on `legacy_inventory_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER legacy_inventory_events_no_update BEFORE UPDATE ON legacy_inventory_events BEGIN SELECT RAISE(ABORT, 'legacy inventory history is immutable'); END
```

### 30. `order_cancellation_events_no_delete` on `order_cancellation_events` (BEFORE DELETE)

```sql
CREATE TRIGGER order_cancellation_events_no_delete
        BEFORE DELETE ON order_cancellation_events BEGIN SELECT RAISE(ABORT,'cancellation events are append-only'); END
```

### 31. `order_cancellation_events_no_update` on `order_cancellation_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER order_cancellation_events_no_update
        BEFORE UPDATE ON order_cancellation_events BEGIN SELECT RAISE(ABORT,'cancellation events are append-only'); END
```

### 32. `order_delivery_exception_events_no_delete` on `order_delivery_exception_events` (BEFORE DELETE)

```sql
CREATE TRIGGER order_delivery_exception_events_no_delete
        BEFORE DELETE ON order_delivery_exception_events BEGIN SELECT RAISE(ABORT,'delivery exception history is append-only'); END
```

### 33. `order_delivery_exception_events_no_update` on `order_delivery_exception_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER order_delivery_exception_events_no_update
        BEFORE UPDATE ON order_delivery_exception_events BEGIN SELECT RAISE(ABORT,'delivery exception history is append-only'); END
```

### 34. `order_delivery_quotes_no_delete` on `order_delivery_quotes` (BEFORE DELETE)

```sql
CREATE TRIGGER order_delivery_quotes_no_delete
        BEFORE DELETE ON order_delivery_quotes BEGIN SELECT RAISE(ABORT,'delivery quote snapshots are immutable'); END
```

### 35. `order_delivery_quotes_no_update` on `order_delivery_quotes` (BEFORE UPDATE)

```sql
CREATE TRIGGER order_delivery_quotes_no_update
        BEFORE UPDATE ON order_delivery_quotes BEGIN SELECT RAISE(ABORT,'delivery quote snapshots are immutable'); END
```

### 36. `order_refund_request_events_no_delete` on `order_refund_request_events` (BEFORE DELETE)

```sql
CREATE TRIGGER order_refund_request_events_no_delete
        BEFORE DELETE ON order_refund_request_events BEGIN SELECT RAISE(ABORT,'refund request events are append-only'); END
```

### 37. `order_refund_request_events_no_update` on `order_refund_request_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER order_refund_request_events_no_update
        BEFORE UPDATE ON order_refund_request_events BEGIN SELECT RAISE(ABORT,'refund request events are append-only'); END
```

### 38. `order_status_events_no_delete` on `order_status_events` (BEFORE DELETE)

```sql
CREATE TRIGGER order_status_events_no_delete
        BEFORE DELETE ON order_status_events BEGIN SELECT RAISE(ABORT,'order status events are append-only'); END
```

### 39. `order_status_events_no_update` on `order_status_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER order_status_events_no_update
        BEFORE UPDATE ON order_status_events BEGIN SELECT RAISE(ABORT,'order status events are append-only'); END
```

### 40. `orders_coupon_snapshot_no_update` on `orders` (BEFORE UPDATE)

```sql
CREATE TRIGGER orders_coupon_snapshot_no_update
        BEFORE UPDATE OF total,subtotal_minor,discount_minor,payable_minor,coupon_id,coupon_code_snapshot,coupon_snapshot_json ON orders
        WHEN (OLD.coupon_id IS NOT NULL AND CAST(ROUND(NEW.total*100) AS INTEGER) != OLD.payable_minor)
          OR NEW.subtotal_minor != OLD.subtotal_minor OR NEW.discount_minor != OLD.discount_minor
          OR NEW.payable_minor != OLD.payable_minor
          OR COALESCE(NEW.coupon_id,0) != COALESCE(OLD.coupon_id,0)
          OR COALESCE(NEW.coupon_code_snapshot,'') != COALESCE(OLD.coupon_code_snapshot,'')
          OR COALESCE(NEW.coupon_snapshot_json,'') != COALESCE(OLD.coupon_snapshot_json,'')
        BEGIN SELECT RAISE(ABORT, 'order coupon financial snapshot is immutable'); END
```

### 41. `orders_coupon_snapshot_validate_insert` on `orders` (BEFORE INSERT)

```sql
CREATE TRIGGER orders_coupon_snapshot_validate_insert
        BEFORE INSERT ON orders
        WHEN (NEW.coupon_id IS NULL AND (NEW.discount_minor != 0 OR NEW.coupon_code_snapshot IS NOT NULL OR NEW.coupon_snapshot_json IS NOT NULL))
          OR (NEW.coupon_id IS NOT NULL AND (NEW.discount_minor <= 0 OR NEW.subtotal_minor <= NEW.discount_minor
            OR NEW.payable_minor != NEW.subtotal_minor - NEW.discount_minor
            OR NEW.coupon_code_snapshot IS NULL OR NEW.coupon_snapshot_json IS NULL
            OR CAST(ROUND(NEW.total*100) AS INTEGER) != NEW.payable_minor))
        BEGIN SELECT RAISE(ABORT, 'order coupon financial snapshot is inconsistent'); END
```

### 42. `orders_no_delete_with_unresolved_payment_event` on `orders` (BEFORE DELETE)

```sql
CREATE TRIGGER orders_no_delete_with_unresolved_payment_event
        BEFORE DELETE ON orders
        WHEN EXISTS(SELECT 1 FROM payment_event_ingestions i WHERE i.order_id=OLD.id
          AND NOT EXISTS(SELECT 1 FROM payment_reconciliations r WHERE r.ingestion_id=i.id AND r.decision IN ('dismissed','rejected')))
        BEGIN SELECT RAISE(ABORT,'order has unresolved payment-event evidence'); END
```

### 43. `payment_event_ingestions_evidence_guard` on `payment_event_ingestions` (AFTER INSERT)

```sql
CREATE TRIGGER payment_event_ingestions_evidence_guard AFTER INSERT ON payment_event_ingestions
        BEGIN INSERT INTO payment_evidence_guard(ingestion_id,created_at) VALUES(NEW.id,COALESCE(NEW.created_at,CURRENT_TIMESTAMP)); END
```

### 44. `payment_event_ingestions_no_delete` on `payment_event_ingestions` (BEFORE DELETE)

```sql
CREATE TRIGGER payment_event_ingestions_no_delete BEFORE DELETE ON payment_event_ingestions
        BEGIN SELECT RAISE(ABORT,'payment event ingestion evidence is append-only: DELETE is not allowed'); END
```

### 45. `payment_event_ingestions_no_replace` on `payment_event_ingestions` (BEFORE INSERT)

```sql
CREATE TRIGGER payment_event_ingestions_no_replace
        BEFORE INSERT ON payment_event_ingestions
        WHEN EXISTS(SELECT 1 FROM payment_event_ingestions WHERE id=NEW.id OR (provider=NEW.provider AND provider_event_id=NEW.provider_event_id))
        BEGIN SELECT RAISE(ABORT,'payment event ingestion identity is immutable'); END
```

### 46. `payment_event_ingestions_no_update` on `payment_event_ingestions` (BEFORE UPDATE)

```sql
CREATE TRIGGER payment_event_ingestions_no_update BEFORE UPDATE ON payment_event_ingestions
        BEGIN SELECT RAISE(ABORT,'payment event ingestion evidence is append-only: UPDATE is not allowed'); END
```

### 47. `payment_event_outcomes_no_replace` on `payment_event_processing_outcomes` (BEFORE INSERT)

```sql
CREATE TRIGGER payment_event_outcomes_no_replace
        BEFORE INSERT ON payment_event_processing_outcomes
        WHEN EXISTS(SELECT 1 FROM payment_event_processing_outcomes WHERE id=NEW.id)
        BEGIN SELECT RAISE(ABORT,'payment processing outcome identity is immutable'); END
```

### 48. `payment_event_processing_outcomes_evidence_guard` on `payment_event_processing_outcomes` (AFTER INSERT)

```sql
CREATE TRIGGER payment_event_processing_outcomes_evidence_guard
        AFTER INSERT ON payment_event_processing_outcomes
        BEGIN INSERT INTO payment_evidence_guard(outcome_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END
```

### 49. `payment_event_processing_outcomes_no_delete` on `payment_event_processing_outcomes` (BEFORE DELETE)

```sql
CREATE TRIGGER payment_event_processing_outcomes_no_delete
          BEFORE DELETE ON payment_event_processing_outcomes BEGIN SELECT RAISE(ABORT, 'payment processing outcomes is append-only: DELETE is not allowed'); END
```

### 50. `payment_event_processing_outcomes_no_update` on `payment_event_processing_outcomes` (BEFORE UPDATE)

```sql
CREATE TRIGGER payment_event_processing_outcomes_no_update
          BEFORE UPDATE ON payment_event_processing_outcomes BEGIN SELECT RAISE(ABORT, 'payment processing outcomes is append-only: UPDATE is not allowed'); END
```

### 51. `payment_events_evidence_guard` on `payment_events` (AFTER INSERT)

```sql
CREATE TRIGGER payment_events_evidence_guard
        AFTER INSERT ON payment_events
        BEGIN INSERT INTO payment_evidence_guard(payment_event_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END
```

### 52. `payment_events_identity_guard` on `payment_events` (BEFORE INSERT)

```sql
CREATE TRIGGER payment_events_identity_guard BEFORE INSERT ON payment_events
        WHEN NOT EXISTS(SELECT 1 FROM payment_event_ingestions i WHERE i.provider=lower(trim(NEW.provider)) AND i.provider_event_id=NEW.provider_event_id)
          OR EXISTS(SELECT 1 FROM payment_events p WHERE lower(trim(p.provider))=lower(trim(NEW.provider)) AND p.provider_event_id=NEW.provider_event_id)
          OR EXISTS(SELECT 1 FROM unmatched_payment_events u WHERE lower(trim(u.provider))=lower(trim(NEW.provider)) AND u.provider_event_id=NEW.provider_event_id)
        BEGIN SELECT RAISE(ABORT,'payment event identity was not ingested or is already recorded'); END
```

### 53. `payment_events_no_delete` on `payment_events` (BEFORE DELETE)

```sql
CREATE TRIGGER payment_events_no_delete
        BEFORE DELETE ON payment_events BEGIN
          SELECT RAISE(ABORT, 'payment events are append-only: DELETE is not allowed');
        END
```

### 54. `payment_events_no_replace` on `payment_events` (BEFORE INSERT)

```sql
CREATE TRIGGER payment_events_no_replace
        BEFORE INSERT ON payment_events
        WHEN EXISTS(SELECT 1 FROM payment_events WHERE id=NEW.id OR (provider=NEW.provider AND provider_event_id=NEW.provider_event_id))
        BEGIN SELECT RAISE(ABORT,'payment event identity is immutable'); END
```

### 55. `payment_events_no_update` on `payment_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER payment_events_no_update
        BEFORE UPDATE ON payment_events BEGIN
          SELECT RAISE(ABORT, 'payment events are append-only: UPDATE is not allowed');
        END
```

### 56. `payment_events_validate_insert` on `payment_events` (BEFORE INSERT)

```sql
CREATE TRIGGER payment_events_validate_insert BEFORE INSERT ON payment_events
        WHEN NEW.amount_minor IS NULL OR typeof(NEW.amount_minor)<>'integer' OR NEW.amount_minor<1 OR NEW.amount_minor>9007199254740991
          OR NEW.currency IS NULL OR NEW.currency NOT GLOB '[A-Z][A-Z][A-Z]'
          OR NEW.provider_payment_intent_id IS NULL OR trim(NEW.provider_payment_intent_id)=''
          OR (NEW.provider_payment_reference IS NOT NULL AND trim(NEW.provider_payment_reference)='')
        BEGIN SELECT RAISE(ABORT,'payment events require a safe integer amount, currency and provider payment intent'); END
```

### 57. `payment_evidence_guard_no_delete` on `payment_evidence_guard` (BEFORE DELETE)

```sql
CREATE TRIGGER payment_evidence_guard_no_delete
          BEFORE DELETE ON payment_evidence_guard BEGIN SELECT RAISE(ABORT, 'payment evidence guard is append-only: DELETE is not allowed'); END
```

### 58. `payment_evidence_guard_no_replace` on `payment_evidence_guard` (BEFORE INSERT)

```sql
CREATE TRIGGER payment_evidence_guard_no_replace
        BEFORE INSERT ON payment_evidence_guard
        WHEN EXISTS(SELECT 1 FROM payment_evidence_guard WHERE id=NEW.id
          OR (NEW.payment_event_id IS NOT NULL AND payment_event_id=NEW.payment_event_id)
          OR (NEW.unmatched_event_id IS NOT NULL AND unmatched_event_id=NEW.unmatched_event_id)
          OR (NEW.ingestion_id IS NOT NULL AND ingestion_id=NEW.ingestion_id)
          OR (NEW.outcome_id IS NOT NULL AND outcome_id=NEW.outcome_id)
          OR (NEW.intent_id IS NOT NULL AND intent_id=NEW.intent_id)
          OR (NEW.refund_id IS NOT NULL AND refund_id=NEW.refund_id)
          OR (NEW.reconciliation_id IS NOT NULL AND reconciliation_id=NEW.reconciliation_id))
        BEGIN SELECT RAISE(ABORT,'financial evidence guard identity is immutable'); END
```

### 59. `payment_evidence_guard_no_update` on `payment_evidence_guard` (BEFORE UPDATE)

```sql
CREATE TRIGGER payment_evidence_guard_no_update
          BEFORE UPDATE ON payment_evidence_guard BEGIN SELECT RAISE(ABORT, 'payment evidence guard is append-only: UPDATE is not allowed'); END
```

### 60. `payment_intents_no_replace` on `payment_provider_intents` (BEFORE INSERT)

```sql
CREATE TRIGGER payment_intents_no_replace
        BEFORE INSERT ON payment_provider_intents
        WHEN EXISTS(SELECT 1 FROM payment_provider_intents WHERE id=NEW.id OR (provider=NEW.provider AND provider_payment_intent_id=NEW.provider_payment_intent_id) OR (provider=NEW.provider AND NEW.provider_payment_reference IS NOT NULL AND provider_payment_reference=NEW.provider_payment_reference))
        BEGIN SELECT RAISE(ABORT,'payment intent identity is immutable'); END
```

### 61. `payment_provider_intents_evidence_guard` on `payment_provider_intents` (AFTER INSERT)

```sql
CREATE TRIGGER payment_provider_intents_evidence_guard
        AFTER INSERT ON payment_provider_intents
        BEGIN INSERT INTO payment_evidence_guard(intent_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END
```

### 62. `payment_provider_intents_no_delete` on `payment_provider_intents` (BEFORE DELETE)

```sql
CREATE TRIGGER payment_provider_intents_no_delete
          BEFORE DELETE ON payment_provider_intents BEGIN SELECT RAISE(ABORT, 'provider payment-intent bindings is append-only: DELETE is not allowed'); END
```

### 63. `payment_provider_intents_no_update` on `payment_provider_intents` (BEFORE UPDATE)

```sql
CREATE TRIGGER payment_provider_intents_no_update
          BEFORE UPDATE ON payment_provider_intents BEGIN SELECT RAISE(ABORT, 'provider payment-intent bindings is append-only: UPDATE is not allowed'); END
```

### 64. `payment_reconciliations_evidence_guard` on `payment_reconciliations` (AFTER INSERT)

```sql
CREATE TRIGGER payment_reconciliations_evidence_guard
        AFTER INSERT ON payment_reconciliations
        BEGIN INSERT INTO payment_evidence_guard(reconciliation_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END
```

### 65. `payment_reconciliations_no_delete` on `payment_reconciliations` (BEFORE DELETE)

```sql
CREATE TRIGGER payment_reconciliations_no_delete
          BEFORE DELETE ON payment_reconciliations BEGIN SELECT RAISE(ABORT, 'payment reconciliation history is append-only: DELETE is not allowed'); END
```

### 66. `payment_reconciliations_no_replace` on `payment_reconciliations` (BEFORE INSERT)

```sql
CREATE TRIGGER payment_reconciliations_no_replace
        BEFORE INSERT ON payment_reconciliations
        WHEN EXISTS(SELECT 1 FROM payment_reconciliations WHERE id=NEW.id)
        BEGIN SELECT RAISE(ABORT,'payment reconciliation identity is immutable'); END
```

### 67. `payment_reconciliations_no_update` on `payment_reconciliations` (BEFORE UPDATE)

```sql
CREATE TRIGGER payment_reconciliations_no_update
          BEFORE UPDATE ON payment_reconciliations BEGIN SELECT RAISE(ABORT, 'payment reconciliation history is append-only: UPDATE is not allowed'); END
```

### 68. `payment_refund_events_evidence_guard` on `payment_refund_events` (AFTER INSERT)

```sql
CREATE TRIGGER payment_refund_events_evidence_guard
        AFTER INSERT ON payment_refund_events
        BEGIN INSERT INTO payment_evidence_guard(refund_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END
```

### 69. `payment_refund_events_no_delete` on `payment_refund_events` (BEFORE DELETE)

```sql
CREATE TRIGGER payment_refund_events_no_delete
          BEFORE DELETE ON payment_refund_events BEGIN SELECT RAISE(ABORT, 'payment refund history is append-only: DELETE is not allowed'); END
```

### 70. `payment_refund_events_no_update` on `payment_refund_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER payment_refund_events_no_update
          BEFORE UPDATE ON payment_refund_events BEGIN SELECT RAISE(ABORT, 'payment refund history is append-only: UPDATE is not allowed'); END
```

### 71. `payment_refunds_no_replace` on `payment_refund_events` (BEFORE INSERT)

```sql
CREATE TRIGGER payment_refunds_no_replace
        BEFORE INSERT ON payment_refund_events
        WHEN EXISTS(SELECT 1 FROM payment_refund_events WHERE id=NEW.id OR ingestion_id=NEW.ingestion_id)
        BEGIN SELECT RAISE(ABORT,'payment refund identity is immutable'); END
```

### 72. `product_content_submissions_no_delete` on `product_content_submissions` (BEFORE DELETE)

```sql
CREATE TRIGGER product_content_submissions_no_delete BEFORE DELETE ON product_content_submissions BEGIN SELECT RAISE(ABORT, 'product content submissions are immutable'); END
```

### 73. `product_content_submissions_no_update` on `product_content_submissions` (BEFORE UPDATE)

```sql
CREATE TRIGGER product_content_submissions_no_update BEFORE UPDATE ON product_content_submissions BEGIN SELECT RAISE(ABORT, 'product content submissions are immutable'); END
```

### 74. `product_image_order_events_no_delete` on `product_image_order_events` (BEFORE DELETE)

```sql
CREATE TRIGGER product_image_order_events_no_delete
        BEFORE DELETE ON product_image_order_events BEGIN SELECT RAISE(ABORT, 'image ordering history is immutable'); END
```

### 75. `product_image_order_events_no_update` on `product_image_order_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER product_image_order_events_no_update
        BEFORE UPDATE ON product_image_order_events BEGIN SELECT RAISE(ABORT, 'image ordering history is immutable'); END
```

### 76. `product_moderation_no_delete` on `product_moderation_history` (BEFORE DELETE)

```sql
CREATE TRIGGER product_moderation_no_delete BEFORE DELETE ON product_moderation_history BEGIN SELECT RAISE(ABORT, 'moderation history is immutable'); END
```

### 77. `product_moderation_no_update` on `product_moderation_history` (BEFORE UPDATE)

```sql
CREATE TRIGGER product_moderation_no_update BEFORE UPDATE ON product_moderation_history BEGIN SELECT RAISE(ABORT, 'moderation history is immutable'); END
```

### 78. `product_submission_events_no_delete` on `product_submission_events` (BEFORE DELETE)

```sql
CREATE TRIGGER product_submission_events_no_delete
        BEFORE DELETE ON product_submission_events BEGIN
          SELECT RAISE(ABORT, 'product submission history is immutable');
        END
```

### 79. `product_submission_events_no_update` on `product_submission_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER product_submission_events_no_update
        BEFORE UPDATE ON product_submission_events BEGIN
          SELECT RAISE(ABORT, 'product submission history is immutable');
        END
```

### 80. `products_no_delete_with_active_reservation` on `products` (BEFORE DELETE)

```sql
CREATE TRIGGER products_no_delete_with_active_reservation
        BEFORE DELETE ON products
        WHEN OLD.reserved_quantity > 0
          OR EXISTS (
            SELECT 1 FROM orders o
            WHERE o.inventory_reserved = 1
              AND o.status = 'pending_payment'
              AND o.payment_status = 'pending'
              AND o.legacy = 0
              AND EXISTS (
                SELECT 1
                FROM json_each(CASE WHEN json_valid(o.items) THEN
                  CASE WHEN json_type(o.items)='object' THEN COALESCE(json_extract(o.items,'$.items'),'[]') ELSE o.items END
                  ELSE '[]' END) item
                WHERE (json_type(item.value,'$.productId') = 'integer' AND json_extract(item.value,'$.productId') = OLD.id)
                   OR (json_type(item.value,'$.id') = 'integer' AND json_extract(item.value,'$.id') = OLD.id)
              )
          )
        BEGIN
          SELECT RAISE(ABORT, 'product has an active reservation and cannot be deleted');
        END
```

### 81. `products_no_delete_with_order_reference` on `products` (BEFORE DELETE)

```sql
CREATE TRIGGER products_no_delete_with_order_reference
        BEFORE DELETE ON products
        WHEN EXISTS(SELECT 1 FROM orders o
          JOIN json_each(CASE WHEN json_valid(o.items) THEN CASE WHEN json_type(o.items)='object' THEN COALESCE(json_extract(o.items,'$.items'),'[]') ELSE o.items END ELSE '[]' END) item
          WHERE (json_type(item.value,'$.productId')='integer' AND json_extract(item.value,'$.productId')=OLD.id)
             OR (json_type(item.value,'$.id')='integer' AND json_extract(item.value,'$.id')=OLD.id))
        BEGIN SELECT RAISE(ABORT,'product is referenced by order history and cannot be deleted'); END
```

### 82. `security_events_no_delete` on `security_events` (BEFORE DELETE)

```sql
CREATE TRIGGER security_events_no_delete BEFORE DELETE ON security_events BEGIN SELECT RAISE(ABORT,'security events are append-only'); END
```

### 83. `security_events_no_update` on `security_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER security_events_no_update BEFORE UPDATE ON security_events BEGIN SELECT RAISE(ABORT,'security events are append-only'); END
```

### 84. `unmatched_payment_events_evidence_guard` on `unmatched_payment_events` (AFTER INSERT)

```sql
CREATE TRIGGER unmatched_payment_events_evidence_guard
        AFTER INSERT ON unmatched_payment_events
        BEGIN INSERT INTO payment_evidence_guard(unmatched_event_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END
```

### 85. `unmatched_payment_events_identity_guard` on `unmatched_payment_events` (BEFORE INSERT)

```sql
CREATE TRIGGER unmatched_payment_events_identity_guard BEFORE INSERT ON unmatched_payment_events
        WHEN NOT EXISTS(SELECT 1 FROM payment_event_ingestions i WHERE i.provider=lower(trim(NEW.provider)) AND i.provider_event_id=NEW.provider_event_id)
          OR EXISTS(SELECT 1 FROM payment_events p WHERE lower(trim(p.provider))=lower(trim(NEW.provider)) AND p.provider_event_id=NEW.provider_event_id)
          OR EXISTS(SELECT 1 FROM unmatched_payment_events u WHERE lower(trim(u.provider))=lower(trim(NEW.provider)) AND u.provider_event_id=NEW.provider_event_id)
        BEGIN SELECT RAISE(ABORT,'payment event identity was not ingested or is already recorded'); END
```

### 86. `unmatched_payment_events_no_delete` on `unmatched_payment_events` (BEFORE DELETE)

```sql
CREATE TRIGGER unmatched_payment_events_no_delete
        BEFORE DELETE ON unmatched_payment_events BEGIN
          SELECT RAISE(ABORT, 'unmatched payment events are append-only: DELETE is not allowed');
        END
```

### 87. `unmatched_payment_events_no_replace` on `unmatched_payment_events` (BEFORE INSERT)

```sql
CREATE TRIGGER unmatched_payment_events_no_replace
        BEFORE INSERT ON unmatched_payment_events
        WHEN EXISTS(SELECT 1 FROM unmatched_payment_events WHERE id=NEW.id OR (provider=NEW.provider AND provider_event_id=NEW.provider_event_id))
        BEGIN SELECT RAISE(ABORT,'unmatched payment event identity is immutable'); END
```

### 88. `unmatched_payment_events_no_update` on `unmatched_payment_events` (BEFORE UPDATE)

```sql
CREATE TRIGGER unmatched_payment_events_no_update
        BEFORE UPDATE ON unmatched_payment_events BEGIN
          SELECT RAISE(ABORT, 'unmatched payment events are append-only: UPDATE is not allowed');
        END
```

### 89. `unmatched_payment_events_validate_insert` on `unmatched_payment_events` (BEFORE INSERT)

```sql
CREATE TRIGGER unmatched_payment_events_validate_insert BEFORE INSERT ON unmatched_payment_events
        WHEN NEW.amount_minor IS NULL OR typeof(NEW.amount_minor)<>'integer' OR NEW.amount_minor<1 OR NEW.amount_minor>9007199254740991
          OR NEW.currency IS NULL OR NEW.currency NOT GLOB '[A-Z][A-Z][A-Z]'
          OR NEW.provider_payment_intent_id IS NULL OR trim(NEW.provider_payment_intent_id)=''
          OR trim(NEW.provider_payment_reference)=''
        BEGIN SELECT RAISE(ABORT,'unmatched payment events require a safe integer amount, currency and provider payment intent'); END
```

### 90. `user_notifications_read_only` on `user_notifications` (BEFORE UPDATE)

```sql
CREATE TRIGGER user_notifications_read_only
        BEFORE UPDATE ON user_notifications
        WHEN NEW.id != OLD.id OR NEW.user_id != OLD.user_id OR NEW.order_id != OLD.order_id
          OR NEW.event_key != OLD.event_key OR NEW.event_type != OLD.event_type
          OR NEW.title != OLD.title OR NEW.body != OLD.body OR NEW.created_at != OLD.created_at
          OR OLD.read_at IS NOT NULL OR NEW.read_at IS NULL
        BEGIN SELECT RAISE(ABORT,'notifications are immutable except for marking them read'); END
```

