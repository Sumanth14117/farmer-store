import { useCallback, useEffect, useState } from "react";
import {
  assignAdminLegacyFulfillment,
  getAdminOrderCancellations,
  getAdminPlatformFulfillments,
  getAdminRefundRequests,
  getAdminDeliveryExceptions,
  createAdminDeliveryException,
  resolveAdminDeliveryException,
  updateAdminDeliveryEta,
  reviewAdminCancellation,
  updateAdminPlatformFulfillment,
  updateAdminRefundRequest,
} from "./api";
import { FULFILLMENT_NEXT_STATUSES, formatOrderTimestamp, trackingStatusLabel } from "./orderTrackingModel";

const refundNext = {
  requested: ["under_review", "rejected"],
  under_review: ["approved", "rejected"],
  approved: ["processing", "rejected"],
  processing: ["failed"],
};

function money(amount, currency) {
  return new Intl.NumberFormat(undefined, { style: "currency", currency: currency || "INR" }).format(Number(amount || 0) / 100);
}

export default function AdminOrderRequests() {
  const [cancellations, setCancellations] = useState([]);
  const [refunds, setRefunds] = useState([]);
  const [platformFulfillments, setPlatformFulfillments] = useState([]);
  const [approvedFarmers, setApprovedFarmers] = useState([]);
  const [assignmentFarmers, setAssignmentFarmers] = useState({});
  const [deliveryExceptions, setDeliveryExceptions] = useState([]);
  const [exceptionFulfillmentId, setExceptionFulfillmentId] = useState("");
  const [status, setStatus] = useState("pending");
  const [reasons, setReasons] = useState({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const cancellationStatus = ["pending", "approved", "rejected"].includes(status) ? status : "all";
      const [cancellationData, refundData, platformData, exceptionData] = await Promise.all([
        getAdminOrderCancellations(cancellationStatus),
        getAdminRefundRequests(status === "all" ? "all" : status === "pending" ? "requested" : status),
        getAdminPlatformFulfillments(),
        getAdminDeliveryExceptions("all"),
      ]);
      setCancellations(["all", "pending", "approved", "rejected"].includes(status) ? cancellationData.requests || [] : []);
      setRefunds(refundData.requests || []);
      setPlatformFulfillments(platformData.fulfillments || []);
      setApprovedFarmers(platformData.farmers || []);
      setDeliveryExceptions(exceptionData.exceptions || []);
    } catch (err) {
      setError(err.message || "Unable to load order requests");
    } finally {
      setLoading(false);
    }
  }, [status]);

  useEffect(() => { load(); }, [load]);

  async function perform(key, callback) {
    setSaving(key);
    setError("");
    setNotice("");
    try {
      await callback();
      setNotice("Review decision saved.");
      await load();
    } catch (err) {
      setError(err.message || "Unable to save review decision");
    } finally {
      setSaving("");
    }
  }

  return <section className="content-page admin-order-requests">
    <h1>Cancellation and refund review</h1>
    <p>Refund completion is recorded only from verified provider evidence; administrators cannot mark money as returned here.</p>
    <label className="request-filter">Request status
      <select value={status} onChange={event => setStatus(event.target.value)}>
        <option value="pending">Awaiting review</option><option value="all">All requests</option>
        <option value="under_review">Under review</option><option value="approved">Approved</option>
        <option value="processing">Processing</option><option value="rejected">Rejected</option>
        <option value="failed">Failed</option><option value="completed">Completed</option>
      </select>
    </label>
    {notice && <p className="state-success" role="status">{notice}</p>}
    {error && <p className="state-error" role="alert">{error}</p>}
    {loading ? <p className="page-state" role="status">Loading review queue…</p> : <>
      <section className="tracking-section"><h2>Platform and unassigned fulfillment</h2>
        <p>Platform-owned work stays with admins. Legacy fulfillment without reliable ownership-at-purchase evidence remains admin-only unless an administrator explicitly assigns active work.</p>
        {platformFulfillments.length === 0 ? <p className="empty-state">No unassigned platform fulfillment is waiting.</p> :
          <div className="order-list">{platformFulfillments.map(({ fulfillment, order, items }) => <article className="farmer-order-card" key={fulfillment.id}>
            <header className="order-heading"><div><h3>Order #{order.id}</h3>
              <p>{trackingStatusLabel(order.paymentStatus)} · Placed {formatOrderTimestamp(order.createdAt)}</p>
              <p>{fulfillment.ownershipStatus === "legacy_unassigned"
                ? ["confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery"].includes(fulfillment.status)
                  ? "Historical ownership is ambiguous; no farmer can view this order unless an admin explicitly assigns its active fulfillment."
                  : "Historical ownership is ambiguous; this completed or inactive fulfillment remains admin-only."
                : "This fulfillment is assigned to the platform."}</p></div>
              <span className="status-pill">{trackingStatusLabel(fulfillment.status)}</span></header>
            <ul className="tracking-items">{items.map((item, index) => <li key={`${item.productId ?? item.name}-${index}`}>
              <span>{item.name} × {item.qty}</span><strong>{money(Math.round(Number(item.price) * 100) * Number(item.qty), "INR")}</strong>
            </li>)}</ul>
            <p><strong>Delivery:</strong> {order.address?.name}, {order.address?.street}, {order.address?.city} {order.address?.pincode}</p>
            {order.paymentStatus !== "paid" && <p className="state-warning">Verified payment is required before fulfillment progress can be recorded.</p>}
            <div className="tracking-actions">{order.paymentStatus === "paid" && (FULFILLMENT_NEXT_STATUSES[fulfillment.status] || []).map(next => <button type="button" key={next}
              disabled={saving === `platform-${fulfillment.id}`}
              onClick={() => perform(`platform-${fulfillment.id}`, () => updateAdminPlatformFulfillment(fulfillment.id, next))}>
              Mark {trackingStatusLabel(next).toLowerCase()}
            </button>)}</div>
            {fulfillment.ownershipStatus === "legacy_unassigned"
              && ["confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery"].includes(fulfillment.status) &&
              <div className="tracking-actions">
                <label>Assign active fulfillment to an approved farmer
                  <select value={assignmentFarmers[fulfillment.id] || ""}
                    onChange={event => setAssignmentFarmers(current => ({ ...current, [fulfillment.id]: event.target.value }))}>
                    <option value="">Select a farmer</option>
                    {approvedFarmers.map(farmer => <option key={farmer.id} value={farmer.id}>
                      {farmer.farm_name} (#{farmer.id})
                    </option>)}
                  </select>
                </label>
                <label>Assignment reason
                  <textarea maxLength="500" value={reasons[`assignment-${fulfillment.id}`] || ""}
                    onChange={event => setReasons(current => ({ ...current, [`assignment-${fulfillment.id}`]: event.target.value }))} />
                </label>
                <button type="button" disabled={saving === `assignment-${fulfillment.id}`
                  || !assignmentFarmers[fulfillment.id] || !reasons[`assignment-${fulfillment.id}`]?.trim()}
                  onClick={() => perform(`assignment-${fulfillment.id}`, () => assignAdminLegacyFulfillment(fulfillment.id, {
                    farmerUserId: Number(assignmentFarmers[fulfillment.id]),
                    reason: reasons[`assignment-${fulfillment.id}`].trim(),
                  }))}>
                  Assign to farmer
                </button>
              </div>}
          </article>)}</div>}
      </section>
      <section className="tracking-section"><h2>Delivery exceptions and corrections</h2>
        <p>Exceptions and ETA corrections are recorded in the order event history and notify the customer and assigned farmer. No carrier or live-location verification is implied.</p>
        <div className="tracking-actions">
          <label>Fulfillment ID<input type="number" min="1" value={exceptionFulfillmentId} onChange={event => setExceptionFulfillmentId(event.target.value)} /></label>
          <label>Exception reason<input maxLength="500" value={reasons.newDeliveryException || ""}
            onChange={event => setReasons(current => ({ ...current, newDeliveryException: event.target.value }))} /></label>
          <button type="button" disabled={!exceptionFulfillmentId || !reasons.newDeliveryException?.trim() || saving === "delivery-exception"}
            onClick={() => perform("delivery-exception", async () => {
              await createAdminDeliveryException(Number(exceptionFulfillmentId), reasons.newDeliveryException.trim());
              setExceptionFulfillmentId("");
              setReasons(current => ({ ...current, newDeliveryException: "" }));
            })}>Open delivery exception</button>
        </div>
        {deliveryExceptions.length === 0 ? <p className="empty-state">No delivery exceptions are recorded.</p> :
          <div className="order-list">{deliveryExceptions.map(exception => <article className="request-review-row" key={exception.id}>
            <h3>Order #{exception.order_id} · Fulfillment #{exception.fulfillment_id}</h3>
            <p>{trackingStatusLabel(exception.status)} · {exception.selected_method || "method unavailable"} · {trackingStatusLabel(exception.fulfillment_status)}</p>
            <p><strong>Reason:</strong> {exception.reason}</p>
            {exception.resolution && <p><strong>Resolution:</strong> {exception.resolution}</p>}
            <time>{formatOrderTimestamp(exception.created_at)}</time>
            {exception.status === "open" && <>
              {exception.earliest_at && <div className="tracking-actions">
                <label>Corrected earliest time<input type="datetime-local" value={reasons[`eta-start-${exception.fulfillment_id}`] || ""}
                  onChange={event => setReasons(current => ({ ...current, [`eta-start-${exception.fulfillment_id}`]: event.target.value }))} /></label>
                <label>Corrected latest time<input type="datetime-local" value={reasons[`eta-end-${exception.fulfillment_id}`] || ""}
                  onChange={event => setReasons(current => ({ ...current, [`eta-end-${exception.fulfillment_id}`]: event.target.value }))} /></label>
                <label>Correction reason<input maxLength="500" value={reasons[`eta-reason-${exception.fulfillment_id}`] || ""}
                  onChange={event => setReasons(current => ({ ...current, [`eta-reason-${exception.fulfillment_id}`]: event.target.value }))} /></label>
                <button type="button" disabled={saving === `eta-${exception.fulfillment_id}` || !reasons[`eta-start-${exception.fulfillment_id}`]
                  || !reasons[`eta-end-${exception.fulfillment_id}`] || !reasons[`eta-reason-${exception.fulfillment_id}`]?.trim()}
                  onClick={() => perform(`eta-${exception.fulfillment_id}`, () => updateAdminDeliveryEta(exception.fulfillment_id, {
                    earliestAt: new Date(reasons[`eta-start-${exception.fulfillment_id}`]).toISOString(),
                    latestAt: new Date(reasons[`eta-end-${exception.fulfillment_id}`]).toISOString(),
                    reason: reasons[`eta-reason-${exception.fulfillment_id}`].trim(),
                  }))}>Correct approximate ETA</button>
              </div>}
              <label>Resolution<textarea maxLength="500" value={reasons[`resolve-${exception.id}`] || ""}
                onChange={event => setReasons(current => ({ ...current, [`resolve-${exception.id}`]: event.target.value }))} /></label>
              <button type="button" disabled={saving === `resolve-${exception.id}` || (reasons[`resolve-${exception.id}`] || "").trim().length < 4}
                onClick={() => perform(`resolve-${exception.id}`, () => resolveAdminDeliveryException(exception.id, reasons[`resolve-${exception.id}`].trim()))}>Resolve exception</button>
            </>}
          </article>)}</div>}
      </section>
      <section className="tracking-section"><h2>Cancellation requests</h2>
        {cancellations.length === 0 ? <p className="empty-state">No cancellation requests in this view.</p> :
          <div className="order-list">{cancellations.map(request => <article className="request-review-row" key={`cancel-${request.id}`}>
            <div><h3>Order #{request.order_id} · Fulfillment #{request.fulfillment_id}</h3>
              <p>Customer #{request.customer_user_id} · Farmer #{request.farmer_user_id || "platform"}</p>
              <p>Request: {request.reason || "No reason provided"}</p>
              <p>Fulfillment status: {trackingStatusLabel(request.fulfillment_status)} · Request: {trackingStatusLabel(request.status)}</p>
              <time>{formatOrderTimestamp(request.created_at)}</time>
              {request.decision_reason && <p>Decision reason: {request.decision_reason}</p>}</div>
            {request.status === "pending" && <div className="tracking-actions">
              <label>Decision reason
                <textarea maxLength="500" value={reasons[`cancel-${request.id}`] || ""}
                  onChange={event => setReasons(current => ({ ...current, [`cancel-${request.id}`]: event.target.value }))} />
              </label>
              {["approved", "rejected"].map(decision => <button type="button" key={decision} disabled={saving === `cancel-${request.id}`}
                onClick={() => perform(`cancel-${request.id}`, () => reviewAdminCancellation(request.id, decision, reasons[`cancel-${request.id}`]))}>
                {decision === "approved" ? "Approve cancellation" : "Reject cancellation"}
              </button>)}
            </div>}
          </article>)}</div>}
      </section>
      <section className="tracking-section"><h2>Refund requests</h2>
        {refunds.length === 0 ? <p className="empty-state">No refund requests in this view.</p> :
          <div className="order-list">{refunds.map(request => <article className="request-review-row" key={`refund-${request.id}`}>
            <div><h3>Order #{request.order_id} · Refund #{request.id}</h3>
              <p>{money(request.amount_minor, request.currency)} · {trackingStatusLabel(request.status)} · Source: {request.source}</p>
              <p>{request.reason || "No reason provided"}</p><time>{formatOrderTimestamp(request.created_at)}</time>
              {request.decision_reason && <p>Decision reason: {request.decision_reason}</p>}
            </div>
            {(refundNext[request.status] || []).length > 0 && <div className="tracking-actions">
              <label>Decision reason
                <textarea maxLength="500" value={reasons[`refund-${request.id}`] || ""}
                  onChange={event => setReasons(current => ({ ...current, [`refund-${request.id}`]: event.target.value }))} />
              </label>
              {refundNext[request.status].map(next => <button type="button" key={next} disabled={saving === `refund-${request.id}`}
                onClick={() => perform(`refund-${request.id}`, () => updateAdminRefundRequest(request.id, next, reasons[`refund-${request.id}`]))}>
                Mark {trackingStatusLabel(next).toLowerCase()}
              </button>)}
            </div>}
          </article>)}</div>}
      </section>
    </>}
  </section>;
}
