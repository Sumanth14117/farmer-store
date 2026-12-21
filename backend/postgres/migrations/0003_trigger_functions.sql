-- Milestone 3 generated simple trigger functions

CREATE OR REPLACE FUNCTION fs_trg_admin_activity_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'admin activity events are immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_admin_activity_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'admin activity events are immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_category_admin_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'category history is immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_category_admin_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'category history is immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_coupon_redemptions_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'coupon redemption history is immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_farmer_application_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'farmer application history is immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_farmer_application_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'farmer application history is immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_fulfillment_assignment_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'fulfillment assignment history is immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_fulfillment_assignment_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'fulfillment assignment history is immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_fulfillment_responsibility_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'fulfillment responsibility history is immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_fulfillment_responsibility_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'fulfillment responsibility history is immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_image_rights_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'image rights history is immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_image_rights_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'image rights history is immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_inventory_reconciliation_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'inventory reconciliation history is append-only: DELETE is not allowed' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_inventory_reconciliation_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'inventory reconciliation history is append-only: UPDATE is not allowed' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_inventory_reconciliation_no_replace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM inventory_reconciliation_events WHERE id=NEW.id) THEN
    RAISE EXCEPTION 'inventory reconciliation identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_legacy_inventory_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'legacy inventory history is immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_legacy_inventory_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'legacy inventory history is immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_order_cancellation_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'cancellation events are append-only' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_order_cancellation_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'cancellation events are append-only' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_order_delivery_exception_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'delivery exception history is append-only' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_order_delivery_exception_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'delivery exception history is append-only' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_order_delivery_quotes_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'delivery quote snapshots are immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_order_delivery_quotes_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'delivery quote snapshots are immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_order_refund_request_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'refund request events are append-only' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_order_refund_request_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'refund request events are append-only' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_order_status_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'order status events are append-only' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_order_status_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'order status events are append-only' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_orders_coupon_snapshot_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'order coupon financial snapshot is immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_event_ingestions_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(ingestion_id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_event_ingestions_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment event ingestion evidence is append-only: DELETE is not allowed' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_event_ingestions_no_replace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM payment_event_ingestions WHERE id=NEW.id OR (provider=NEW.provider AND provider_event_id=NEW.provider_event_id)) THEN
    RAISE EXCEPTION 'payment event ingestion identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_event_ingestions_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment event ingestion evidence is append-only: UPDATE is not allowed' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_event_outcomes_no_replace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM payment_event_processing_outcomes WHERE id=NEW.id) THEN
    RAISE EXCEPTION 'payment processing outcome identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_event_processing_outcomes_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_event_processing_outcomes_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment processing outcomes is append-only: DELETE is not allowed' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_event_processing_outcomes_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment processing outcomes is append-only: UPDATE is not allowed' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_events_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment events are append-only: DELETE is not allowed' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_events_no_replace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM payment_events WHERE id=NEW.id OR (provider=NEW.provider AND provider_event_id=NEW.provider_event_id)) THEN
    RAISE EXCEPTION 'payment event identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment events are append-only: UPDATE is not allowed' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_evidence_guard_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment evidence guard is append-only: DELETE is not allowed' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_evidence_guard_no_replace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM payment_evidence_guard WHERE id=NEW.id
          OR (NEW.payment_event_id IS NOT NULL AND payment_event_id=NEW.payment_event_id)
          OR (NEW.unmatched_event_id IS NOT NULL AND unmatched_event_id=NEW.unmatched_event_id)
          OR (NEW.ingestion_id IS NOT NULL AND ingestion_id=NEW.ingestion_id)
          OR (NEW.outcome_id IS NOT NULL AND outcome_id=NEW.outcome_id)
          OR (NEW.intent_id IS NOT NULL AND intent_id=NEW.intent_id)
          OR (NEW.refund_id IS NOT NULL AND refund_id=NEW.refund_id)
          OR (NEW.reconciliation_id IS NOT NULL AND reconciliation_id=NEW.reconciliation_id)) THEN
    RAISE EXCEPTION 'financial evidence guard identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_evidence_guard_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment evidence guard is append-only: UPDATE is not allowed' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_intents_no_replace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM payment_provider_intents WHERE id=NEW.id OR (provider=NEW.provider AND provider_payment_intent_id=NEW.provider_payment_intent_id) OR (provider=NEW.provider AND NEW.provider_payment_reference IS NOT NULL AND provider_payment_reference=NEW.provider_payment_reference)) THEN
    RAISE EXCEPTION 'payment intent identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_provider_intents_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_provider_intents_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'provider payment-intent bindings is append-only: DELETE is not allowed' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_provider_intents_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'provider payment-intent bindings is append-only: UPDATE is not allowed' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_reconciliations_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_reconciliations_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment reconciliation history is append-only: DELETE is not allowed' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_reconciliations_no_replace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM payment_reconciliations WHERE id=NEW.id) THEN
    RAISE EXCEPTION 'payment reconciliation identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_reconciliations_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment reconciliation history is append-only: UPDATE is not allowed' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_refund_events_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_refund_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment refund history is append-only: DELETE is not allowed' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_refund_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment refund history is append-only: UPDATE is not allowed' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_refunds_no_replace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM payment_refund_events WHERE id=NEW.id OR ingestion_id=NEW.ingestion_id) THEN
    RAISE EXCEPTION 'payment refund identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_product_content_submissions_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'product content submissions are immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_product_content_submissions_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'product content submissions are immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_product_image_order_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'image ordering history is immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_product_image_order_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'image ordering history is immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_product_moderation_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'moderation history is immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_product_moderation_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'moderation history is immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_product_submission_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'product submission history is immutable' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_product_submission_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'product submission history is immutable' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_security_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'security events are append-only' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_security_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'security events are append-only' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_unmatched_payment_events_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_unmatched_payment_events_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'unmatched payment events are append-only: DELETE is not allowed' USING ERRCODE = 'P0001';
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_unmatched_payment_events_no_replace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM unmatched_payment_events WHERE id=NEW.id OR (provider=NEW.provider AND provider_event_id=NEW.provider_event_id)) THEN
    RAISE EXCEPTION 'unmatched payment event identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_unmatched_payment_events_no_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'unmatched payment events are append-only: UPDATE is not allowed' USING ERRCODE = 'P0001';
  RETURN NEW;
