import { useCallback, useEffect, useState } from "react";
import {
  acceptFarmerFulfillment,
  getFarmerOrders,
  rejectFarmerFulfillment,
  reportFarmerDeliveryException,
  reviewFarmerCancellation,
  updateFarmerFulfillment,
  updateFarmerDeliveryEta,
} from "./api";
import { deliveryStatusExplanation, etaSourceLabel, etaStateLabel, etaStaleReasonLabel,
  FULFILLMENT_NEXT_STATUSES, formatOrderTimestamp, fulfillmentActionLabel, fulfillmentNextStatuses,
  fulfillmentStatusLabel, trackingStatusLabel } from "./orderTrackingModel";
import FarmerDeliverySettings from "./FarmerDeliverySettings";

function money(value) {
  return `₹${Number(value || 0).toFixed(2)}`;
}

function hoursSince(value) {
  if (!value) return null;
  const iso = String(value).includes("T") ? String(value) : `${String(value).replace(" ", "T")}Z`;
  const time = Date.parse(iso);
  return Number.isFinite(time) ? Math.max(0, Math.floor((Date.now() - time) / 3600000)) : null;
}

function pendingSummary(fulfillment, method) {
  if (fulfillment.status === "confirmed" && !fulfillment.acceptedAt) return "Pending farmer acceptance";
  if (fulfillment.status === "confirmed") return "Accepted — ready to start";
  if (fulfillment.status === "processing") return method === "pickup" ? "Preparing pickup" : "Preparing order";
  if (fulfillment.status === "packed") return method === "pickup" ? "Ready for pickup — waiting for collection" : "Packed — waiting for dispatch";
  if (["dispatched", "in_transit", "out_for_delivery"].includes(fulfillment.status)) return "Out for delivery";
  if (fulfillment.status === "delivered") return method === "pickup" ? "Collected" : "Delivery completed";
  if (fulfillment.status === "cancelled" || fulfillment.status === "rejected") return "Closed";
  return "";
}

