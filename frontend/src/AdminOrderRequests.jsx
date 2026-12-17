import { useCallback, useEffect, useState } from "react";
import {
  assignAdminLegacyFulfillment,
  getAdminOrderCancellations,
  getAdminPlatformFulfillments,
  getAdminReassignableFulfillments,
  getAdminRefundRequests,
  getAdminDeliveryExceptions,
  getAdminDeliveryExceptionDetail,
  createAdminDeliveryException,
  acknowledgeAdminDeliveryException,
  addAdminDeliveryExceptionNote,
  resolveAdminDeliveryException,
  reopenAdminDeliveryException,
  updateAdminDeliveryEta,
  reviewAdminCancellation,
  updateAdminPlatformFulfillment,
  updateAdminRefundRequest,
  reassignAdminFulfillmentResponsibility,
  getAdminUsers,
} from "./api";
import { FULFILLMENT_NEXT_STATUSES, formatOrderTimestamp, trackingStatusLabel } from "./orderTrackingModel";
import { pluralize } from "./pluralize.js";

const refundNext = {
  requested: ["under_review", "rejected"],
  under_review: ["approved", "rejected"],
  approved: ["processing", "rejected"],
  processing: ["failed"],
};

function money(amount, currency) {
  return new Intl.NumberFormat(undefined, { style: "currency", currency: currency || "INR" }).format(Number(amount || 0) / 100);
}

async function loadAdminUserDirectory() {
  const directory = {};
  let offset = 0;
  for (let page = 0; page < 20; page += 1) {
    const data = await getAdminUsers(100, offset);
    const batch = Array.isArray(data.users) ? data.users : [];
    for (const user of batch) directory[user.id] = user;
    offset += batch.length;
    if (!batch.length || offset >= Number(data.total || 0)) break;
  }
  return directory;
}

function directoryIdentity(directory, userId, fallback) {
  const user = directory?.[userId] ?? directory?.[String(userId)];
  if (!user) return fallback;
  const name = String(user.name || "").trim();
  const email = String(user.email || "").trim();
  if (name && email && name !== email) return `${name} (${email})`;
  return name || email || fallback;
}

