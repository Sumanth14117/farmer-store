import { useCallback, useEffect, useRef, useState } from "react";
import {
  getAdminNotificationDeliveries,
  getAdminOversightOrder,
  getAdminOversightOrders,
  retryAdminNotificationDelivery,
} from "./api";
import {
  adminOrderQuery,
  deliveryJobHint,
  deliveryJobStatusLabel,
  jobExpired,
  orderSearchSummary,
  trackingEventExplanation,
} from "./m22TrackingModel";
import { etaSourceLabel, etaStateLabel, etaStaleReasonLabel, formatOrderTimestamp, trackingStatusLabel } from "./orderTrackingModel";
import { pluralize } from "./pluralize.js";

const EMPTY_FILTERS = { query: "", status: "all", paymentStatus: "all", from: "", to: "" };
const ORDER_STATUS_OPTIONS = ["all", "pending_payment", "confirmed", "fulfilled", "cancelled", "expired"];
const PAYMENT_STATUS_OPTIONS = ["all", "pending", "paid", "failed", "refunded"];

function money(amount, currency) {
  return new Intl.NumberFormat(undefined, { style: "currency", currency: currency || "INR" }).format(Number(amount || 0));
}

export default function AdminOrderOversight() {
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [applied, setApplied] = useState(EMPTY_FILTERS);
  const [orders, setOrders] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [selectedId, setSelectedId] = useState(null);
  const [deliveries, setDeliveries] = useState([]);
  const [summary, setSummary] = useState({});
  const [pushConfigured, setPushConfigured] = useState(false);
  const [pushStatus, setPushStatus] = useState(null);
  const [notice, setNotice] = useState("");
  const [savingJob, setSavingJob] = useState(null);
  const [pendingRetry, setPendingRetry] = useState(null);
  // Every load carries a sequence number so a slow earlier response can never
  // overwrite the result of a newer filter or a newer selected order.
  const listRequest = useRef(0);
  const detailRequest = useRef(0);

  const loadOrders = useCallback(async () => {
    const request = listRequest.current + 1;
    listRequest.current = request;
    setLoading(true);
    setError("");
    try {
      const query = adminOrderQuery(applied);
      const result = await getAdminOversightOrders(query ? Object.fromEntries(new URLSearchParams(query)) : {});
      if (listRequest.current !== request) return;
      setOrders(Array.isArray(result.orders) ? result.orders : []);
      setTotal(Number(result.total || 0));
    } catch (err) {
      if (listRequest.current !== request) return;
      setError(err.message || "Unable to load orders");
    } finally {
      if (listRequest.current === request) setLoading(false);
    }
  }, [applied]);

  const loadDeliveries = useCallback(async () => {
    try {
      const result = await getAdminNotificationDeliveries({ status: "failed", limit: 25 });
      setDeliveries(Array.isArray(result.deliveries) ? result.deliveries : []);
      setSummary(result.summary || {});
      setPushConfigured(Boolean(result.pushConfigured));
      setPushStatus(result.pushStatus || null);
    } catch (err) {
      setError(err.message || "Unable to load notification deliveries");
    }
  }, []);

  useEffect(() => { loadOrders(); }, [loadOrders]);
  useEffect(() => { loadDeliveries(); }, [loadDeliveries]);

  async function openOrder(id) {
    const request = detailRequest.current + 1;
    detailRequest.current = request;
    setSelectedId(id);
    setDetail(null);
    setDetailError("");
    setDetailLoading(true);
    setNotice("");
    try {
      const result = await getAdminOversightOrder(id);
      if (detailRequest.current !== request) return;
      setDetail(result);
    } catch (err) {
      if (detailRequest.current !== request) return;
      setDetailError(err.message || "Unable to load this order");
    } finally {
      if (detailRequest.current === request) setDetailLoading(false);
    }
  }

  async function retry(id) {
    setSavingJob(id);
    setError("");
    setNotice("");
    try {
      await retryAdminNotificationDelivery(id);
      setPendingRetry(null);
      await loadDeliveries();
      // Reloading the detail clears the previous notice, so confirm the retry after it.
      if (selectedId) await openOrder(selectedId);
      // A retry resets the stored attempt counter and requeues the job. It does
      // not guarantee that the push service accepts the message.
      setNotice("The notification was requeued with a reset attempt counter. Delivery is not guaranteed.");
    } catch (err) {
      setError(err.message || "Unable to retry this notification");
    } finally {
      setSavingJob(null);
    }
  }

  return <section className="content-page admin-oversight">
    <h1>Order oversight</h1>
    <p>Order state and delivery progress come from server records. Delivery progress is manually reported, not carrier-confirmed or proof of physical receipt. A queued push is not a delivered notification.</p>
    {notice && <p className="state-success" role="status">{notice}</p>}
    {error && <p className="state-error" role="alert">{error}</p>}

    <form className="order-filter-form" onSubmit={(event) => { event.preventDefault(); setApplied({ ...filters }); }}>
      <label>Order, customer name or email
        <input value={filters.query} maxLength="80" onChange={(event) => setFilters((current) => ({ ...current, query: event.target.value }))} />
      </label>
      <label>Order status
        <select value={filters.status} onChange={(event) => setFilters((current) => ({ ...current, status: event.target.value }))}>
          {ORDER_STATUS_OPTIONS.map((status) => <option key={status} value={status}>{status === "all" ? "All statuses" : trackingStatusLabel(status)}</option>)}
        </select>
      </label>
      <label>Payment status
        <select value={filters.paymentStatus} onChange={(event) => setFilters((current) => ({ ...current, paymentStatus: event.target.value }))}>
          {PAYMENT_STATUS_OPTIONS.map((status) => <option key={status} value={status}>{status === "all" ? "All payments" : trackingStatusLabel(status)}</option>)}
        </select>
      </label>
      <label>From date<input type="date" value={filters.from} onChange={(event) => setFilters((current) => ({ ...current, from: event.target.value }))} /></label>
      <label>To date<input type="date" value={filters.to} onChange={(event) => setFilters((current) => ({ ...current, to: event.target.value }))} /></label>
      <div className="tracking-actions">
        <button className="primary-button" type="submit">Search orders</button>
        <button className="secondary-button" type="button" onClick={() => { setFilters(EMPTY_FILTERS); setApplied(EMPTY_FILTERS); }}>Clear filters</button>
      </div>
    </form>

    <section className="tracking-section" aria-labelledby="oversight-orders-heading">
      <h2 id="oversight-orders-heading">Orders</h2>
      {loading ? <p className="page-state" role="status">Loading orders…</p> :
        orders.length === 0 ? <p className="empty-state">{orderSearchSummary(total, 0)}</p> : <>
          <p className="muted">{orderSearchSummary(total, orders.length)}</p>
          <div className="table-scroll">
            <table>
              <caption className="sr-only">Matching orders</caption>
              <thead><tr><th scope="col">Order</th><th scope="col">Customer</th><th scope="col">Status</th><th scope="col">Payment</th><th scope="col">Total</th><th scope="col">Fulfillments</th><th scope="col">Failed notifications</th><th scope="col">Placed</th><th scope="col">Action</th></tr></thead>
              <tbody>{orders.map((order) => <tr key={order.id}>
                <th scope="row">#{order.id}</th>
                <td>{order.customer_name}<br /><span className="muted">{order.customer_email}</span></td>
                <td><span className="status-pill">{trackingStatusLabel(order.status)}</span></td>
                <td>{trackingStatusLabel(order.payment_status)}</td>
                <td>{money(order.total, order.currency)}</td>
                <td>{order.fulfillment_count}</td>
                <td>{order.failed_notification_count}</td>
                <td>{formatOrderTimestamp(order.created_at)}</td>
                <td><button type="button" onClick={() => openOrder(order.id)} disabled={selectedId === order.id && detailLoading}>
                  {selectedId === order.id && detailLoading ? "Loading…" : "Open"}
                </button></td>
              </tr>)}</tbody>
            </table>
          </div>
        </>}
    </section>

    {selectedId && <section className="tracking-section" aria-labelledby="oversight-detail-heading">
      <h2 id="oversight-detail-heading">Order #{selectedId}</h2>
      {detailLoading ? <p className="page-state" role="status">Loading order detail…</p> :
        detailError ? <p className="state-error" role="alert">{detailError}</p> :
          detail ? <>
            <div className="oversight-summary">
              <p><strong>Customer:</strong> {detail.customer.name} ({detail.customer.email})</p>
              <p><strong>Status:</strong> {trackingStatusLabel(detail.order.status)} · <strong>Payment:</strong> {trackingStatusLabel(detail.order.paymentStatus)}</p>
              <p><strong>Total:</strong> {money(detail.order.total, detail.order.currency)}</p>
              <p><strong>Push delivery:</strong> {detail.pushConfigured
                ? (detail.pushStatus?.deliveryOperational === false ? "Configured, but the delivery worker is unavailable. No push is sent." : "Configured on this server.")
                : (detail.pushStatus?.vapidStatus === "invalid" ? "Configuration is invalid on this server. Only in-app notifications are available." : "Not configured on this server. Only in-app notifications are available.")}</p>
            </div>
            <h3>Fulfillment progress</h3>
            {detail.order.address?.pincode && <p><strong>Destination PIN:</strong> {detail.order.address.pincode}</p>}
            {detail.fulfillments.length === 0 ? <p className="empty-state">No fulfillment record exists for this order.</p> :
              <ul className="oversight-fulfillments">{detail.fulfillments.map((fulfillment) => {
                const eta = fulfillment.delivery?.eta;
                return <li key={fulfillment.id}>
                  <strong>Fulfillment #{fulfillment.id}</strong> · {trackingStatusLabel(fulfillment.status)}
                  <div>Original seller: {fulfillment.farmName || (fulfillment.farmerUserId ? "Farmer account" : "Platform")}</div>
                  <div>Current responsible farmer: {fulfillment.responsibleFarmName || (fulfillment.responsibleFarmerUserId ? "Farmer account" : "Unassigned")}</div>
                  <div>Ownership: {fulfillment.ownershipStatus || "unknown"} · Updated {formatOrderTimestamp(fulfillment.updatedAt)}</div>
                  {fulfillment.delivery && <div className="request-review-row">
                    <strong>{fulfillment.delivery.method === "delivery" ? "Delivery estimate" : "Pickup"} · {etaStateLabel(eta?.state)}</strong>
                    {fulfillment.delivery.method === "delivery" && <p>{etaSourceLabel(eta?.source)}
                      {["current", "stale", "completed"].includes(eta?.state) && eta?.earliestAt
                        ? <> · {eta.state === "stale" ? "last recorded window" : eta.state === "completed" ? "historical window" : "approximate, not guaranteed"}: {formatOrderTimestamp(eta.earliestAt)} – {formatOrderTimestamp(eta.latestAt)}</>
                        : " · no reliable current window"}</p>}
                    {eta?.lastUpdatedAt && <p>Last updated {formatOrderTimestamp(eta.lastUpdatedAt)}</p>}
                    {eta?.state === "stale" && <p>{etaStaleReasonLabel(eta.staleReason)}</p>}
                    {fulfillment.delivery.openExceptionCount > 0 && <p>{pluralize(fulfillment.delivery.openExceptionCount, "open delivery exception")}</p>}
                  </div>}
                </li>;
              })}</ul>}
            <h3>Lifecycle and tracking history</h3>
            {detail.events.length === 0 ? <p className="empty-state">No lifecycle events were recorded.</p> :
              <ol className="order-timeline order-timeline-compact">{detail.events.map((event) => <li key={event.id}>
                <span className="timeline-marker" aria-hidden="true" />
                <div><strong>{trackingStatusLabel(event.eventType)}</strong>
                  <time>{formatOrderTimestamp(event.createdAt)}</time>
                  <p className="timeline-explanation">{trackingEventExplanation(event.eventType)} · Recorded by {event.actorRole}{event.fulfillmentId ? ` · Fulfillment #${event.fulfillmentId}` : ""}</p></div>
              </li>)}</ol>}
            <h3>Notification delivery for this order</h3>
            {detail.notificationDeliveries.length === 0 ? <p className="empty-state">No push delivery job exists for this order.</p> :
              <div className="table-scroll"><table>
                <caption className="sr-only">Push delivery jobs for this order</caption>
                <thead><tr><th scope="col">Event</th><th scope="col">Audience</th><th scope="col">Status</th><th scope="col">Attempts</th><th scope="col">Expires</th><th scope="col">Delivered</th><th scope="col">Detail</th></tr></thead>
                <tbody>{detail.notificationDeliveries.map((job) => <tr key={job.id}>
                  <th scope="row">{trackingStatusLabel(job.eventType)}</th>
                  <td>{job.audience}</td>
                  <td><span className="status-pill">{deliveryJobStatusLabel(job.status)}</span></td>
                  <td>{job.attempts}/{job.maxAttempts}</td>
                  <td>{job.expiresAt ? formatOrderTimestamp(job.expiresAt) : "—"}</td>
                  <td>{job.deliveredAt ? formatOrderTimestamp(job.deliveredAt) : "Not delivered"}</td>
                  <td>{deliveryJobHint({ ...job, nextAttemptAt: job.nextAttemptAt })}{job.lastError ? ` ${job.lastError}` : ""}</td>
                </tr>)}</tbody>
              </table></div>}
          </> : null}
    </section>}

    <section className="tracking-section" aria-labelledby="oversight-deliveries-heading">
      <h2 id="oversight-deliveries-heading">Failed push deliveries</h2>
      <p>{!pushConfigured
        ? (pushStatus?.vapidStatus === "invalid"
          ? "Push delivery configuration is invalid on this server. No push notification has been sent."
          : "Push delivery is not configured on this server. No push notification has been sent.")
        : (pushStatus?.deliveryOperational === false
          ? "Push is configured, but the delivery worker is unavailable. No push notification is being sent."
          : "Push delivery is configured.")}</p>
      <p className="muted">Waiting: {summary.pending || 0} · Retrying: {summary.retrying || 0} · Delivered: {summary.delivered || 0} · Failed: {summary.failed || 0} · Expired: {summary.expired || 0}</p>
      {deliveries.length === 0 ? <p className="empty-state">No failed push delivery is recorded.</p> :
        <div className="table-scroll"><table>
          <caption className="sr-only">Failed push delivery jobs</caption>
          <thead><tr><th scope="col">Job</th><th scope="col">Order</th><th scope="col">Event</th><th scope="col">Attempts</th><th scope="col">Reason</th><th scope="col">Action</th></tr></thead>
          <tbody>{deliveries.map((job) => <tr key={job.id}>
            <th scope="row">#{job.id}</th>
            <td>{job.orderId ? `#${job.orderId}` : "—"}</td>
            <td>{trackingStatusLabel(job.eventType)}</td>
            <td>{job.attempts}/{job.maxAttempts}</td>
            <td>{deliveryJobStatusLabel(job.status)} · {job.errorClass || "unknown"}{job.lastError ? ` · ${job.lastError}` : ""}</td>
            <td>{jobExpired(job)
              ? <span className="muted">Expired. A new event is needed.</span>
                : pushStatus?.deliveryOperational !== true ? <span className="muted">Retry unavailable until push delivery is operational.</span>
                : pendingRetry === job.id ? <span className="oversight-confirm">
                <span>Retry once? This resets the attempt counter. Delivery is not guaranteed.</span>
                <button type="button" disabled={savingJob === job.id} onClick={() => retry(job.id)}>{savingJob === job.id ? "Queueing…" : "Confirm retry"}</button>
                <button type="button" className="secondary-button" onClick={() => setPendingRetry(null)}>Cancel</button>
              </span> : <button type="button" onClick={() => setPendingRetry(job.id)}>Retry</button>}</td>
          </tr>)}</tbody>
        </table></div>}
    </section>
  </section>;
}
