-- Milestone 3 trigger definitions
CREATE TRIGGER admin_activity_events_no_delete
  BEFORE DELETE ON admin_activity_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_admin_activity_events_no_delete();

CREATE TRIGGER admin_activity_events_no_update
  BEFORE UPDATE ON admin_activity_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_admin_activity_events_no_update();

CREATE TRIGGER admin_activity_from_category
  AFTER INSERT ON category_admin_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_admin_activity_from_category();

CREATE TRIGGER admin_activity_from_farmer_review
  AFTER INSERT ON admin_audit_logs
  FOR EACH ROW EXECUTE FUNCTION fs_trg_admin_activity_from_farmer_review();

CREATE TRIGGER admin_activity_from_image_rights
  AFTER INSERT ON image_rights_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_admin_activity_from_image_rights();

CREATE TRIGGER admin_activity_from_inventory
  AFTER INSERT ON legacy_inventory_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_admin_activity_from_inventory();

CREATE TRIGGER admin_activity_from_order_status
  AFTER INSERT ON order_status_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_admin_activity_from_order_status();

CREATE TRIGGER admin_activity_from_product_moderation
  AFTER INSERT ON product_moderation_history
  FOR EACH ROW EXECUTE FUNCTION fs_trg_admin_activity_from_product_moderation();

CREATE TRIGGER admin_activity_from_user_audit
  AFTER INSERT ON admin_audit_logs
  FOR EACH ROW EXECUTE FUNCTION fs_trg_admin_activity_from_user_audit();

CREATE TRIGGER category_admin_events_no_delete
  BEFORE DELETE ON category_admin_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_category_admin_events_no_delete();

CREATE TRIGGER category_admin_events_no_update
  BEFORE UPDATE ON category_admin_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_category_admin_events_no_update();

CREATE TRIGGER coupon_redemptions_no_delete
  BEFORE DELETE ON coupon_redemptions
  FOR EACH ROW EXECUTE FUNCTION fs_trg_coupon_redemptions_no_delete();

CREATE TRIGGER coupon_redemptions_validate_update
  BEFORE UPDATE ON coupon_redemptions
  FOR EACH ROW EXECUTE FUNCTION fs_trg_coupon_redemptions_validate_update();

CREATE TRIGGER demo_image_attributions_product_match
  BEFORE INSERT ON demo_image_attributions
  FOR EACH ROW EXECUTE FUNCTION fs_trg_demo_image_attributions_product_match();

CREATE TRIGGER farmer_application_events_no_delete
  BEFORE DELETE ON farmer_application_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_farmer_application_events_no_delete();

CREATE TRIGGER farmer_application_events_no_update
  BEFORE UPDATE ON farmer_application_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_farmer_application_events_no_update();

CREATE TRIGGER fulfillment_assignment_events_no_delete
  BEFORE DELETE ON order_fulfillment_assignment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_fulfillment_assignment_events_no_delete();

CREATE TRIGGER fulfillment_assignment_events_no_update
  BEFORE UPDATE ON order_fulfillment_assignment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_fulfillment_assignment_events_no_update();

CREATE TRIGGER fulfillment_responsibility_default_insert
  AFTER INSERT ON order_fulfillments
  FOR EACH ROW EXECUTE FUNCTION fs_trg_fulfillment_responsibility_default_insert();

CREATE TRIGGER fulfillment_responsibility_default_update
  AFTER UPDATE OF farmer_user_id ON order_fulfillments
  FOR EACH ROW EXECUTE FUNCTION fs_trg_fulfillment_responsibility_default_update();

CREATE TRIGGER fulfillment_responsibility_events_no_delete
  BEFORE DELETE ON order_fulfillment_responsibility_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_fulfillment_responsibility_events_no_delete();

CREATE TRIGGER fulfillment_responsibility_events_no_update
  BEFORE UPDATE ON order_fulfillment_responsibility_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_fulfillment_responsibility_events_no_update();

CREATE TRIGGER image_rights_events_no_delete
  BEFORE DELETE ON image_rights_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_image_rights_events_no_delete();

CREATE TRIGGER image_rights_events_no_update
  BEFORE UPDATE ON image_rights_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_image_rights_events_no_update();

CREATE TRIGGER inventory_reconciliation_events_no_delete
  BEFORE DELETE ON inventory_reconciliation_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_inventory_reconciliation_events_no_delete();

CREATE TRIGGER inventory_reconciliation_events_no_update
  BEFORE UPDATE ON inventory_reconciliation_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_inventory_reconciliation_events_no_update();

CREATE TRIGGER inventory_reconciliation_no_replace
  BEFORE INSERT ON inventory_reconciliation_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_inventory_reconciliation_no_replace();

CREATE TRIGGER legacy_inventory_events_no_delete
  BEFORE DELETE ON legacy_inventory_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_legacy_inventory_events_no_delete();

