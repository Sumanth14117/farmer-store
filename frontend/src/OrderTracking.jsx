import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  cancelUnpaidOrder,
  confirmPickupCollection,
  getOrderTracking,
  requestOrderCancellation,
  requestOrderRefund,
} from "./api";
import {
  clearRefundIdempotencyKey,
  deliveryStatusExplanation,
  etaSourceLabel,
  etaStateLabel,
  etaStaleReasonLabel,
  formatOrderTimestamp,
  fulfillmentStatusLabel,
  getRefundIdempotencyKey,
  orderNextStep,
  orderProgressSteps,
  orderStatusTone,
  orderTimeline,
  pickupCollectionEligible,
  pickupReadinessHint,
  trackingStatusLabel,
} from "./orderTrackingModel";
import {
  FULFILLMENT_SEQUENCE,
  PICKUP_FULFILLMENT_SEQUENCE,
  fulfillmentEvents,
  fulfillmentStepState,
  multiFarmerProgress,
  trackingEventExplanation,
} from "./m22TrackingModel";
import {
  canCancelUnpaidOrder,
  cancellationEligibility,
  exceptionStateLabel,
  methodLabel,
  paymentStatusLabel,
  paymentStatusTone,
  refundEligibility,
  refundStatusNote,
} from "./orderHistoryModel";
import { pluralize } from "./pluralize.js";

function money(value) {
  return `₹${Number(value || 0).toFixed(2)}`;
}

function PickupDetails({ details }) {
  const address = typeof details?.pickupAddress === "string" ? details.pickupAddress.trim() : "";
  const instructions = typeof details?.pickupInstructions === "string" ? details.pickupInstructions.trim() : "";
  if (!address || !instructions) return <p className="muted">Pickup location and instructions are currently unavailable. Please contact the farmer for details.</p>;
  return <address><strong>Pickup location:</strong> {address}<br /><strong>Instructions:</strong> {instructions}</address>;
}

function eventLabel(event) {
  if (event.event_type === "delivery_eta_published") return "Approximate delivery window published";
  if (event.event_type === "delivery_eta_updated") return "Approximate delivery window updated";
  if (event.event_type === "delivery_exception_opened") return "Delivery exception recorded";
  if (event.event_type === "delivery_exception_resolved") return "Delivery exception resolved";
  if (event.event_type === "delivery_exception_reopened") return "Delivery exception reopened";
  if (event.event_type === "fulfillment_assigned") return "Fulfillment assigned";
  if (event.event_type === "fulfillment_reassigned") return "Fulfillment responsibility updated";
  if (event.event_type === "pickup_ready") return "Ready for pickup";
  if (event.event_type === "pickup_collected") return "Pickup collected";
  if (event.event_type === "order_confirmed" || event.event_type === "payment_captured") return "Payment confirmed";
  if (event.event_type === "fulfillment_status_changed") {
    return `Fulfillment ${trackingStatusLabel(event.to_status)}`;
  }
  if (event.event_type === "payment_status_changed") {
    return `Payment ${trackingStatusLabel(event.to_status)}`;
  }
  return trackingStatusLabel(event.event_type);
}

function DeliveryExceptions({ exceptions, title = "Delivery updates" }) {
  if (!Array.isArray(exceptions) || exceptions.length === 0) return null;
  return <div className="delivery-exceptions">
    <h5>{title}</h5>
    <ul>{exceptions.map((exception) => <li key={exception.id ?? `${exception.openedAt}-${exception.reason}`}>
      <span className={`status-pill status-pill--${exception.state === "resolved" ? "success" : "attention"}`}>{exceptionStateLabel(exception.state)}</span>
      <p>{exception.reason}</p>
      {exception.resolution && <p><strong>Resolution:</strong> {exception.resolution}</p>}
      <p className="muted">Recorded {formatOrderTimestamp(exception.openedAt)}{exception.resolvedAt ? ` · Resolved ${formatOrderTimestamp(exception.resolvedAt)}` : ""}</p>
    </li>)}</ul>
  </div>;
}

