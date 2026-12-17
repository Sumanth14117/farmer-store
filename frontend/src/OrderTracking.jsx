import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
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
  getRefundIdempotencyKey,
  orderNextStep,
  orderProgressSteps,
  orderTimeline,
  trackingStatusLabel,
} from "./orderTrackingModel";
import {
  FULFILLMENT_SEQUENCE,
  fulfillmentEvents,
  fulfillmentStepState,
  multiFarmerProgress,
  trackingEventExplanation,
} from "./m22TrackingModel";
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
  if (event.event_type === "fulfillment_status_changed") {
    return `Fulfillment ${trackingStatusLabel(event.to_status)}`;
  }
  if (event.event_type === "payment_status_changed") {
    return `Payment ${trackingStatusLabel(event.to_status)}`;
  }
  return trackingStatusLabel(event.event_type);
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
      if (action === "cancel") {
        await requestOrderCancellation(id, {
          fulfillmentId,
          reason: reasons[`cancel-${fulfillmentId}`] || undefined,
        });
        setNotice("Cancellation request submitted.");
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
        setNotice(result.replayed
          ? "This refund request was already submitted. Its existing review status is shown below."
          : "Refund request submitted for review. This does not indicate that money has been returned.");
      }
      await load();
    } catch (err) {
      setError(err.message || "Unable to submit your request");
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <p className="page-state" role="status">Loading order details…</p>;
  if (error && !data) return <section className="content-page"><p className="state-error" role="alert">{error}</p><Link to="/orders">Back to orders</Link></section>;
  if (!data || !data.order) return <section className="content-page"><p className="state-error" role="alert">Order details are unavailable.</p></section>;

  const { order, trackingStatus, events = [], fulfillments = [], deliveryQuotes = [], cancellationRequests = [], refundRequests = [] } = data;
  const timeline = orderTimeline(events);
  const progress = multiFarmerProgress(fulfillments);
  const nextStep = orderNextStep(order, trackingStatus || order.status);
  const progressSteps = orderProgressSteps(order, trackingStatus || order.status);

  return <main className="content-page tracking-page">
    <p className="eyebrow"><Link to="/orders">My orders</Link> / Order #{order.id}</p>
    <div className="store-heading">
      <div><h1>Order #{order.id}</h1><p>Placed {formatOrderTimestamp(order.createdAt)}</p></div>
      <span className="status-pill">{trackingStatusLabel(trackingStatus || order.status)}</span>
    </div>
    {notice && <p className="state-success" role="status">{notice}</p>}
    {error && <p className="state-error" role="alert">{error}</p>}

    <section className={`tracking-section tracking-next-step tracking-next-step--${nextStep.tone}`} aria-labelledby="next-step-heading">
      <h2 id="next-step-heading">{nextStep.title}</h2>
      <p>{nextStep.body}</p>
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
          <span>{item.name} × {item.qty}</span><strong>{money(Number(item.price || 0) * Number(item.qty || 0))}</strong>
        </li>)}
      </ul> : <p className="empty-state">Item details are unavailable for this order.</p>}
    </section>

    <section className="tracking-section" aria-labelledby="tracking-timeline-heading">
      <h2 id="tracking-timeline-heading">Order timeline</h2>
      {timeline.length ? <ol className="order-timeline" aria-label="Chronological order events">
        {timeline.map(event => <li key={event.id}>
          <span className="timeline-marker" aria-hidden="true" />
          <div><strong>{eventLabel(event)}</strong><time dateTime={event.created_at?.includes("T") ? event.created_at : `${String(event.created_at || "").replace(" ", "T")}Z`}>{formatOrderTimestamp(event.created_at)}</time>
            <p className="timeline-explanation">{trackingEventExplanation(event.event_type)}</p>
            {event.details?.note && <p>{event.details.note}</p>}</div>
        </li>)}
      </ol> : <p className="empty-state">No tracking events have been recorded yet.</p>}
    </section>

    <section className="tracking-section" aria-labelledby="tracking-items-heading">
      <h2 id="tracking-items-heading">Items and fulfillment</h2>
      {fulfillments.length > 1 && <p className="fulfillment-progress-summary">
        {pluralize(progress.farmerCount, "farmer fulfillment")} · {progress.delivered} delivered · {progress.active} in progress
        {progress.cancelled > 0 ? ` · ${progress.cancelled} cancelled or rejected` : ""}
      </p>}
      {fulfillments.map(fulfillment => <article className="fulfillment-card" key={fulfillment.id}>
        <div className="order-heading">
          <div><h3>Farmer fulfillment</h3>
            <p>Updated {formatOrderTimestamp(fulfillment.updatedAt)}</p></div>
          <span className="status-pill">{trackingStatusLabel(fulfillment.status)}</span>
        </div>
        <p className="muted">{deliveryStatusExplanation(fulfillment.status)}</p>
        <ol className="fulfillment-progress" aria-label={`Progress for fulfillment ${fulfillment.id}`}>
          {FULFILLMENT_SEQUENCE.map(step => {
            const stepState = fulfillmentStepState(fulfillment.status, step);
            return <li key={step} className={`step-${stepState}`} aria-current={stepState === "current" ? "step" : undefined}>
              <span className="step-dot" aria-hidden="true" />
              <span>{trackingStatusLabel(step)}</span>
              <span className="sr-only">{stepState === "complete" ? " (complete)" : stepState === "current" ? " (current)" : " (not reached)"}</span>
            </li>;
          })}
        </ol>
        <ul className="tracking-items">{fulfillment.items.map((item, index) => <li key={`${item.productId ?? item.name}-${index}`}>
          <span>{item.name} × {item.qty}</span><strong>{money(Number(item.price) * Number(item.qty))}</strong>
        </li>)}</ul>
        {fulfillmentEvents(events, fulfillment.id).length > 0 && <details className="fulfillment-history">
          <summary>Status history for this fulfillment</summary>
          <ol className="order-timeline order-timeline-compact">{fulfillmentEvents(events, fulfillment.id).map(event => <li key={event.id}>
            <span className="timeline-marker" aria-hidden="true" />
            <div><strong>{eventLabel(event)}</strong><time>{formatOrderTimestamp(event.created_at)}</time></div>
          </li>)}</ol>
        </details>}
        {fulfillment.delivery && <section className="delivery-summary" aria-label="Delivery details">
          <h4>{fulfillment.delivery.method === "pickup" ? "Pickup" : "Delivery"}</h4>
          {fulfillment.delivery.method === "delivery" && fulfillment.delivery.distanceMeters !== null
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
          </>}
          {fulfillment.delivery.method === "pickup" && <PickupDetails details={fulfillment.delivery.pickupDetails} />}
        </section>}
        {fulfillment.dispatchedAt && <p><strong>Dispatched:</strong> {formatOrderTimestamp(fulfillment.dispatchedAt)}</p>}
        {fulfillment.deliveredAt && <p><strong>Delivered:</strong> {formatOrderTimestamp(fulfillment.deliveredAt)}</p>}
        {order.paymentStatus === "paid" && ["confirmed", "processing", "packed"].includes(fulfillment.status) &&
          !cancellationRequests.some(request => request.fulfillment_id === fulfillment.id && ["pending", "requested", "under_review"].includes(request.status)) &&
          <div className="tracking-request-form">
            <label htmlFor={`cancel-reason-${fulfillment.id}`}>Cancellation reason (optional)</label>
            <textarea id={`cancel-reason-${fulfillment.id}`} maxLength="500" value={reasons[`cancel-${fulfillment.id}`] || ""}
              onChange={event => setReasons(current => ({ ...current, [`cancel-${fulfillment.id}`]: event.target.value }))} />
            <button type="button" disabled={saving} onClick={() => submit("cancel", fulfillment.id)}>Request cancellation</button>
          </div>}
        {order.paymentStatus === "paid" && ["delivered", "cancelled"].includes(fulfillment.status) &&
          <div className="tracking-request-form">
            <label htmlFor={`refund-amount-${fulfillment.id}`}>Refund amount in rupees (optional; blank requests the remaining refundable amount)</label>
            <input id={`refund-amount-${fulfillment.id}`} type="number" min="0.01" step="0.01"
              value={refundAmounts[fulfillment.id] || ""}
              onChange={event => setRefundAmounts(current => ({ ...current, [fulfillment.id]: event.target.value }))} />
            <label htmlFor={`refund-reason-${fulfillment.id}`}>Refund reason (optional)</label>
            <textarea id={`refund-reason-${fulfillment.id}`} maxLength="500" value={reasons[`refund-${fulfillment.id}`] || ""}
              onChange={event => setReasons(current => ({ ...current, [`refund-${fulfillment.id}`]: event.target.value }))} />
            <button type="button" disabled={saving} onClick={() => submit("refund", fulfillment.id)}>Request refund review</button>
          </div>}
      </article>)}
      {deliveryQuotes.map((quote, index) => <article className="fulfillment-card" key={`delivery-quote-${index}`}>
        <h3>{quote.method === "pickup" ? "Selected pickup method" : "Selected delivery method"}</h3>
        {quote.distanceMeters !== null && <p>{(quote.distanceMeters / 1000).toFixed(1)} km straight-line distance; this is not road distance.</p>}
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
      <div><h2>Payment and total</h2><p>Payment: <strong>{trackingStatusLabel(order.paymentStatus)}</strong></p>
        <p>Order total: <strong>{money(order.total)}</strong></p>
        {order.couponCode && <p>Coupon {order.couponCode}: −{money((order.discountMinor || 0) / 100)}</p>}</div>
      <div><h2>Delivery address</h2><address>{order.address?.name}<br />{order.address?.street}<br />
        {order.address?.city} {order.address?.pincode}</address></div>
    </section>

    {(cancellationRequests.length > 0 || refundRequests.length > 0) && <section className="tracking-section">
      <h2>Cancellation and refund history</h2>
      {cancellationRequests.map(request => <article className="request-history-row" key={`cancel-${request.id}`}>
        <strong>Cancellation · {trackingStatusLabel(request.status)}</strong>
        <span>{formatOrderTimestamp(request.created_at)}</span>
        {request.reason && <p>Request reason: {request.reason}</p>}
        {request.decision_reason && <p>Decision: {request.decision_reason}</p>}
      </article>)}
      {refundRequests.map(request => <article className="request-history-row" key={`refund-${request.id}`}>
        <strong>Refund · {trackingStatusLabel(request.status)} · {money(request.amount_minor / 100)}</strong>
        <span>{formatOrderTimestamp(request.created_at)}</span>
        <p>Refund status is an administrative/provider record; completion is shown only after verified evidence.</p>
        {request.reason && <p>Reason: {request.reason}</p>}
      </article>)}
    </section>}
  </main>;
}