CREATE TRIGGER legacy_inventory_events_no_update
  BEFORE UPDATE ON legacy_inventory_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_legacy_inventory_events_no_update();

CREATE TRIGGER order_cancellation_events_no_delete
  BEFORE DELETE ON order_cancellation_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_order_cancellation_events_no_delete();

CREATE TRIGGER order_cancellation_events_no_update
  BEFORE UPDATE ON order_cancellation_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_order_cancellation_events_no_update();

CREATE TRIGGER order_delivery_exception_events_no_delete
  BEFORE DELETE ON order_delivery_exception_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_order_delivery_exception_events_no_delete();

CREATE TRIGGER order_delivery_exception_events_no_update
  BEFORE UPDATE ON order_delivery_exception_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_order_delivery_exception_events_no_update();

CREATE TRIGGER order_delivery_quotes_no_delete
  BEFORE DELETE ON order_delivery_quotes
  FOR EACH ROW EXECUTE FUNCTION fs_trg_order_delivery_quotes_no_delete();

CREATE TRIGGER order_delivery_quotes_no_update
  BEFORE UPDATE ON order_delivery_quotes
  FOR EACH ROW EXECUTE FUNCTION fs_trg_order_delivery_quotes_no_update();

CREATE TRIGGER order_refund_request_events_no_delete
  BEFORE DELETE ON order_refund_request_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_order_refund_request_events_no_delete();

CREATE TRIGGER order_refund_request_events_no_update
  BEFORE UPDATE ON order_refund_request_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_order_refund_request_events_no_update();

CREATE TRIGGER order_status_events_no_delete
  BEFORE DELETE ON order_status_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_order_status_events_no_delete();

CREATE TRIGGER order_status_events_no_update
  BEFORE UPDATE ON order_status_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_order_status_events_no_update();

CREATE TRIGGER orders_coupon_snapshot_no_update
  BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION fs_trg_orders_coupon_snapshot_no_update();

CREATE TRIGGER orders_coupon_snapshot_validate_insert
  BEFORE INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION fs_trg_orders_coupon_snapshot_validate_insert();

CREATE TRIGGER orders_no_delete_with_unresolved_payment_event
  BEFORE DELETE ON orders
  FOR EACH ROW EXECUTE FUNCTION fs_trg_orders_no_delete_with_unresolved_payment_event();

CREATE TRIGGER payment_event_ingestions_evidence_guard
  AFTER INSERT ON payment_event_ingestions
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_event_ingestions_evidence_guard();

CREATE TRIGGER payment_event_ingestions_no_delete
  BEFORE DELETE ON payment_event_ingestions
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_event_ingestions_no_delete();

CREATE TRIGGER payment_event_ingestions_no_replace
  BEFORE INSERT ON payment_event_ingestions
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_event_ingestions_no_replace();

CREATE TRIGGER payment_event_ingestions_no_update
  BEFORE UPDATE ON payment_event_ingestions
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_event_ingestions_no_update();

CREATE TRIGGER payment_event_outcomes_no_replace
  BEFORE INSERT ON payment_event_processing_outcomes
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_event_outcomes_no_replace();

CREATE TRIGGER payment_event_processing_outcomes_evidence_guard
  AFTER INSERT ON payment_event_processing_outcomes
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_event_processing_outcomes_evidence_guard();

CREATE TRIGGER payment_event_processing_outcomes_no_delete
  BEFORE DELETE ON payment_event_processing_outcomes
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_event_processing_outcomes_no_delete();

CREATE TRIGGER payment_event_processing_outcomes_no_update
  BEFORE UPDATE ON payment_event_processing_outcomes
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_event_processing_outcomes_no_update();

CREATE TRIGGER payment_events_evidence_guard
  AFTER INSERT ON payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_events_evidence_guard();

CREATE TRIGGER payment_events_identity_guard
  BEFORE INSERT ON payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_events_identity_guard();

CREATE TRIGGER payment_events_no_delete
  BEFORE DELETE ON payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_events_no_delete();

CREATE TRIGGER payment_events_no_replace
  BEFORE INSERT ON payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_events_no_replace();

CREATE TRIGGER payment_events_no_update
  BEFORE UPDATE ON payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_events_no_update();

CREATE TRIGGER payment_events_validate_insert
  BEFORE INSERT ON payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_events_validate_insert();

CREATE TRIGGER payment_evidence_guard_no_delete
  BEFORE DELETE ON payment_evidence_guard
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_evidence_guard_no_delete();

CREATE TRIGGER payment_evidence_guard_no_replace
  BEFORE INSERT ON payment_evidence_guard
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_evidence_guard_no_replace();

CREATE TRIGGER payment_evidence_guard_no_update
  BEFORE UPDATE ON payment_evidence_guard
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_evidence_guard_no_update();

CREATE TRIGGER payment_intents_no_replace
  BEFORE INSERT ON payment_provider_intents
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_intents_no_replace();