function ConfirmDialog({ action, onClose, onConfirm }) {
  if (!action) return null;
  return <div className="confirm-backdrop" role="presentation" onClick={(event) => {
    if (event.target === event.currentTarget && !action.busy) onClose();
  }}>
    <div className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="tracking-confirm-title">
      <h2 id="tracking-confirm-title">{action.title}</h2>
      <p>{action.body}</p>
      {action.error && <p className="state-error" role="alert">{action.error}</p>}
      <div className="confirm-actions">
        <button type="button" onClick={onClose} disabled={action.busy}>{action.closeLabel || "Go back"}</button>
        <button type="button" className="primary-button" onClick={onConfirm} disabled={action.busy}>
          {action.busy ? action.busyLabel || "Submitting…" : action.confirmLabel}
        </button>
      </div>
    </div>
  </div>;
}

export default function OrderTracking() {
  const { id } = useParams();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reasons, setReasons] = useState({});
  const [refundAmounts, setRefundAmounts] = useState({});
  const [confirmAction, setConfirmAction] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setData(await getOrderTracking(id));
    } catch (err) {
      setError(err.message || "Unable to load this order");
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  async function submit(action, fulfillmentId) {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      if (action === "cancel-unpaid") {
        const result = await cancelUnpaidOrder(id);
        setConfirmAction(null);
        setNotice(result?.replayed
          ? "This order was already cancelled."
          : "Order cancelled. Reserved stock and any coupon were released.");
        await load();
        return;
      }
      if (action === "cancel") {
        await requestOrderCancellation(id, {
          fulfillmentId,
          reason: reasons[`cancel-${fulfillmentId}`] || undefined,
        });
        setConfirmAction(null);
        setNotice("Cancellation request submitted. The farmer or support team will review it.");
      } else if (action === "pickup-collect") {
        const result = await confirmPickupCollection(id, fulfillmentId);
        setConfirmAction(null);
        setNotice(result?.replayed
          ? "This pickup was already marked as collected."
          : "Pickup collection confirmed.");
        await load();
        return;
      } else {
        const amountText = refundAmounts[fulfillmentId];
        let amountMinor;
        if (amountText) {
          const parsed = Number(amountText);
          if (!Number.isFinite(parsed) || parsed <= 0 || !/^\d+(\.\d{1,2})?$/.test(amountText)) {
            setError("Enter a valid refund amount with up to two decimal places.");
            return;
          }
          amountMinor = Math.round(parsed * 100);
        }
        const requestBody = {
          fulfillmentId,
          ...(amountMinor ? { amountMinor } : {}),
          reason: reasons[`refund-${fulfillmentId}`]?.trim() || undefined,
        };
        const pending = await getRefundIdempotencyKey({
          orderId: id,
          fulfillmentId,
          amountMinor: amountMinor ?? null,
          reason: requestBody.reason || null,
        });
        const result = await requestOrderRefund(id, requestBody, pending.key);
        clearRefundIdempotencyKey(pending.storageKey);
        setConfirmAction(null);
        setNotice(result.replayed
          ? "This refund request was already submitted. Its existing review status is shown below."
          : "Refund request submitted for review. This does not indicate that money has been returned.");
      }
      await load();
    } catch (err) {
      const message = err.message || "Unable to submit your request";
      if (confirmAction) {
        setConfirmAction((current) => current ? { ...current, busy: false, error: message } : current);
        if (err?.status === 409) await load();
      } else {
        setError(message);
      }
    } finally {
      setSaving(false);
    }
  }

  function openConfirm(action) {
    setConfirmAction({ ...action, busy: false, error: "" });
  }

  async function runConfirm() {
    if (!confirmAction || saving) return;
    setConfirmAction((current) => current ? { ...current, busy: true, error: "" } : current);
    await submit(confirmAction.kind, confirmAction.fulfillmentId);
  }

  if (loading) return <p className="page-state" role="status">Loading order details…</p>;
  if (error && !data) return <section className="content-page"><p className="state-error" role="alert">{error}</p><button type="button" onClick={() => load()} className="secondary-button">Try again</button> <Link to="/orders">Back to orders</Link></section>;
  if (!data || !data.order) return <section className="content-page"><p className="state-error" role="alert">Order details are unavailable.</p></section>;

  const {
    order,
    trackingStatus,
    events = [],
    fulfillments = [],
    deliveryQuotes = [],
    cancellationRequests = [],
    cancellationEvents = [],
    refundRequests = [],
    refundEvents = [],
  } = data;
  const orderStatus = trackingStatus || order.status;
  const timeline = orderTimeline(events);
  const progress = multiFarmerProgress(fulfillments);
  const methods = fulfillments.map((entry) => entry.delivery?.method).filter(Boolean);
  const pickupOnly = methods.length > 0 && methods.every((method) => method === "pickup");
  const nextStep = orderNextStep(order, orderStatus, pickupOnly ? "pickup" : null);
  const progressSteps = orderProgressSteps(order, orderStatus, pickupOnly ? "pickup" : null);
  const unpaidCancellable = canCancelUnpaidOrder(order);

  return <main className="content-page tracking-page">
    <p className="eyebrow"><Link to="/orders">My orders</Link> / Order #{order.id}</p>
    <div className="store-heading">
      <div><h1>Order #{order.id}</h1><p>Placed {formatOrderTimestamp(order.createdAt)}</p></div>
      <div className="order-badges">
        <span className={`status-pill status-pill--${orderStatusTone(orderStatus)}`}>{fulfillmentStatusLabel(orderStatus, pickupOnly ? "pickup" : null)}</span>
        <span className={`status-pill status-pill--${paymentStatusTone(order.paymentStatus)}`}>{paymentStatusLabel(order.paymentStatus)}</span>
      </div>
    </div>
    {notice && <p className="state-success" role="status">{notice}</p>}
    {error && <p className="state-error" role="alert">{error}</p>}

    <section className={`tracking-section tracking-next-step tracking-next-step--${nextStep.tone}`} aria-labelledby="next-step-heading">
      <h2 id="next-step-heading">{nextStep.title}</h2>
      <p>{nextStep.body}</p>
      {unpaidCancellable && <div className="tracking-actions">
        <p className="muted">This order is still awaiting payment, so no money has been taken. You can cancel it now and release the reserved stock and any coupon.</p>
        <button type="button" className="secondary-button order-cancel-button" onClick={() => openConfirm({
          kind: "cancel-unpaid",
          title: `Cancel order #${order.id}?`,
          body: "This order is waiting for payment. Cancelling releases the reserved stock and any coupon used on this order.",
          confirmLabel: "Cancel order",
          busyLabel: "Cancelling…",
          closeLabel: "Keep order",
        })}>Cancel order</button>
      </div>}
    </section>

    <section className="tracking-section" aria-labelledby="order-progress-heading">
      <h2 id="order-progress-heading">Order progress</h2>
      <ol className="order-progress" aria-label="Order progress">
        {progressSteps.map((step) => <li key={step.key} className={`step-${step.state}`} aria-current={step.state === "current" ? "step" : undefined}>
          <span className="step-dot" aria-hidden="true" />
          <span>{step.label}</span>
          <span className="sr-only">{step.state === "complete" ? " (complete)" : step.state === "current" ? " (current)" : " (not reached)"}</span>
        </li>)}
      </ol>
    </section>

    <section className="tracking-section" aria-labelledby="ordered-items-heading">
      <h2 id="ordered-items-heading">Ordered items</h2>
      {Array.isArray(order.items) && order.items.length ? <ul className="tracking-items">
        {order.items.map((item, index) => <li key={`${item.productId ?? item.name}-${index}`}>
          <span>{item.name} × {item.qty} <span className="muted">({money(item.price)} each)</span></span><strong>{money(Number(item.price || 0) * Number(item.qty || 0))}</strong>
        </li>)}
      </ul> : <p className="empty-state">Item details are unavailable for this order.</p>}
    </section>

    <section className="tracking-section" aria-labelledby="tracking-timeline-heading">
      <h2 id="tracking-timeline-heading">Order timeline</h2>
      {timeline.length ? <ol className="order-timeline" aria-label="Chronological order events">
        {timeline.map((event) => <li key={event.id}>
          <span className="timeline-marker" aria-hidden="true" />
          <div><strong>{eventLabel(event)}</strong><time dateTime={event.created_at?.includes("T") ? event.created_at : `${String(event.created_at || "").replace(" ", "T")}Z`}>{formatOrderTimestamp(event.created_at)}</time>
            <p className="timeline-explanation">{trackingEventExplanation(event.event_type)}</p>
            {event.details?.note && <p>{event.details.note}</p>}
            {event.details?.reason && <p><strong>Reason:</strong> {event.details.reason}</p>}
            {event.details?.resolution && <p><strong>Resolution:</strong> {event.details.resolution}</p>}</div>
        </li>)}
      </ol> : <p className="empty-state">No tracking events have been recorded yet.</p>}
    </section>

    <section className="tracking-section" aria-labelledby="tracking-items-heading">
      <h2 id="tracking-items-heading">Items and fulfillment</h2>
      {fulfillments.length > 1 && <p className="fulfillment-progress-summary">
        {pluralize(progress.farmerCount, "farmer fulfillment")} · {progress.delivered} {pickupOnly ? "collected" : "delivered"} · {progress.active} in progress
        {progress.cancelled > 0 ? ` · ${progress.cancelled} cancelled or rejected` : ""}
      </p>}
      {fulfillments.map((fulfillment) => {
        const eligibility = cancellationEligibility(fulfillment, cancellationRequests);
        const refund = refundEligibility(fulfillment, order);
        const method = fulfillment.delivery?.method || null;
        const pickupMode = method === "pickup";
        const statusText = fulfillmentStatusLabel(fulfillment.status, method);
        const sequence = pickupMode ? PICKUP_FULFILLMENT_SEQUENCE : FULFILLMENT_SEQUENCE;
        const displayName = typeof fulfillment.farmer?.displayName === "string" ? fulfillment.farmer.displayName.trim() : "";
        return <article className="fulfillment-card" key={fulfillment.id}>
          <div className="order-heading">
            <div><h3>Farmer fulfillment</h3>
              <p className="farmer-display">{displayName ? `Fulfilled by ${displayName}` : "Fulfilled by a local farmer"}</p>
              <p>Updated {formatOrderTimestamp(fulfillment.updatedAt)} · {methodLabel(method ? [method] : [])}</p></div>
            <span className={`status-pill status-pill--${orderStatusTone(fulfillment.status)}`}>{statusText}</span>
          </div>
          <p className="muted">{deliveryStatusExplanation(fulfillment.status, method)}</p>
          <ol className="fulfillment-progress" aria-label={`Progress for fulfillment ${fulfillment.id}`}>
            {sequence.map((step) => {
              const stepState = fulfillmentStepState(fulfillment.status, step, method);
              return <li key={step} className={`step-${stepState}`} aria-current={stepState === "current" ? "step" : undefined}>
                <span className="step-dot" aria-hidden="true" />
                <span>{fulfillmentStatusLabel(step, method)}</span>
                <span className="sr-only">{stepState === "complete" ? " (complete)" : stepState === "current" ? " (current)" : " (not reached)"}</span>
              </li>;
            })}
          </ol>
          <ul className="tracking-items">{fulfillment.items.map((item, index) => <li key={`${item.productId ?? item.name}-${index}`}>
            <span>{item.name} × {item.qty} <span className="muted">({money(item.price)} each)</span></span><strong>{money(Number(item.price) * Number(item.qty))}</strong>
          </li>)}</ul>
          {fulfillmentEvents(events, fulfillment.id).length > 0 && <details className="fulfillment-history">
            <summary>Status history for this fulfillment</summary>
            <ol className="order-timeline order-timeline-compact">{fulfillmentEvents(events, fulfillment.id).map((event) => <li key={event.id}>
              <span className="timeline-marker" aria-hidden="true" />
              <div><strong>{eventLabel(event)}</strong><time>{formatOrderTimestamp(event.created_at)}</time></div>
            </li>)}</ol>
          </details>}
          {fulfillment.delivery && <section className="delivery-summary" aria-label={fulfillment.delivery.method === "pickup" ? "Pickup details" : "Delivery details"}>
            <h4>{fulfillment.delivery.method === "pickup" ? "Pickup" : "Delivery"}</h4>
            {fulfillment.delivery.method === "delivery" && fulfillment.delivery.distanceMeters !== null && fulfillment.delivery.distanceMeters !== undefined
              && <p>{(fulfillment.delivery.distanceMeters / 1000).toFixed(1)} km straight-line distance; this is not road distance.</p>}
            {fulfillment.delivery.method === "delivery" && <>
              <p><strong>{etaStateLabel(fulfillment.delivery.etaState)}</strong> · {etaSourceLabel(fulfillment.delivery.etaSource)}</p>
              {["current", "stale", "completed"].includes(fulfillment.delivery.etaState) && fulfillment.delivery.earliestAt &&
                <p><strong>{fulfillment.delivery.etaState === "stale" ? "Last recorded window (stale)" : fulfillment.delivery.etaState === "completed" ? "Historical approximate window" : "Approximate delivery window (not guaranteed)"}:</strong> {formatOrderTimestamp(fulfillment.delivery.earliestAt)} – {formatOrderTimestamp(fulfillment.delivery.latestAt)} <span className="muted">(shown in your local time)</span></p>}
              {fulfillment.delivery.etaLastUpdatedAt && <p className="muted">Estimate last updated {formatOrderTimestamp(fulfillment.delivery.etaLastUpdatedAt)}.</p>}
              {fulfillment.delivery.etaState === "stale" && <p className="muted">{etaStaleReasonLabel(fulfillment.delivery.etaStaleReason)}</p>}
              {fulfillment.delivery.etaState === "unavailable" && <p className="muted">No estimate is available. No arrival time is inferred.</p>}
              {fulfillment.delivery.etaState === "invalid" && <p className="muted">The stored estimate could not be verified, so no arrival time is shown as current.</p>}
              {fulfillment.delivery.etaState === "completed" && <p className="muted">{deliveryStatusExplanation(fulfillment.status)}</p>}
              <DeliveryExceptions exceptions={fulfillment.delivery.exceptions} />
            </>}
            {fulfillment.delivery.method === "pickup" && <>
              <p><strong>Pickup status:</strong> {statusText}</p>
              <p className="muted">{pickupReadinessHint(fulfillment.status)}</p>
              <PickupDetails details={fulfillment.delivery.pickupDetails} />
              <DeliveryExceptions exceptions={fulfillment.delivery.exceptions} title="Pickup updates" />
              {pickupCollectionEligible(fulfillment, order) && <div className="tracking-actions pickup-collection">
                <button type="button" disabled={saving} onClick={() => openConfirm({
                  kind: "pickup-collect",
                  fulfillmentId: fulfillment.id,
                  title: "Confirm pickup collected?",
                  body: `Confirm that you collected this pickup for order #${order.id}. This marks the pickup as collected and cannot be undone.`,
                  confirmLabel: "Confirm collection",
                  busyLabel: "Confirming…",
                })}>Confirm pickup collected</button>
              </div>}
            </>}
          </section>}
          {fulfillment.dispatchedAt && method !== "pickup" && <p><strong>Dispatched:</strong> {formatOrderTimestamp(fulfillment.dispatchedAt)}</p>}
          {fulfillment.deliveredAt && <p><strong>{method === "pickup" ? "Collected" : "Delivered"}:</strong> {formatOrderTimestamp(fulfillment.deliveredAt)}</p>}

          {order.paymentStatus === "paid" && eligibility.eligible && <div className="tracking-request-form">
            <p className="muted">Cancellation requests are reviewed by the farmer or support team. Approved cancellations may create a separate refund request for review.</p>
            <label htmlFor={`cancel-reason-${fulfillment.id}`}>Cancellation reason (optional)</label>
            <textarea id={`cancel-reason-${fulfillment.id}`} maxLength="500" value={reasons[`cancel-${fulfillment.id}`] || ""}
              onChange={(event) => setReasons((current) => ({ ...current, [`cancel-${fulfillment.id}`]: event.target.value }))} />
            <button type="button" disabled={saving} onClick={() => openConfirm({
              kind: "cancel",
              fulfillmentId: fulfillment.id,
              title: "Request cancellation?",
              body: `This sends a cancellation request for this fulfillment of order #${order.id}. The farmer or support team must approve it. Any refund is handled separately.`,
              confirmLabel: "Request cancellation",
              busyLabel: "Submitting…",
            })}>Request cancellation</button>
          </div>}
          {order.paymentStatus === "paid" && !eligibility.eligible && <p className="muted request-policy-note">{eligibility.reason}</p>}
          {order.paymentStatus === "paid" && refund.eligible && <div className="tracking-request-form">
            <p className="muted">Refund requests need review. A request is not a refund, and money is shown as returned only after verified refund evidence is recorded.</p>
            <label htmlFor={`refund-amount-${fulfillment.id}`}>Refund amount in rupees (optional; blank requests the remaining refundable amount)</label>
            <input id={`refund-amount-${fulfillment.id}`} type="number" min="0.01" step="0.01"
              value={refundAmounts[fulfillment.id] || ""}
              onChange={(event) => setRefundAmounts((current) => ({ ...current, [fulfillment.id]: event.target.value }))} />
            <label htmlFor={`refund-reason-${fulfillment.id}`}>Refund reason (optional)</label>
            <textarea id={`refund-reason-${fulfillment.id}`} maxLength="500" value={reasons[`refund-${fulfillment.id}`] || ""}
              onChange={(event) => setReasons((current) => ({ ...current, [`refund-${fulfillment.id}`]: event.target.value }))} />
            <button type="button" disabled={saving} onClick={() => openConfirm({
              kind: "refund",
              fulfillmentId: fulfillment.id,
              title: "Request a refund review?",
              body: "This submits a refund request for review. It does not return money immediately. Completion is shown only after verified refund evidence is recorded.",
              confirmLabel: "Request refund review",
              busyLabel: "Submitting…",
            })}>Request refund review</button>
          </div>}
          {order.paymentStatus === "paid" && !refund.eligible && fulfillments.length && ["delivered", "cancelled", "rejected"].includes(fulfillment.status)
            && <p className="muted request-policy-note">{refund.reason}</p>}
        </article>;
      })}
      {deliveryQuotes.map((quote, index) => <article className="fulfillment-card" key={`delivery-quote-${index}`}>
        <h3>{quote.method === "pickup" ? "Selected pickup method" : "Selected delivery method"}</h3>
        {quote.distanceMeters !== null && quote.distanceMeters !== undefined && <p>{(quote.distanceMeters / 1000).toFixed(1)} km straight-line distance; this is not road distance.</p>}
        {quote.method === "delivery" && <>
          <p><strong>{etaStateLabel(quote.etaState)}</strong> · {etaSourceLabel(quote.etaSource)}</p>
          {quote.etaState === "current" && quote.earliestAt
            ? <p><strong>Approximate delivery window (not guaranteed):</strong> {formatOrderTimestamp(quote.earliestAt)} – {formatOrderTimestamp(quote.latestAt)} <span className="muted">(shown in your local time)</span></p>
            : <p className="muted">{quote.etaState === "stale" ? etaStaleReasonLabel(quote.etaStaleReason) : "No reliable current arrival time is available."}</p>}
          {quote.etaLastUpdatedAt && <p className="muted">Estimate last updated {formatOrderTimestamp(quote.etaLastUpdatedAt)}.</p>}
        </>}
        {quote.method === "pickup" && <PickupDetails details={quote.pickupDetails} />}
      </article>)}
    </section>

    <section className="tracking-section tracking-details">
      <div><h2>Payment and total</h2><p>Payment: <strong>{paymentStatusLabel(order.paymentStatus)}</strong></p>
        <p>Order total: <strong>{money(order.total)}</strong></p>
        {order.couponCode && <p>Coupon {order.couponCode}: −{money((order.discountMinor || 0) / 100)}</p>}</div>
      {pickupOnly ? <div><h2>Pickup</h2><p className="muted">Collect this order from the pickup location shown in its pickup fulfillment above.</p></div>
        : <div><h2>Delivery address</h2><address>{order.address?.name}<br />{order.address?.street}<br />
          {order.address?.city} {order.address?.pincode}</address></div>}
    </section>

    {(cancellationRequests.length > 0 || refundRequests.length > 0) && <section className="tracking-section" aria-labelledby="request-history-heading">
      <h2 id="request-history-heading">Cancellation and refund history</h2>
      {cancellationRequests.map((request) => {
        const history = Array.isArray(cancellationEvents) ? cancellationEvents.filter((event) => Number(event.request_id) === Number(request.id)) : [];
        return <article className="request-history-row" key={`cancel-${request.id}`}>
          <div className="request-history-heading">
            <strong>Cancellation · {trackingStatusLabel(request.status)}</strong>
            <span className={`status-pill status-pill--${orderStatusTone(request.status)}`}>{trackingStatusLabel(request.status)}</span>
          </div>
          <span className="muted">Requested {formatOrderTimestamp(request.created_at)}{request.decided_at ? ` · Decided ${formatOrderTimestamp(request.decided_at)}` : ""}</span>
          {request.reason && <p>Request reason: {request.reason}</p>}
          {request.decision_reason && <p>Decision: {request.decision_reason}</p>}
          {request.decided_by_role && <p className="muted">Decided by: {request.decided_by_role === "farmer" ? "Farmer" : request.decided_by_role === "admin" ? "Support team" : trackingStatusLabel(request.decided_by_role)}</p>}
          {history.length > 0 && <ol className="request-event-history">
            {history.map((event, index) => <li key={`${event.event_type}-${event.created_at}-${index}`}>
              {trackingStatusLabel(event.event_type)} · {formatOrderTimestamp(event.created_at)}{event.reason ? ` — ${event.reason}` : ""}
            </li>)}
          </ol>}
        </article>;
      })}
      {refundRequests.map((request) => {
        const history = Array.isArray(refundEvents) ? refundEvents.filter((event) => Number(event.refund_request_id) === Number(request.id)) : [];
        return <article className="request-history-row" key={`refund-${request.id}`}>
          <div className="request-history-heading">
            <strong>Refund · {trackingStatusLabel(request.status)} · {money(request.amount_minor / 100)}</strong>
            <span className={`status-pill status-pill--${orderStatusTone(request.status)}`}>{trackingStatusLabel(request.status)}</span>
          </div>
          <span className="muted">Requested {formatOrderTimestamp(request.created_at)}{request.completed_at ? ` · Completed ${formatOrderTimestamp(request.completed_at)}` : ""}</span>
          <p>{refundStatusNote(request.status)}</p>
          {request.reason && <p>Reason: {request.reason}</p>}
          {request.decision_reason && <p>Decision: {request.decision_reason}</p>}
          {history.length > 0 && <ol className="request-event-history">
            {history.map((event, index) => <li key={`${event.to_status}-${event.created_at}-${index}`}>
              {trackingStatusLabel(event.to_status || event.event_type)} · {formatOrderTimestamp(event.created_at)}{event.reason ? ` — ${event.reason}` : ""}
            </li>)}
          </ol>}
        </article>;
      })}
    </section>}

    <ConfirmDialog
      action={confirmAction}
      onClose={() => { if (confirmAction && !confirmAction.busy) setConfirmAction(null); }}
      onConfirm={runConfirm}
    />
  </main>;
}