export default function AdminOrderRequests() {
  const [cancellations, setCancellations] = useState([]);
  const [refunds, setRefunds] = useState([]);
  const [platformFulfillments, setPlatformFulfillments] = useState([]);
  const [reassignableFulfillments, setReassignableFulfillments] = useState([]);
  const [approvedFarmers, setApprovedFarmers] = useState([]);
  const [userDirectory, setUserDirectory] = useState({});
  const [assignmentFarmers, setAssignmentFarmers] = useState({});
  const [exceptionState, setExceptionState] = useState("open");
  const [exceptionFilters, setExceptionFilters] = useState({ farmerUserId: "", orderId: "" });
  const [exceptionPage, setExceptionPage] = useState(1);
  const [exceptionQueue, setExceptionQueue] = useState({
    exceptions: [],
    pagination: { page: 1, pageSize: 10, total: 0, pageCount: 1, hasMore: false },
  });
  const [exceptionDetails, setExceptionDetails] = useState({});
  const [acknowledgeNotes, setAcknowledgeNotes] = useState({});
  const [investigationNotes, setInvestigationNotes] = useState({});
  const [reopenReasons, setReopenReasons] = useState({});
  const [exceptionLoading, setExceptionLoading] = useState(true);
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
      const [cancellationData, refundData, platformData, reassignableData, directory] = await Promise.all([
        getAdminOrderCancellations(cancellationStatus),
        getAdminRefundRequests(status === "all" ? "all" : status === "pending" ? "requested" : status),
        getAdminPlatformFulfillments(),
        getAdminReassignableFulfillments(),
        loadAdminUserDirectory().catch(() => ({})),
      ]);
      setUserDirectory(directory);
      setCancellations(["all", "pending", "approved", "rejected"].includes(status) ? cancellationData.requests || [] : []);
      setRefunds(refundData.requests || []);
      setPlatformFulfillments(platformData.fulfillments || []);
      setReassignableFulfillments(reassignableData.fulfillments || []);
      setApprovedFarmers(platformData.farmers || []);
    } catch (err) {
      setError(err.message || "Unable to load order requests");
    } finally {
      setLoading(false);
    }
  }, [status]);

  const loadExceptions = useCallback(async () => {
    setExceptionLoading(true);
    try {
      const data = await getAdminDeliveryExceptions({
        state: exceptionState,
        farmerUserId: exceptionFilters.farmerUserId || undefined,
        orderId: exceptionFilters.orderId || undefined,
        page: exceptionPage,
        pageSize: 10,
      });
      setExceptionQueue({
        exceptions: data.exceptions || [],
        pagination: data.pagination || { page: 1, pageSize: 10, total: 0, pageCount: 1, hasMore: false },
      });
    } catch (err) {
      setError(err.message || "Unable to load delivery exceptions");
    } finally {
      setExceptionLoading(false);
    }
  }, [exceptionState, exceptionFilters.farmerUserId, exceptionFilters.orderId, exceptionPage]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadExceptions(); }, [loadExceptions]);

  async function perform(key, callback) {
    setSaving(key);
    setError("");
    setNotice("");
    try {
      await callback();
      setNotice("Review decision saved.");
      await load();
      await loadExceptions();
    } catch (err) {
      setError(err.message || "Unable to save review decision");
    } finally {
      setSaving("");
    }
  }

  async function toggleExceptionDetail(id) {
    if (exceptionDetails[id]) {
      setExceptionDetails(current => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      return;
    }
    setSaving(`detail-${id}`);
    setError("");
    try {
      const detail = await getAdminDeliveryExceptionDetail(id);
      setExceptionDetails(current => ({ ...current, [id]: detail }));
    } catch (err) {
      setError(err.message || "Unable to load exception details");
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
                      {farmer.farm_name}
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
      <section className="tracking-section"><h2>Delivery responsibility reassignment</h2>
        <p>Only active delivery fulfillments and farmers whose PIN-based service area covers the immutable destination are listed. Pickup and radius-only coverage cannot be reassigned.</p>
        {reassignableFulfillments.length === 0 ? <p className="empty-state">No eligible delivery fulfillments are available for reassignment.</p> :
          <div className="order-list">{reassignableFulfillments.map(fulfillment => <article className="farmer-order-card" key={`reassign-${fulfillment.fulfillmentId}`}>
            <header className="order-heading"><div><h3>Order #{fulfillment.orderId} · Fulfillment #{fulfillment.fulfillmentId}</h3>
              <p>{trackingStatusLabel(fulfillment.status)} · Current responsibility: {fulfillment.currentResponsibleFarmName}</p></div>
              <span className="status-pill">Delivery</span></header>
            {fulfillment.eligibleFarmers.length === 0 ? <p className="empty-state">No other active approved farmer covers this destination PIN.</p> : <>
              <label>New responsible farmer
                <select value={assignmentFarmers[`responsible-${fulfillment.fulfillmentId}`] || ""}
                  onChange={event => setAssignmentFarmers(current => ({ ...current, [`responsible-${fulfillment.fulfillmentId}`]: event.target.value }))}>
                  <option value="">Select a PIN-covered farmer</option>
                  {fulfillment.eligibleFarmers.map(farmer => <option key={farmer.id} value={farmer.id}>{farmer.farmName}</option>)}
                </select>
              </label>
              <label>Reassignment reason
                <textarea maxLength="500" value={reasons[`responsibility-${fulfillment.fulfillmentId}`] || ""}
                  onChange={event => setReasons(current => ({ ...current, [`responsibility-${fulfillment.fulfillmentId}`]: event.target.value }))} />
              </label>
              <button type="button" disabled={saving === `responsibility-${fulfillment.fulfillmentId}`
                || !assignmentFarmers[`responsible-${fulfillment.fulfillmentId}`]
                || (reasons[`responsibility-${fulfillment.fulfillmentId}`] || "").trim().length < 10}
                onClick={() => perform(`responsibility-${fulfillment.fulfillmentId}`, () => reassignAdminFulfillmentResponsibility(fulfillment.fulfillmentId, {
                  farmerUserId: Number(assignmentFarmers[`responsible-${fulfillment.fulfillmentId}`]),
                  expectedCurrentFarmerUserId: fulfillment.currentResponsibleFarmerUserId,
                  reason: reasons[`responsibility-${fulfillment.fulfillmentId}`].trim(),
                }))}>Reassign delivery responsibility</button>
            </>}
          </article>)}</div>}
      </section>
      <section className="tracking-section"><h2>Delivery exceptions and corrections</h2>
        <p>Queue and append-only audit history for delivery exceptions. Street-level addresses stay hidden; only the verified destination PIN is shown. Actions are recorded with actor, time, reason and state change.</p>
        <div className="tracking-actions">
          <label>Exception state
            <select value={exceptionState} onChange={event => { setExceptionState(event.target.value); setExceptionPage(1); }}>
              <option value="open">Open</option><option value="acknowledged">Acknowledged</option>
              <option value="resolved">Resolved</option><option value="all">All states</option>
            </select>
          </label>
          <label>Responsible farmer ID<input type="number" min="1" value={exceptionFilters.farmerUserId}
            onChange={event => { setExceptionFilters(current => ({ ...current, farmerUserId: event.target.value })); setExceptionPage(1); }} /></label>
          <label>Order ID<input type="number" min="1" value={exceptionFilters.orderId}
            onChange={event => { setExceptionFilters(current => ({ ...current, orderId: event.target.value })); setExceptionPage(1); }} /></label>
        </div>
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
        {exceptionLoading ? <p className="page-state" role="status">Loading delivery exceptions…</p> :
          exceptionQueue.exceptions.length === 0 ? <p className="empty-state">No delivery exceptions match this view.</p> : <>
          <p>Page {exceptionQueue.pagination.page} of {exceptionQueue.pagination.pageCount} · {pluralize(exceptionQueue.pagination.total, "exception")}</p>
          <div className="order-list">{exceptionQueue.exceptions.map(exception => <article className="request-review-row" key={exception.id}>
            <h3>Order #{exception.orderId} · Fulfillment #{exception.fulfillmentId} · <span className="status-pill">{trackingStatusLabel(exception.state)}</span></h3>
            <p>{trackingStatusLabel(exception.selectedMethod)} · {trackingStatusLabel(exception.fulfillmentStatus)} · Cycle {exception.lifecycleCycle} · Responsible: {exception.responsibleFarmName || "unassigned"}</p>
            <p><strong>Reason:</strong> {exception.reason}</p>
            <p>{exception.destinationPin ? `Destination PIN: ${exception.destinationPin}` : "Destination PIN unavailable"} · Age: {exception.ageHours === null ? "unknown" : `${exception.ageHours} h`}</p>
            {exception.resolution && <p><strong>Resolution:</strong> {exception.resolution}</p>}
            <time dateTime={exception.createdAt}>{formatOrderTimestamp(exception.createdAt)}</time>
            {exception.state !== "resolved" && <>
              {exception.state === "open" && <div className="tracking-actions">
                <label>Acknowledgement note<input maxLength="500" value={acknowledgeNotes[exception.id] || ""}
                  onChange={event => setAcknowledgeNotes(current => ({ ...current, [exception.id]: event.target.value }))} /></label>
                <button type="button" disabled={saving === `ack-${exception.id}`}
                  onClick={() => perform(`ack-${exception.id}`, () => acknowledgeAdminDeliveryException(exception.id, (acknowledgeNotes[exception.id] || "").trim() || null))}>Acknowledge</button>
              </div>}
              <div className="tracking-actions">
                <label>Investigation note<input maxLength="500" value={investigationNotes[exception.id] || ""}
                  onChange={event => setInvestigationNotes(current => ({ ...current, [exception.id]: event.target.value }))} /></label>
                <button type="button" disabled={saving === `note-${exception.id}` || (investigationNotes[exception.id] || "").trim().length < 2}
                  onClick={() => perform(`note-${exception.id}`, async () => {
                    await addAdminDeliveryExceptionNote(exception.id, investigationNotes[exception.id].trim());
                    setInvestigationNotes(current => ({ ...current, [exception.id]: "" }));
                  })}>Add note</button>
              </div>
              {exception.earliestAt && <div className="tracking-actions">
                <label>Corrected earliest time<input type="datetime-local" value={reasons[`eta-start-${exception.fulfillmentId}`] || ""}
                  onChange={event => setReasons(current => ({ ...current, [`eta-start-${exception.fulfillmentId}`]: event.target.value }))} /></label>
                <label>Corrected latest time<input type="datetime-local" value={reasons[`eta-end-${exception.fulfillmentId}`] || ""}
                  onChange={event => setReasons(current => ({ ...current, [`eta-end-${exception.fulfillmentId}`]: event.target.value }))} /></label>
                <label>Correction reason<input maxLength="500" value={reasons[`eta-reason-${exception.fulfillmentId}`] || ""}
                  onChange={event => setReasons(current => ({ ...current, [`eta-reason-${exception.fulfillmentId}`]: event.target.value }))} /></label>
                <button type="button" disabled={saving === `eta-${exception.fulfillmentId}` || !reasons[`eta-start-${exception.fulfillmentId}`]
                  || !reasons[`eta-end-${exception.fulfillmentId}`] || !reasons[`eta-reason-${exception.fulfillmentId}`]?.trim()}
                  onClick={() => perform(`eta-${exception.fulfillmentId}`, () => updateAdminDeliveryEta(exception.fulfillmentId, {
                    earliestAt: new Date(reasons[`eta-start-${exception.fulfillmentId}`]).toISOString(),
                    latestAt: new Date(reasons[`eta-end-${exception.fulfillmentId}`]).toISOString(),
                    reason: reasons[`eta-reason-${exception.fulfillmentId}`].trim(),
                  }))}>Correct approximate ETA</button>
              </div>}
              <label>Resolution<textarea maxLength="500" required value={reasons[`resolve-${exception.id}`] || ""}
                onChange={event => setReasons(current => ({ ...current, [`resolve-${exception.id}`]: event.target.value }))} /></label>
              <button type="button" disabled={saving === `resolve-${exception.id}` || (reasons[`resolve-${exception.id}`] || "").trim().length < 4}
                onClick={() => {
                  if (!window.confirm("Resolve this delivery exception? The customer and responsible farmer are notified.")) return;
                  perform(`resolve-${exception.id}`, () => resolveAdminDeliveryException(exception.id, reasons[`resolve-${exception.id}`].trim(), { expectedState: exception.state }));
                }}>Resolve exception</button>
            </>}
            {exception.state === "resolved" && <>
              <label>Reopen reason<textarea maxLength="500" required value={reopenReasons[exception.id] || ""}
                onChange={event => setReopenReasons(current => ({ ...current, [exception.id]: event.target.value }))} /></label>
              <button type="button" disabled={saving === `reopen-${exception.id}` || (reopenReasons[exception.id] || "").trim().length < 10}
                onClick={() => {
                  if (!window.confirm("Reopen this resolved exception? The customer and responsible farmer are notified.")) return;
                  perform(`reopen-${exception.id}`, async () => {
                    await reopenAdminDeliveryException(exception.id, reopenReasons[exception.id].trim());
                    setReopenReasons(current => ({ ...current, [exception.id]: "" }));
                  });
                }}>Reopen exception</button>
            </>}
            <button type="button" disabled={saving === `detail-${exception.id}`}
              aria-busy={saving === `detail-${exception.id}`} onClick={() => toggleExceptionDetail(exception.id)}>
              {saving === `detail-${exception.id}` ? "Loading details…" : exceptionDetails[exception.id] ? "Hide details" : "View details"}
            </button>
            {exceptionDetails[exception.id] && <div className="exception-detail">
              <h4>Admin action history</h4>
              {exceptionDetails[exception.id].actionHistory.length === 0 ? <p className="empty-state">No actions recorded.</p> :
                <ul>{exceptionDetails[exception.id].actionHistory.map(entry => <li key={`action-${entry.id}`}>
                  {formatOrderTimestamp(entry.createdAt)} · {trackingStatusLabel(entry.action)} · cycle {entry.lifecycleCycle} · {entry.fromState || "–"} → {entry.toState}
                  {entry.note ? ` · ${entry.note}` : ""} · {entry.actorRole === "admin" ? "Administrator" : (entry.actorRole || "Account")} {directoryIdentity(userDirectory, entry.actorUserId, "")}
                </li>)}</ul>}
              <h4>Fulfillment progress</h4>
              {exceptionDetails[exception.id].progressHistory.length === 0 ? <p className="empty-state">No progress events recorded.</p> :
                <ul>{exceptionDetails[exception.id].progressHistory.map(entry => <li key={`progress-${entry.id}`}>
                  {formatOrderTimestamp(entry.createdAt)} · {trackingStatusLabel(entry.eventType)} · {trackingStatusLabel(entry.fromStatus)} → {trackingStatusLabel(entry.toStatus)}
                </li>)}</ul>}
            </div>}
          </article>)}</div>
          <div className="tracking-actions">
            <button type="button" disabled={exceptionQueue.pagination.page <= 1} onClick={() => setExceptionPage(page => Math.max(1, page - 1))}>Previous page</button>
            <button type="button" disabled={!exceptionQueue.pagination.hasMore} onClick={() => setExceptionPage(page => page + 1)}>Next page</button>
          </div>
        </>}
      </section>

      <section className="tracking-section"><h2>Cancellation requests</h2>
        {cancellations.length === 0 ? <p className="empty-state">No cancellation requests in this view.</p> :
          <div className="order-list">{cancellations.map(request => <article className="request-review-row" key={`cancel-${request.id}`}>
            <div><h3>Order #{request.order_id} · Fulfillment #{request.fulfillment_id}</h3>
              <p>Customer: {directoryIdentity(userDirectory, request.customer_user_id, "Customer account")} · Farmer: {request.farmer_user_id ? directoryIdentity(userDirectory, request.farmer_user_id, "Farmer account") : "Platform"}</p>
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
