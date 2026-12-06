import { useCallback, useEffect, useState } from "react";
import {
  acceptFarmerFulfillment,
  getFarmerOrders,
  rejectFarmerFulfillment,
  reviewFarmerCancellation,
  updateFarmerFulfillment,
} from "./api";
import { FULFILLMENT_NEXT_STATUSES, formatOrderTimestamp, trackingStatusLabel } from "./orderTrackingModel";

function money(value) {
  return `₹${Number(value || 0).toFixed(2)}`;
}

export default function FarmerOrders() {
  const [orders, setOrders] = useState([]);
  const [filters, setFilters] = useState({ status: "all", from: "", to: "" });
  const [applied, setApplied] = useState({ status: "all", from: "", to: "" });
  const [decisionReasons, setDecisionReasons] = useState({});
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
        <div className="order-list">{orders.map(({ fulfillment, order, items, cancellationRequests = [], refundRequests = [] }) => {
          const canAccept = order.paymentStatus === "paid" && fulfillment.status === "confirmed" && !fulfillment.acceptedAt;
          const actions = FULFILLMENT_NEXT_STATUSES[fulfillment.status] || [];
          return <article className="farmer-order-card" key={fulfillment.id}>
            <header className="order-heading"><div><h2>Order #{order.id}</h2>
              <p>Placed {formatOrderTimestamp(order.createdAt)} · {trackingStatusLabel(order.paymentStatus)}</p></div>
              <span className="status-pill">{trackingStatusLabel(fulfillment.status)}</span></header>
            <ul className="tracking-items">{items.map((item, index) => <li key={`${item.productId ?? item.name}-${index}`}>
              <span>{item.name} × {item.qty}</span><strong>{money(Number(item.price) * Number(item.qty))}</strong>
            </li>)}</ul>
            <p className="farmer-delivery-address"><strong>Delivery:</strong> {order.address?.name}, {order.address?.street}, {order.address?.city} {order.address?.pincode}</p>
            <p className="muted">Farmer fulfillment updated {formatOrderTimestamp(fulfillment.updatedAt)}</p>
            {order.paymentStatus !== "paid" && <p className="state-warning">Fulfillment actions are unavailable until payment is verified.</p>}
            <div className="tracking-actions">
              {canAccept && <button type="button" disabled={savingId === fulfillment.id}
                onClick={() => perform(fulfillment.id, () => acceptFarmerFulfillment(fulfillment.id))}>Accept order</button>}
              {canAccept && <button type="button" disabled={savingId === fulfillment.id}
                onClick={() => perform(fulfillment.id, () => rejectFarmerFulfillment(fulfillment.id, decisionReasons[`reject-${fulfillment.id}`]))}>Reject order</button>}
              {order.paymentStatus === "paid" && actions.map(status => <button type="button" key={status} disabled={savingId === fulfillment.id}
                onClick={() => perform(fulfillment.id, () => updateFarmerFulfillment(fulfillment.id, status))}>
                Mark {trackingStatusLabel(status).toLowerCase()}
              </button>)}
            </div>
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
                  onClick={() => perform(request.id, () => reviewFarmerCancellation(request.id, "approved", decisionReasons[`cancel-${request.id}`]))}>Approve cancellation</button>
                <button type="button" disabled={savingId === request.id || !decisionReasons[`cancel-${request.id}`]?.trim()}
                  onClick={() => perform(request.id, () => reviewFarmerCancellation(request.id, "rejected", decisionReasons[`cancel-${request.id}`]))}>Reject cancellation</button>
              </div>}
            </div>)}
            {refundRequests.length > 0 && <div className="request-review-row"><strong>Refund status</strong>
              {refundRequests.map(request => <p key={request.id}>{money(request.amount_minor / 100)} · {trackingStatusLabel(request.status)}{request.decision_reason ? ` — ${request.decision_reason}` : ""}</p>)}
            </div>}
          </article>;
        })}</div>}
  </section>;
}