CREATE TRIGGER payment_provider_intents_evidence_guard
  AFTER INSERT ON payment_provider_intents
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_provider_intents_evidence_guard();

CREATE TRIGGER payment_provider_intents_no_delete
  BEFORE DELETE ON payment_provider_intents
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_provider_intents_no_delete();

CREATE TRIGGER payment_provider_intents_no_update
  BEFORE UPDATE ON payment_provider_intents
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_provider_intents_no_update();

CREATE TRIGGER payment_reconciliations_evidence_guard
  AFTER INSERT ON payment_reconciliations
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_reconciliations_evidence_guard();

CREATE TRIGGER payment_reconciliations_no_delete
  BEFORE DELETE ON payment_reconciliations
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_reconciliations_no_delete();

CREATE TRIGGER payment_reconciliations_no_replace
  BEFORE INSERT ON payment_reconciliations
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_reconciliations_no_replace();

CREATE TRIGGER payment_reconciliations_no_update
  BEFORE UPDATE ON payment_reconciliations
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_reconciliations_no_update();

CREATE TRIGGER payment_refund_events_evidence_guard
  AFTER INSERT ON payment_refund_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_refund_events_evidence_guard();

CREATE TRIGGER payment_refund_events_no_delete
  BEFORE DELETE ON payment_refund_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_refund_events_no_delete();

CREATE TRIGGER payment_refund_events_no_update
  BEFORE UPDATE ON payment_refund_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_refund_events_no_update();

CREATE TRIGGER payment_refunds_no_replace
  BEFORE INSERT ON payment_refund_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_payment_refunds_no_replace();

CREATE TRIGGER product_content_submissions_no_delete
  BEFORE DELETE ON product_content_submissions
  FOR EACH ROW EXECUTE FUNCTION fs_trg_product_content_submissions_no_delete();

CREATE TRIGGER product_content_submissions_no_update
  BEFORE UPDATE ON product_content_submissions
  FOR EACH ROW EXECUTE FUNCTION fs_trg_product_content_submissions_no_update();

CREATE TRIGGER product_image_order_events_no_delete
  BEFORE DELETE ON product_image_order_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_product_image_order_events_no_delete();

CREATE TRIGGER product_image_order_events_no_update
  BEFORE UPDATE ON product_image_order_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_product_image_order_events_no_update();

CREATE TRIGGER product_moderation_no_delete
  BEFORE DELETE ON product_moderation_history
  FOR EACH ROW EXECUTE FUNCTION fs_trg_product_moderation_no_delete();

CREATE TRIGGER product_moderation_no_update
  BEFORE UPDATE ON product_moderation_history
  FOR EACH ROW EXECUTE FUNCTION fs_trg_product_moderation_no_update();

CREATE TRIGGER product_submission_events_no_delete
  BEFORE DELETE ON product_submission_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_product_submission_events_no_delete();

CREATE TRIGGER product_submission_events_no_update
  BEFORE UPDATE ON product_submission_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_product_submission_events_no_update();

CREATE TRIGGER products_no_delete_with_active_reservation
  BEFORE DELETE ON products
  FOR EACH ROW EXECUTE FUNCTION fs_trg_products_no_delete_with_active_reservation();

CREATE TRIGGER products_no_delete_with_order_reference
  BEFORE DELETE ON products
  FOR EACH ROW EXECUTE FUNCTION fs_trg_products_no_delete_with_order_reference();

CREATE TRIGGER security_events_no_delete
  BEFORE DELETE ON security_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_security_events_no_delete();

CREATE TRIGGER security_events_no_update
  BEFORE UPDATE ON security_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_security_events_no_update();

CREATE TRIGGER unmatched_payment_events_evidence_guard
  AFTER INSERT ON unmatched_payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_unmatched_payment_events_evidence_guard();

CREATE TRIGGER unmatched_payment_events_identity_guard
  BEFORE INSERT ON unmatched_payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_unmatched_payment_events_identity_guard();

CREATE TRIGGER unmatched_payment_events_no_delete
  BEFORE DELETE ON unmatched_payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_unmatched_payment_events_no_delete();

CREATE TRIGGER unmatched_payment_events_no_replace
  BEFORE INSERT ON unmatched_payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_unmatched_payment_events_no_replace();

CREATE TRIGGER unmatched_payment_events_no_update
  BEFORE UPDATE ON unmatched_payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_unmatched_payment_events_no_update();

CREATE TRIGGER unmatched_payment_events_validate_insert
  BEFORE INSERT ON unmatched_payment_events
  FOR EACH ROW EXECUTE FUNCTION fs_trg_unmatched_payment_events_validate_insert();

CREATE TRIGGER user_notifications_read_only
  BEFORE UPDATE ON user_notifications
  FOR EACH ROW EXECUTE FUNCTION fs_trg_user_notifications_read_only();

