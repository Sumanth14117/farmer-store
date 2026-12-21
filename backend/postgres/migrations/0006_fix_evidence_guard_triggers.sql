-- Fix evidence-guard triggers: they must set the corresponding FK column, not id.
-- id is an identity column and the check constraint requires exactly one FK to be set.

CREATE OR REPLACE FUNCTION public.fs_trg_payment_event_processing_outcomes_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(outcome_id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fs_trg_payment_events_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(payment_event_id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fs_trg_payment_provider_intents_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(intent_id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fs_trg_payment_reconciliations_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(reconciliation_id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fs_trg_payment_refund_events_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(refund_id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fs_trg_unmatched_payment_events_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO payment_evidence_guard(unmatched_event_id, created_at) VALUES (NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP));
  RETURN NEW;
END;
$$;