END;
$$;

-- Milestone 3 complex trigger functions

CREATE OR REPLACE FUNCTION fs_trg_admin_activity_from_category()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO admin_activity_events (event_id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json)
  VALUES (encode(gen_random_bytes(16), 'hex'), NEW.admin_id, 'admin', 'category.' || NEW.action, 'category', NEW.category_id::text, jsonb_build_object('event_id', NEW.id));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_admin_activity_from_farmer_review()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.action NOT LIKE 'farmer_application_%' THEN
    RETURN NEW;
  END IF;
  INSERT INTO admin_activity_events (event_id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json)
  VALUES (encode(gen_random_bytes(16), 'hex'), NEW.admin_user_id, 'admin', 'farmer.application_reviewed', 'user', NEW.target_user_id::text,
          jsonb_build_object('action', NEW.action, 'from_status', NEW.old_value, 'to_status', NEW.new_value));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_admin_activity_from_image_rights()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.action <> 'admin_reviewed' THEN
    RETURN NEW;
  END IF;
  INSERT INTO admin_activity_events (event_id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json)
  SELECT encode(gen_random_bytes(16), 'hex'), NEW.actor_user_id, 'admin', 'image.rights_decision', 'product_image', NEW.product_image_id::text,
         jsonb_build_object('from_status', NEW.before_json ->> 'rights_status', 'to_status', NEW.after_json ->> 'rights_status')
  WHERE EXISTS (SELECT 1 FROM users WHERE id = NEW.actor_user_id AND role = 'admin');
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_admin_activity_from_inventory()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO admin_activity_events (event_id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json)
  VALUES (encode(gen_random_bytes(16), 'hex'), NEW.admin_user_id, 'admin', 'product.inventory_changed', 'product', NEW.product_id::text,
          jsonb_build_object('from_quantity', NEW.previous_quantity, 'to_quantity', NEW.new_quantity));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_admin_activity_from_order_status()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT (NEW.actor_role = 'admin' AND NEW.actor_user_id IS NOT NULL) THEN
    RETURN NEW;
  END IF;
  INSERT INTO admin_activity_events (event_id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json)
  VALUES (encode(gen_random_bytes(16), 'hex'), COALESCE(NEW.actor_user_id, 0), 'admin',
          CASE WHEN NEW.fulfillment_id IS NULL THEN 'order.status_changed' ELSE 'order.fulfillment_status_changed' END,
          CASE WHEN NEW.fulfillment_id IS NULL THEN 'order' ELSE 'fulfillment' END,
          COALESCE(NEW.fulfillment_id, NEW.order_id)::text,
          jsonb_build_object('from_status', NEW.from_status, 'to_status', NEW.to_status, 'event_type', NEW.event_type, 'order_id', NEW.order_id));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_admin_activity_from_product_moderation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO admin_activity_events (event_id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json)
  VALUES (encode(gen_random_bytes(16), 'hex'), NEW.admin_id, 'admin',
          CASE NEW.new_status WHEN 'approved' THEN 'product.approved' WHEN 'rejected' THEN 'product.rejected' ELSE 'product.moderation_changed' END,
          'product', NEW.product_id::text, jsonb_build_object('from_status', NEW.previous_status, 'to_status', NEW.new_status));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_admin_activity_from_user_audit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.action NOT IN ('role_change', 'status_change') THEN
    RETURN NEW;
  END IF;
  INSERT INTO admin_activity_events (event_id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json)
  VALUES (encode(gen_random_bytes(16), 'hex'), NEW.admin_user_id, 'admin',
          CASE NEW.action WHEN 'role_change' THEN 'user.role_changed' ELSE 'user.status_changed' END,
          'user', NEW.target_user_id::text, jsonb_build_object('from_value', NEW.old_value, 'to_value', NEW.new_value));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_fulfillment_responsibility_default_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.responsible_farmer_user_id IS NULL AND NEW.farmer_user_id IS NOT NULL THEN
    UPDATE order_fulfillments SET responsible_farmer_user_id = NEW.farmer_user_id WHERE id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_fulfillment_responsibility_default_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.responsible_farmer_user_id IS NULL AND NEW.farmer_user_id IS NOT NULL THEN
    UPDATE order_fulfillments SET responsible_farmer_user_id = NEW.farmer_user_id WHERE id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_coupon_redemptions_validate_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.coupon_id <> OLD.coupon_id OR NEW.order_id <> OLD.order_id
     OR NEW.customer_user_id <> OLD.customer_user_id OR NEW.reserved_at <> OLD.reserved_at
     OR NOT (OLD.status = 'reserved' AND NEW.status IN ('consumed', 'released')) THEN
    RAISE EXCEPTION 'coupon redemption is immutable except for its single terminal transition' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_demo_image_attributions_product_match()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM product_images WHERE id = NEW.product_image_id AND product_id = NEW.product_id) THEN
    RAISE EXCEPTION 'demo image attribution must match its product image' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_orders_coupon_snapshot_validate_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (NEW.coupon_id IS NULL AND (NEW.discount_minor <> 0 OR NEW.coupon_code_snapshot IS NOT NULL OR NEW.coupon_snapshot_json IS NOT NULL))
     OR (NEW.coupon_id IS NOT NULL AND (NEW.discount_minor <= 0 OR NEW.subtotal_minor <= NEW.discount_minor
         OR NEW.payable_minor <> NEW.subtotal_minor - NEW.discount_minor
         OR NEW.coupon_code_snapshot IS NULL OR NEW.coupon_snapshot_json IS NULL
         OR CAST(ROUND(NEW.total * 100) AS INTEGER) <> NEW.payable_minor)) THEN
    RAISE EXCEPTION 'order coupon financial snapshot is inconsistent' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_orders_no_delete_with_unresolved_payment_event()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM payment_event_ingestions i WHERE i.order_id = OLD.id
             AND NOT EXISTS (SELECT 1 FROM payment_reconciliations r WHERE r.ingestion_id = i.id AND r.decision IN ('dismissed', 'rejected'))) THEN
    RAISE EXCEPTION 'order has unresolved payment-event evidence' USING ERRCODE = 'P0001';
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_payment_events_identity_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM payment_event_ingestions i WHERE i.provider = lower(trim(NEW.provider)) AND i.provider_event_id = NEW.provider_event_id)
     OR EXISTS (SELECT 1 FROM payment_events p WHERE lower(trim(p.provider)) = lower(trim(NEW.provider)) AND p.provider_event_id = NEW.provider_event_id)
     OR EXISTS (SELECT 1 FROM unmatched_payment_events u WHERE lower(trim(u.provider)) = lower(trim(NEW.provider)) AND u.provider_event_id = NEW.provider_event_id) THEN
    RAISE EXCEPTION 'payment event identity was not ingested or is already recorded' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION fs_trg_payment_events_validate_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.amount_minor IS NULL
     OR pg_typeof(NEW.amount_minor) <> 'integer'::regtype
     OR NEW.amount_minor < 1
     OR NEW.amount_minor > 9007199254740991
     OR NEW.currency IS NULL
     OR NEW.currency !~ '^[A-Z][A-Z][A-Z]$'
     OR NEW.provider_payment_intent_id IS NULL
     OR trim(NEW.provider_payment_intent_id) = ''
     OR (NEW.provider_payment_reference IS NOT NULL AND trim(NEW.provider_payment_reference) = '') THEN
    RAISE EXCEPTION 'payment events require a safe integer amount, currency and provider payment intent' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_products_no_delete_with_active_reservation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.reserved_quantity > 0
     OR EXISTS (
       SELECT 1 FROM orders o
       WHERE o.inventory_reserved = 1
         AND o.status = 'pending_payment'
         AND o.payment_status = 'pending'
         AND o.legacy = 0
         AND EXISTS (
           SELECT 1
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(o.items) = 'object' THEN COALESCE(o.items -> 'items', '[]'::jsonb) ELSE o.items END
           ) AS item
           WHERE (jsonb_typeof(item -> 'productId') = 'number' AND (item ->> 'productId')::numeric = OLD.id)
              OR (jsonb_typeof(item -> 'id') = 'number' AND (item ->> 'id')::numeric = OLD.id)
         )
     ) THEN
    RAISE EXCEPTION 'product has an active reservation and cannot be deleted' USING ERRCODE = 'P0001';
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_products_no_delete_with_order_reference()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
       SELECT 1 FROM orders o
       CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_typeof(o.items) = 'object' THEN COALESCE(o.items -> 'items', '[]'::jsonb) ELSE o.items END
       ) AS item
       WHERE (jsonb_typeof(item -> 'productId') = 'number' AND (item ->> 'productId')::numeric = OLD.id)
          OR (jsonb_typeof(item -> 'id') = 'number' AND (item ->> 'id')::numeric = OLD.id)
     ) THEN
    RAISE EXCEPTION 'product is referenced by order history and cannot be deleted' USING ERRCODE = 'P0001';
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_unmatched_payment_events_identity_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM payment_event_ingestions i WHERE i.provider = lower(trim(NEW.provider)) AND i.provider_event_id = NEW.provider_event_id)
     OR EXISTS (SELECT 1 FROM payment_events p WHERE lower(trim(p.provider)) = lower(trim(NEW.provider)) AND p.provider_event_id = NEW.provider_event_id)
     OR EXISTS (SELECT 1 FROM unmatched_payment_events u WHERE lower(trim(u.provider)) = lower(trim(NEW.provider)) AND u.provider_event_id = NEW.provider_event_id) THEN
    RAISE EXCEPTION 'payment event identity was not ingested or is already recorded' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_unmatched_payment_events_validate_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.amount_minor IS NULL
     OR pg_typeof(NEW.amount_minor) <> 'integer'::regtype
     OR NEW.amount_minor < 1
     OR NEW.amount_minor > 9007199254740991
     OR NEW.currency IS NULL
     OR NEW.currency !~ '^[A-Z][A-Z][A-Z]$'
     OR NEW.provider_payment_intent_id IS NULL
     OR trim(NEW.provider_payment_intent_id) = ''
     OR trim(NEW.provider_payment_reference) = '' THEN
    RAISE EXCEPTION 'unmatched payment events require a safe integer amount, currency and provider payment intent' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fs_trg_user_notifications_read_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id OR NEW.order_id <> OLD.order_id
     OR NEW.event_key <> OLD.event_key OR NEW.event_type <> OLD.event_type
     OR NEW.title <> OLD.title OR NEW.body <> OLD.body OR NEW.created_at <> OLD.created_at
     OR OLD.read_at IS NOT NULL OR NEW.read_at IS NULL THEN
    RAISE EXCEPTION 'notifications are immutable except for marking them read' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
