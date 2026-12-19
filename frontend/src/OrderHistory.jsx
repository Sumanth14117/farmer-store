import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { cancelUnpaidOrder, getOrders } from "./api";
import { formatOrderTimestamp, fulfillmentStatusLabel, orderNextStep, orderStatusTone } from "./orderTrackingModel";
import {
  FULFILLMENT_FILTER_OPTIONS,
  ORDER_HISTORY_DEFAULT_LIMIT,
  ORDER_STATUS_FILTER_OPTIONS,
  PAYMENT_STATUS_FILTER_OPTIONS,
  buildOrderApiParams,
  buildOrderHistorySearch,
  canCancelUnpaidOrder,
  methodLabel,
  orderAmountLabel,
  orderItemCount,
  orderSummaryCards,
  parseOrderHistorySearch,
  paymentStatusLabel,
  paymentStatusTone,
} from "./orderHistoryModel";
import { pluralize } from "./pluralize.js";

const EMPTY_DATA = { orders: [], summary: null, total: 0, page: 1, limit: ORDER_HISTORY_DEFAULT_LIMIT, hasMore: false };

export default function OrderHistory() {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryString = searchParams.toString();
  const filters = useMemo(() => parseOrderHistorySearch(queryString), [queryString]);
  const [data, setData] = useState(EMPTY_DATA);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [searchInput, setSearchInput] = useState(filters.q);
  const [cancelTarget, setCancelTarget] = useState(null);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState("");
  const requestRef = useRef(0);

  const updateFilters = useCallback((patch, { replace = false } = {}) => {
    const next = { ...filters, ...patch };
    setSearchParams(new URLSearchParams(buildOrderHistorySearch(next)), { replace });
  }, [filters, setSearchParams]);

  const load = useCallback(async () => {
    const sequence = ++requestRef.current;
    setLoading(true);
    setError("");
    try {
      const result = await getOrders(buildOrderApiParams(filters));
      if (sequence !== requestRef.current) return;
      const orders = Array.isArray(result?.orders) ? result.orders : [];
      setData({
        orders,
        summary: result?.summary || null,
        total: Number.isFinite(Number(result?.total)) ? Number(result.total) : orders.length,
        page: Number.isFinite(Number(result?.page)) ? Number(result.page) : filters.page,
        limit: Number.isFinite(Number(result?.limit)) ? Number(result.limit) : filters.limit,
        hasMore: Boolean(result?.hasMore),
      });
    } catch (err) {
      if (sequence !== requestRef.current) return;
      setError(err?.message || "Unable to load your orders");
    } finally {
      if (sequence === requestRef.current) setLoading(false);
    }
  }, [filters]);

  useEffect(() => { load(); }, [load]);

  // Keep the text box aligned when the URL query changes (back, forward or Clear search).
  useEffect(() => {
    setSearchInput((current) => (current.trim().slice(0, 80) === filters.q ? current : filters.q));
  }, [filters.q]);

  // Debounce typing into the search box so each keystroke does not call the API.
  useEffect(() => {
    const trimmed = searchInput.trim().slice(0, 80);
    if (trimmed === filters.q) return undefined;
    const timer = setTimeout(() => updateFilters({ q: trimmed, page: 1 }, { replace: true }), 300);
    return () => clearTimeout(timer);
  }, [searchInput, filters.q, updateFilters]);

  useEffect(() => {
    if (!cancelTarget) return undefined;
    const onKey = (event) => {
      if (event.key === "Escape" && !cancelling) {
        setCancelTarget(null);
        setCancelError("");
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [cancelTarget, cancelling]);

  async function confirmCancel() {
    if (!cancelTarget || cancelling) return;
    setCancelling(true);
    setCancelError("");
    try {
      const result = await cancelUnpaidOrder(cancelTarget.id);
      const orderId = cancelTarget.id;
      setCancelTarget(null);
      setNotice(result?.replayed
        ? `Order #${orderId} was already cancelled.`
        : `Order #${orderId} was cancelled. Reserved stock and any coupon were released.`);
      await load();
    } catch (err) {
      if (err?.status === 409 || err?.status === 404) {
        setCancelTarget(null);
        await load();
        setError(`${err.message || "This order can no longer be cancelled"} The order list was refreshed.`);
      } else {
        setCancelError(err?.message || "Unable to cancel this order. Try again.");
      }
    } finally {
      setCancelling(false);
    }
  }

  const summary = data.summary;
  const activeFilters = filters.status !== "all" || filters.paymentStatus !== "all" || filters.method !== "all" || Boolean(filters.q);
  const hasAnyOrders = summary ? Number(summary.total) > 0 : data.orders.length > 0;
  const cards = orderSummaryCards(summary);
  const itemRangeStart = data.total === 0 ? 0 : (filters.page - 1) * data.limit + 1;
  const itemRangeEnd = Math.min((filters.page - 1) * data.limit + data.orders.length, data.total);
  const totalPages = Math.max(1, Math.ceil(data.total / Math.max(1, data.limit)));

  function clearSearch() {
    setSearchInput("");
    updateFilters({ q: "", page: 1 });
  }

  function clearFilters() {
    setSearchInput("");
    updateFilters({ status: "all", paymentStatus: "all", method: "all", q: "", page: 1 });
  }

  return <section className="content-page order-history-page">
    <div className="store-heading order-history-heading">
      <div>
        <p className="eyebrow">Your account</p>
        <h1>My orders</h1>
        <p>Track deliveries and pickups, review payments and cancel eligible unpaid orders.</p>
      </div>
      <Link className="secondary-button" to="/store">Continue shopping</Link>
    </div>

    {notice && <p className="state-success" role="status">{notice}</p>}
    {error && <div className="state-error order-history-error" role="alert">
      <p>{error}</p>
      <button type="button" onClick={() => load()} disabled={loading}>{loading ? "Retrying…" : "Try again"}</button>
    </div>}

    {!loading && summary && <ul className="order-summary-strip" aria-label="Order summary">
      {cards.map((card) => <li className="order-summary-card" key={card.key}>
        <span>{card.label}</span>
        <strong>{card.value}</strong>
      </li>)}
    </ul>}

    <form className="order-history-filters" role="search" onSubmit={(event) => { event.preventDefault(); updateFilters({ q: searchInput.trim().slice(0, 80), page: 1 }); }}>
      <div className="order-history-search">
        <label htmlFor="order-history-search-input">Search orders</label>
        <div className="order-history-search-row">
          <input
            id="order-history-search-input"
            type="search"
            value={searchInput}
            maxLength={80}
            placeholder="Search order ID or product name"
            onChange={(event) => setSearchInput(event.target.value)}
          />
          {searchInput && <button type="button" onClick={clearSearch}>Clear search</button>}
        </div>
      </div>
      <div className="order-history-select">
        <label htmlFor="order-history-status">Order status</label>
        <select id="order-history-status" value={filters.status} onChange={(event) => updateFilters({ status: event.target.value, page: 1 })}>
          {ORDER_STATUS_FILTER_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </div>
      <div className="order-history-select">
        <label htmlFor="order-history-payment">Payment status</label>
        <select id="order-history-payment" value={filters.paymentStatus} onChange={(event) => updateFilters({ paymentStatus: event.target.value, page: 1 })}>
          {PAYMENT_STATUS_FILTER_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </div>
      <div className="order-history-select">
        <label htmlFor="order-history-method">Fulfillment</label>
        <select id="order-history-method" value={filters.method} onChange={(event) => updateFilters({ method: event.target.value, page: 1 })}>
          {FULFILLMENT_FILTER_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </div>
      <div className="order-history-filter-actions">
        <button type="submit">Search</button>
        {activeFilters && <button type="button" className="secondary-button" onClick={clearFilters}>Clear filters</button>}
      </div>
    </form>

    {loading ? <div className="order-history-skeleton" role="status" aria-live="polite">
      <span className="sr-only">Loading your orders…</span>
      {[0, 1, 2].map((entry) => <div className="order-skeleton-card" key={entry} aria-hidden="true">
        <span className="order-skeleton-line order-skeleton-line--title" />
        <span className="order-skeleton-line" />
        <span className="order-skeleton-line order-skeleton-line--short" />
      </div>)}
    </div> : data.orders.length === 0 ? <div className="empty-state order-history-empty">
      {hasAnyOrders || activeFilters
        ? <>
          <p>No orders match these search or filter choices.</p>
          <button type="button" className="secondary-button" onClick={clearFilters}>Clear search and filters</button>
        </>
        : <>
          <p>You have not placed an order yet. Fresh listings from local farms are waiting in the store.</p>
          <Link className="button-link" to="/store">Explore the store</Link>
        </>}
    </div> : <>
      <div className="order-list order-history-list">{data.orders.map((order) => {
        const status = order.trackingStatus || order.status;
        const methods = Array.isArray(order.methods) ? order.methods : [];
        const pickupOnly = methods.length > 0 && methods.every((method) => method === "pickup");
        const statusText = fulfillmentStatusLabel(status, pickupOnly ? "pickup" : null);
        const nextStep = orderNextStep(order, status, pickupOnly ? "pickup" : null);
        const itemCount = orderItemCount(order);
        const cancellable = canCancelUnpaidOrder(order);
        const items = Array.isArray(order.items) ? order.items : [];
        return <article className="order-card order-history-card" key={order.id}>
          <div className="order-heading">
            <div>
              <h2>Order #{order.id}</h2>
              <p>{formatOrderTimestamp(order.createdAt)}</p>
            </div>
            <div className="order-badges">
              <span className={`status-pill status-pill--${orderStatusTone(status)}`}>{statusText}</span>
              <span className={`status-pill status-pill--${paymentStatusTone(order.paymentStatus)}`}>{paymentStatusLabel(order.paymentStatus)}</span>
            </div>
          </div>
          <p className="order-meta">{pluralize(itemCount, "item")} · {methodLabel(order.methods)}</p>
          {items.length > 0 && <ul className="order-card-items">
            {items.map((item, index) => <li key={`${item.productId ?? item.name}-${index}`}>
              <span>{item.name} × {item.qty}</span>
              <strong>₹{(Number(item.price) * Number(item.qty)).toFixed(2)}</strong>
              {item.lineDiscountMinor > 0 && <span className="muted">coupon share −₹{(item.lineDiscountMinor / 100).toFixed(2)}</span>}
            </li>)}
          </ul>}
          {order.address && Object.keys(order.address).length > 0 && (pickupOnly
            ? <p className="muted order-pickup-line">Pickup order — collect from the pickup location shown in the order details.</p>
            : <p className="muted order-delivery-line">Delivering to {order.address.name}, {order.address.street}, {order.address.city} {order.address.pincode}</p>)}
          {order.couponCode && <p className="muted">Coupon {order.couponCode}: −₹{(Number(order.discountMinor || 0) / 100).toFixed(2)}</p>}
          <p className="order-total">{orderAmountLabel(order.paymentStatus)}: ₹{Number(order.total).toFixed(2)}</p>
          <p className="muted">{nextStep.body}</p>
          <div className="order-card-actions">
            <Link className="button-link" to={`/orders/${encodeURIComponent(order.id)}`}>View order details</Link>
            {cancellable && <button type="button" className="secondary-button order-cancel-button" onClick={() => { setCancelError(""); setCancelTarget(order); }}>Cancel order</button>}
          </div>
        </article>;
      })}</div>

      <nav className="order-pagination" aria-label="Order history pages">
        <p className="muted">Showing {itemRangeStart}–{itemRangeEnd} of {pluralize(data.total, "order")}</p>
        <div className="order-pagination-actions">
          <button type="button" disabled={loading || filters.page <= 1} onClick={() => updateFilters({ page: filters.page - 1 })}>Previous</button>
          <span>Page {filters.page} of {totalPages}</span>
          <button type="button" disabled={loading || !data.hasMore} onClick={() => updateFilters({ page: filters.page + 1 })}>Next</button>
        </div>
      </nav>
    </>}

    {cancelTarget && <div className="confirm-backdrop" role="presentation" onClick={(event) => {
      if (event.target === event.currentTarget && !cancelling) {
        setCancelTarget(null);
        setCancelError("");
      }
    }}>
      <div className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="cancel-order-title">
        <h2 id="cancel-order-title">Cancel order #{cancelTarget.id}?</h2>
        <p>This order is waiting for payment, so no money has been taken. Cancelling releases the reserved stock and any coupon used on this order.</p>
        {cancelError && <p className="state-error" role="alert">{cancelError}</p>}
        <div className="confirm-actions">
          <button type="button" onClick={() => { if (!cancelling) { setCancelTarget(null); setCancelError(""); } }} disabled={cancelling}>Keep order</button>
          <button type="button" className="primary-button" onClick={confirmCancel} disabled={cancelling}>{cancelling ? "Cancelling…" : "Cancel order"}</button>
        </div>
      </div>
    </div>}
  </section>;
}