export default function FarmerOrders() {
  const [orders, setOrders] = useState([]);
  const [search, setSearch] = useState("");
  const [methodFilter, setMethodFilter] = useState("all");
  const [filters, setFilters] = useState({ status: "all", from: "", to: "" });
  const [applied, setApplied] = useState({ status: "all", from: "", to: "" });
  const [decisionReasons, setDecisionReasons] = useState({});
  const [exceptionReasons, setExceptionReasons] = useState({});
  const [etaDrafts, setEtaDrafts] = useState({});
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await getFarmerOrders(applied);
      setOrders(Array.isArray(result.orders) ? result.orders : []);
    } catch (err) {
      setError(err.message || "Unable to load farmer orders");
    } finally {
      setLoading(false);
    }
  }, [applied]);

  useEffect(() => { load(); }, [load]);

  const filteredOrders = orders.filter(orderRow => {
    const query = search.trim().toLowerCase();
    if (query) {
      const haystack = [orderRow.order?.id, ...(Array.isArray(orderRow.items) ? orderRow.items.map(item => item.name) : [])].join(" ").toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    if (methodFilter !== "all" && orderRow.fulfillment?.delivery?.method !== methodFilter) return false;
    return true;
  });

  const summaryCounts = orders.reduce((counts, { fulfillment }) => {
    const status = fulfillment?.status;
    if (status === "confirmed") counts.awaiting += 1;
    else if (["accepted", "packed", "ready_for_pickup"].includes(status)) counts.inProgress += 1;
    else if (status === "out_for_delivery" || status === "dispatched") counts.ready += 1;
    else if (status === "delivered" || status === "completed") counts.completed += 1;
    else if (status === "cancelled" || status === "rejected") counts.exceptions += 1;
    return counts;
  }, { awaiting: 0, inProgress: 0, ready: 0, completed: 0, exceptions: 0 });

  async function perform(id, action) {
    setSavingId(id);
    setError("");
    setNotice("");
    try {
      await action();
      setNotice("Order update saved.");
      await load();
    } catch (err) {
      setError(err.message || "Unable to update this order. Reload and retry if it changed.");
    } finally {
      setSavingId(null);
    }
  }

  return <section className="content-page farmer-orders">
    <h1>Farmer order management</h1>
    <p>Only items assigned to your farmer account are shown. Customer contact details and payment evidence are not exposed.</p>
    <div className="stats-grid farmer-summary">
      <article className="stat-card"><span>Awaiting action</span><strong>{summaryCounts.awaiting}</strong></article>
      <article className="stat-card"><span>In progress</span><strong>{summaryCounts.inProgress}</strong></article>
      <article className="stat-card"><span>Ready / dispatched</span><strong>{summaryCounts.ready}</strong></article>
      <article className="stat-card"><span>Completed</span><strong>{summaryCounts.completed}</strong></article>
      <article className="stat-card"><span>Cancelled / exceptions</span><strong>{summaryCounts.exceptions}</strong></article>
    </div>
    <div className="farmer-product-toolbar" role="search" aria-label="Order search and filters">
      <label className="farmer-field">Search orders
        <input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Order ID or product name" />
      </label>
      <label className="farmer-field">Fulfillment method
        <select value={methodFilter} onChange={event => setMethodFilter(event.target.value)}>
          <option value="all">All methods</option>
          <option value="delivery">Delivery</option>
          <option value="pickup">Pickup</option>
        </select>
      </label>
    </div>
    <p className="page-state" role="status" aria-live="polite">{loading ? "Loading orders…" : `Showing ${filteredOrders.length} of ${orders.length} total orders`}</p>
    <FarmerDeliverySettings />
    <form className="order-filter-form" onSubmit={event => { event.preventDefault(); setApplied(filters); }}>
      <label>Status<select value={filters.status} onChange={event => setFilters(current => ({ ...current, status: event.target.value }))}>
        <option value="all">All statuses</option>
        {Object.keys(FULFILLMENT_NEXT_STATUSES).flatMap(status => [status, ...FULFILLMENT_NEXT_STATUSES[status]]).filter((status, index, list) => list.indexOf(status) === index)
          .map(status => <option key={status} value={status}>{trackingStatusLabel(status)}</option>)}
        <option value="delivered">Delivered</option><option value="cancelled">Cancelled</option><option value="rejected">Rejected</option>
      </select></label>
      <label>From date<input type="date" value={filters.from} onChange={event => setFilters(current => ({ ...current, from: event.target.value }))} /></label>
      <label>To date<input type="date" value={filters.to} onChange={event => setFilters(current => ({ ...current, to: event.target.value }))} /></label>
      <button className="primary-button" type="submit">Apply filters</button>
    </form>
    {notice && <p role="status" className="state-success">{notice}</p>}
    {error && <p role="alert" className="state-error">{error}</p>}
    {loading ? <p className="page-state" role="status">Loading orders…</p> :
      orders.length === 0 ? <p className="empty-state">No orders match these filters.</p> :
      filteredOrders.length === 0 ? <p className="empty-state">No orders match this search. <button type="button" className="text-button" onClick={() => { setSearch(""); setMethodFilter("all"); }}>Clear search</button></p> :
        <div className="order-list">{filteredOrders.map(({ fulfillment, order, items, cancellationRequests = [], refundRequests = [], statusEvents = [], deliveryExceptions = [] }) => {
          const canAccept = order.paymentStatus === "paid" && fulfillment.status === "confirmed" && !fulfillment.acceptedAt;
          const method = fulfillment.delivery?.method || null;
          const pickupMode = method === "pickup";
          const actions = order.paymentStatus === "paid" ? fulfillmentNextStatuses(fulfillment.status, method) : [];
          const openException = deliveryExceptions.find((entry) => entry.status === "open");
          const activeStatus = ["confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery"].includes(fulfillment.status);
          const ageHours = hoursSince(fulfillment.updatedAt || order.createdAt);
          const overdue = Boolean(activeStatus && ageHours !== null && ageHours >= 24);
          const pickupDetails = fulfillment.delivery?.pickupDetails;
          return <article className={`farmer-order-card${overdue ? " farmer-order-card--overdue" : ""}`} key={fulfillment.id}>
            <header className="order-heading"><div><h2>Order #{order.id}</h2>
              <p>Placed {formatOrderTimestamp(order.createdAt)} · {trackingStatusLabel(order.paymentStatus)} · {pickupMode ? "Pickup" : method === "delivery" ? "Delivery" : "Legacy method"}</p></div>
              <span className="status-pill">{fulfillmentStatusLabel(fulfillment.status, method)}</span></header>
            <p className="muted">{deliveryStatusExplanation(fulfillment.status, method)}</p>
            <p className={`farmer-order-pending${overdue ? " state-warning" : " muted"}`}>{pendingSummary(fulfillment, method)}{activeStatus && ageHours !== null ? ` · ${ageHours < 1 ? "under 1 hour" : `${ageHours} ${ageHours === 1 ? "hour" : "hours"}`} in current state` : ""}{overdue ? " — overdue action needed" : ""}</p>
            <ul className="tracking-items">{items.map((item, index) => <li key={`${item.productId ?? item.name}-${index}`}>
              <span>{item.name} × {item.qty}</span><strong>{money(Number(item.price) * Number(item.qty))}</strong>
            </li>)}</ul>
            {pickupMode
              ? <div className="farmer-pickup-details"><p><strong>Pickup location:</strong> {pickupDetails?.pickupAddress || "Pickup location unavailable"}</p>
                {pickupDetails?.pickupInstructions && <p><strong>Pickup instructions:</strong> {pickupDetails.pickupInstructions}</p>}</div>
              : <p className="farmer-delivery-address"><strong>Delivery:</strong> {order.address?.name}, {order.address?.street}, {order.address?.city} {order.address?.pincode}</p>}
            {fulfillment.delivery?.method === "delivery" && <div className="request-review-row">
              <strong>Delivery estimate</strong>
              {fulfillment.delivery.distanceMeters !== null && <p>{(fulfillment.delivery.distanceMeters / 1000).toFixed(1)} km straight-line distance (not road distance).</p>}
              <p><strong>{etaStateLabel(fulfillment.delivery.etaState)}</strong> · {etaSourceLabel(fulfillment.delivery.etaSource)}</p>
              {["current", "stale", "completed"].includes(fulfillment.delivery.etaState) && fulfillment.delivery.earliestAt &&
                <p>{fulfillment.delivery.etaState === "stale" ? "Last recorded window (stale)" : "Approximate window, not guaranteed"}: {formatOrderTimestamp(fulfillment.delivery.earliestAt)} – {formatOrderTimestamp(fulfillment.delivery.latestAt)} <span className="muted">(local time)</span></p>}
              {fulfillment.delivery.etaLastUpdatedAt && <p className="muted">Last updated {formatOrderTimestamp(fulfillment.delivery.etaLastUpdatedAt)}.</p>}
              {fulfillment.delivery.etaState === "stale" && <p className="muted">{etaStaleReasonLabel(fulfillment.delivery.etaStaleReason)}</p>}
              {["unavailable", "invalid"].includes(fulfillment.delivery.etaState) && <p className="muted">No reliable current arrival time is available.</p>}
              {fulfillment.delivery.earliestAt && <div className="tracking-actions">
                <label>New approximate earliest time<input type="datetime-local" value={etaDrafts[fulfillment.id]?.earliestLocal || ""}
                  onChange={event => setEtaDrafts(current => ({ ...current, [fulfillment.id]: { ...current[fulfillment.id], earliestLocal: event.target.value } }))} /></label>
                <label>New approximate latest time<input type="datetime-local" value={etaDrafts[fulfillment.id]?.latestLocal || ""}
                  onChange={event => setEtaDrafts(current => ({ ...current, [fulfillment.id]: { ...current[fulfillment.id], latestLocal: event.target.value } }))} /></label>
                <label>Reason for ETA change<input maxLength="500" value={etaDrafts[fulfillment.id]?.reason || ""}
                  onChange={event => setEtaDrafts(current => ({ ...current, [fulfillment.id]: { ...current[fulfillment.id], reason: event.target.value } }))} /></label>
                <button type="button" disabled={savingId === fulfillment.id
                  || !etaDrafts[fulfillment.id]?.earliestLocal || !etaDrafts[fulfillment.id]?.latestLocal
                  || !etaDrafts[fulfillment.id]?.reason?.trim()}
                  onClick={() => perform(fulfillment.id, () => updateFarmerDeliveryEta(fulfillment.id, {
                    earliestAt: new Date(etaDrafts[fulfillment.id].earliestLocal).toISOString(),
                    latestAt: new Date(etaDrafts[fulfillment.id].latestLocal).toISOString(),
                    reason: etaDrafts[fulfillment.id].reason.trim(),
                  }))}>Update approximate ETA</button>
              </div>}
            </div>}
            <p className="muted">Farmer fulfillment updated {formatOrderTimestamp(fulfillment.updatedAt)}</p>
            {order.paymentStatus === "paid" && actions.length > 0 && <p className="muted">Allowed next step: {actions.map((next) => fulfillmentStatusLabel(next, method)).join(" or ")}. A duplicate or out-of-order update is rejected by the server.</p>}
            {deliveryExceptions.length > 0 && <div className="request-review-row farmer-exceptions">
              <strong>{pickupMode ? "Pickup updates" : "Delivery exceptions"}</strong>
              {deliveryExceptions.map((entry) => <div className="farmer-exception-row" key={entry.id}>
                <p><span className={`status-pill status-pill--${entry.status === "resolved" ? "success" : "attention"}`}>{entry.status === "resolved" ? "Resolved" : entry.status === "open" ? "Open" : String(entry.status).replaceAll("_", " ")}</span> {entry.reason}</p>
                {entry.resolution && <p><strong>Resolution:</strong> {entry.resolution}</p>}
                <p className="muted">Reported {formatOrderTimestamp(entry.createdAt)}{entry.resolvedAt ? ` · Resolved ${formatOrderTimestamp(entry.resolvedAt)}` : ""}</p>
              </div>)}
            </div>}
            {statusEvents.length > 0 && <details className="fulfillment-history">
              <summary>Status history ({statusEvents.length})</summary>
              <ol className="order-timeline order-timeline-compact">{statusEvents.map(event => <li key={event.id}>
                <span className="timeline-marker" aria-hidden="true" />
                <div><strong>{fulfillmentStatusLabel(event.toStatus || event.eventType, method)}</strong>
                  <time>{formatOrderTimestamp(event.createdAt)}</time>
                  {event.details?.reason && <p>{event.details.reason}</p>}</div>
              </li>)}</ol>
            </details>}
            {order.paymentStatus !== "paid" && <p className="state-warning">Fulfillment actions are unavailable until payment is verified.</p>}
            <div className="tracking-actions">
              {canAccept && <button type="button" disabled={savingId === fulfillment.id}
                onClick={() => { if (!window.confirm("Accept this order?")) return; perform(fulfillment.id, () => acceptFarmerFulfillment(fulfillment.id)); }}>Accept order</button>}
              {canAccept && <button type="button" disabled={savingId === fulfillment.id}
                onClick={() => { if (!window.confirm("Reject this order?")) return; perform(fulfillment.id, () => rejectFarmerFulfillment(fulfillment.id, decisionReasons[`reject-${fulfillment.id}`])); }}>Reject order</button>}
              {order.paymentStatus === "paid" && actions.map(status => <button type="button" key={status} disabled={savingId === fulfillment.id}
                onClick={() => { const label = fulfillmentActionLabel(status, method); if (!window.confirm(`${label} for order #${order.id}?`)) return; perform(fulfillment.id, () => updateFarmerFulfillment(fulfillment.id, status)); }}>
                {fulfillmentActionLabel(status, method)}
              </button>)}
            </div>
            {order.paymentStatus === "paid" && activeStatus && !openException && <div className="farmer-exception-report tracking-request-form">
              <label htmlFor={`farmer-exception-${fulfillment.id}`}>{pickupMode ? "Report a pickup collection issue" : "Report a delivery issue"}</label>
              <textarea id={`farmer-exception-${fulfillment.id}`} maxLength="500" value={exceptionReasons[fulfillment.id] || ""}
                placeholder="Describe the delay, address or access problem, customer unavailability, or failed attempt"
                onChange={event => setExceptionReasons(current => ({ ...current, [fulfillment.id]: event.target.value }))} />
              <button type="button" disabled={savingId === fulfillment.id || (exceptionReasons[fulfillment.id] || "").trim().length < 4}
                onClick={() => { if (!window.confirm("Report this issue to the customer and support team?")) return; perform(fulfillment.id, async () => { const result = await reportFarmerDeliveryException(fulfillment.id, exceptionReasons[fulfillment.id].trim()); setExceptionReasons(current => ({ ...current, [fulfillment.id]: "" })); return result; }); }}>
                {pickupMode ? "Report pickup issue" : "Report delivery issue"}
              </button>
              <p className="muted">The reason is shared with the customer and support team. Do not include private contact details.</p>
            </div>}
            {openException && <p className="state-warning">An open {pickupMode ? "pickup" : "delivery"} issue is waiting for review. Support can resolve or reassign this order.</p>}
            {canAccept && <label className="decision-reason">Rejection reason (optional)
              <textarea maxLength="500" value={decisionReasons[`reject-${fulfillment.id}`] || ""}
                onChange={event => setDecisionReasons(current => ({ ...current, [`reject-${fulfillment.id}`]: event.target.value }))} />
            </label>}
            {cancellationRequests.map(request => <div className="request-review-row" key={request.id}>
              <div><strong>Cancellation request · {trackingStatusLabel(request.status)}</strong>
                <p>{request.reason || "No reason provided"}</p><time>{formatOrderTimestamp(request.created_at)}</time>
                {request.decision_reason && <p>Decision: {request.decision_reason}</p>}</div>
              {request.status === "pending" && <div className="tracking-actions">
                <label>Decision reason (required to reject)
                  <input value={decisionReasons[`cancel-${request.id}`] || ""} maxLength="500"
                    onChange={event => setDecisionReasons(current => ({ ...current, [`cancel-${request.id}`]: event.target.value }))} />
                </label>
                <button type="button" disabled={savingId === request.id}
                  onClick={() => { if (!window.confirm("Approve this cancellation request?")) return; perform(request.id, () => reviewFarmerCancellation(request.id, "approved", decisionReasons[`cancel-${request.id}`])); }}>Approve cancellation</button>
                <button type="button" disabled={savingId === request.id || !decisionReasons[`cancel-${request.id}`]?.trim()}
                  onClick={() => { if (!window.confirm("Reject this cancellation request?")) return; perform(request.id, () => reviewFarmerCancellation(request.id, "rejected", decisionReasons[`cancel-${request.id}`])); }}>Reject cancellation</button>
              </div>}
            </div>)}
            {refundRequests.length > 0 && <div className="request-review-row"><strong>Refund status</strong>
              {refundRequests.map(request => <p key={request.id}>{money(request.amount_minor / 100)} · {trackingStatusLabel(request.status)}{request.decision_reason ? ` — ${request.decision_reason}` : ""}</p>)}
            </div>}
          </article>;
        })}</div>}
  </section>;
}
