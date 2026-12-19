// Phase 5.20 customer order history helpers. Everything here is derived from
// server records and existing status values; nothing is invented in the browser.

export const ORDER_HISTORY_DEFAULT_LIMIT = 20;
export const ORDER_HISTORY_MAX_LIMIT = 50;

export const ORDER_STATUS_VALUES = Object.freeze(["all", "pending_payment", "confirmed", "fulfilled", "cancelled", "expired"]);
export const PAYMENT_STATUS_VALUES = Object.freeze(["all", "pending", "paid", "failed", "refunded"]);
export const METHOD_VALUES = Object.freeze(["all", "delivery", "pickup"]);

export const ORDER_STATUS_FILTER_OPTIONS = Object.freeze([
  { value: "all", label: "All order statuses" },
  { value: "pending_payment", label: "Awaiting payment" },
  { value: "confirmed", label: "Confirmed" },
  { value: "fulfilled", label: "Fulfilled" },
  { value: "cancelled", label: "Cancelled" },
  { value: "expired", label: "Expired" },
]);

export const PAYMENT_STATUS_FILTER_OPTIONS = Object.freeze([
  { value: "all", label: "All payment states" },
  { value: "pending", label: "Payment pending" },
  { value: "paid", label: "Paid" },
  { value: "failed", label: "Payment failed" },
  { value: "refunded", label: "Refunded" },
]);

export const FULFILLMENT_FILTER_OPTIONS = Object.freeze([
  { value: "all", label: "Delivery or pickup" },
  { value: "delivery", label: "Delivery" },
  { value: "pickup", label: "Pickup" },
]);

const PAYMENT_STATUS_LABELS = Object.freeze({
  pending: "Payment pending",
  paid: "Paid",
  failed: "Payment failed",
  refunded: "Refunded",
});

const PAYMENT_STATUS_TONES = Object.freeze({
  pending: "attention",
  paid: "success",
  failed: "danger",
  refunded: "neutral",
});

const METHOD_LABELS = Object.freeze({
  delivery: "Delivery",
  pickup: "Pickup",
});

export function paymentStatusLabel(status) {
  return PAYMENT_STATUS_LABELS[status] || String(status || "Unknown").replaceAll("_", " ");
}

export function paymentStatusTone(status) {
  return PAYMENT_STATUS_TONES[status] || "neutral";
}

export function methodLabel(methods) {
  const list = Array.isArray(methods) ? methods.filter((entry) => entry === "delivery" || entry === "pickup") : [];
  const unique = [...new Set(list)];
  if (!unique.length) return "Method not recorded";
  if (unique.length > 1) return "Delivery & pickup";
  return METHOD_LABELS[unique[0]];
}

export function orderItemCount(order) {
  if (Number.isSafeInteger(Number(order?.itemCount)) && Number(order.itemCount) >= 0 && order?.itemCount !== null) {
    return Number(order.itemCount);
  }
  return Array.isArray(order?.items)
    ? order.items.reduce((sum, item) => sum + (Number(item?.qty) || 0), 0)
    : 0;
}

export function orderAmountLabel(paymentStatus) {
  if (paymentStatus === "paid") return "Amount paid";
  if (paymentStatus === "pending") return "Amount payable";
  return "Order total";
}

export function parseOrderHistorySearch(search = "") {
  const params = new URLSearchParams(typeof search === "string" ? search : "");
  const pick = (key, allowed) => {
    const value = params.get(key);
    return value && allowed.includes(value) ? value : "all";
  };
  const rawQuery = params.get("q") || "";
  const rawPage = params.get("page") || "";
  const rawLimit = params.get("limit") || "";
  const page = /^[1-9]\d{0,5}$/.test(rawPage) ? Number(rawPage) : 1;
  const parsedLimit = /^[1-9]\d{0,2}$/.test(rawLimit) ? Number(rawLimit) : ORDER_HISTORY_DEFAULT_LIMIT;
  const limit = parsedLimit >= 1 && parsedLimit <= ORDER_HISTORY_MAX_LIMIT ? parsedLimit : ORDER_HISTORY_DEFAULT_LIMIT;
  return {
    status: pick("status", ORDER_STATUS_VALUES),
    paymentStatus: pick("paymentStatus", PAYMENT_STATUS_VALUES),
    method: pick("method", METHOD_VALUES),
    q: rawQuery.trim().slice(0, 80),
    page,
    limit,
  };
}

export function buildOrderApiParams(filters = {}) {
  const params = {};
  if (filters.status && filters.status !== "all") params.status = filters.status;
  if (filters.paymentStatus && filters.paymentStatus !== "all") params.paymentStatus = filters.paymentStatus;
  if (filters.method && filters.method !== "all") params.method = filters.method;
  const query = typeof filters.q === "string" ? filters.q.trim() : "";
  if (query) params.q = query.slice(0, 80);
  params.page = Number.isSafeInteger(Number(filters.page)) && Number(filters.page) > 0 ? Number(filters.page) : 1;
  params.limit = Number.isSafeInteger(Number(filters.limit)) && Number(filters.limit) > 0 ? Number(filters.limit) : ORDER_HISTORY_DEFAULT_LIMIT;
  return params;
}

export function buildOrderHistorySearch(filters = {}) {
  const params = new URLSearchParams();
  if (filters.status && filters.status !== "all") params.set("status", filters.status);
  if (filters.paymentStatus && filters.paymentStatus !== "all") params.set("paymentStatus", filters.paymentStatus);
  if (filters.method && filters.method !== "all") params.set("method", filters.method);
  const query = typeof filters.q === "string" ? filters.q.trim().slice(0, 80) : "";
  if (query) params.set("q", query);
  const page = Number(filters.page);
  if (Number.isSafeInteger(page) && page > 1) params.set("page", String(page));
  const limit = Number(filters.limit);
  if (Number.isSafeInteger(limit) && limit > 0 && limit !== ORDER_HISTORY_DEFAULT_LIMIT) params.set("limit", String(limit));
  return params.toString();
}

export function orderSummaryCards(summary) {
  const source = summary && typeof summary === "object" ? summary : {};
  const count = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0);
  const cards = [
    { key: "total", label: "Total orders", value: count(source.total) },
    { key: "pendingPayment", label: "Awaiting payment", value: count(source.pendingPayment) },
    { key: "inProgress", label: "In progress", value: count(source.inProgress) },
    { key: "completed", label: "Completed", value: count(source.completed) },
    { key: "cancelled", label: "Cancelled or expired", value: count(source.cancelled) },
  ];
  if (count(source.other) > 0) cards.push({ key: "other", label: "Other statuses", value: count(source.other) });
  return cards;
}

export function canCancelUnpaidOrder(order) {
  if (!order) return false;
  if (typeof order.canCancel === "boolean") return order.canCancel;
  return order.status === "pending_payment" && order.paymentStatus === "pending" && !order.legacy;
}

export function cancellationEligibility(fulfillment, cancellationRequests = []) {
  if (!fulfillment) return { eligible: false, pending: false, reason: "Fulfillment details are unavailable." };
  const requests = Array.isArray(cancellationRequests) ? cancellationRequests : [];
  const pending = requests.some((request) => Number(request.fulfillment_id) === Number(fulfillment.id)
    && ["pending", "requested", "under_review"].includes(request.status));
  if (pending) {
    return { eligible: false, pending: true, reason: "A cancellation request for this fulfillment is already under review." };
  }
  if (["confirmed", "processing", "packed"].includes(fulfillment.status)) {
    return { eligible: true, pending: false, reason: "" };
  }
  if (["dispatched", "in_transit", "out_for_delivery"].includes(fulfillment.status)) {
    return { eligible: false, pending: false, reason: "Cancellation requests are not available after dispatch." };
  }
  if (fulfillment.status === "delivered") {
    return { eligible: false, pending: false, reason: "This fulfillment is already delivered. You can request a refund review below." };
  }
  if (fulfillment.status === "cancelled") {
    return { eligible: false, pending: false, reason: "This fulfillment is already cancelled." };
  }
  if (fulfillment.status === "rejected") {
    return { eligible: false, pending: false, reason: "This fulfillment was not accepted by the farmer." };
  }
  return { eligible: false, pending: false, reason: "Cancellation is not available for this fulfillment." };
}

export function refundEligibility(fulfillment, order) {
  if (!fulfillment || !order) return { eligible: false, reason: "Refund details are unavailable." };
  if (order.paymentStatus !== "paid") return { eligible: false, reason: "Refund requests require a verified payment." };
  if (["delivered", "cancelled"].includes(fulfillment.status)) return { eligible: true, reason: "" };
  if (fulfillment.status === "rejected") return { eligible: false, reason: "A farmer rejection creates its own refund request." };
  return { eligible: false, reason: "Refund requests are available after delivery or cancellation." };
}

const REFUND_STATUS_NOTES = Object.freeze({
  requested: "This request is waiting for review. A refund request is not a refund.",
  under_review: "This request is under review. A refund request is not a refund.",
  approved: "The refund request was approved. Money has not been returned yet.",
  processing: "Refund processing is in progress. Completion is shown only after verified refund evidence is recorded.",
  completed: "Verified refund evidence was recorded. Check your payment method for the returned amount.",
  rejected: "This refund request was declined.",
  failed: "The refund could not be completed.",
});

export function refundStatusNote(status) {
  return REFUND_STATUS_NOTES[status] || "Refund status is an administrative record. Completion is shown only after verified evidence.";
}

export function exceptionStateLabel(state) {
  if (state === "open") return "Open";
  if (state === "resolved") return "Resolved";
  return String(state || "Unknown").replaceAll("_", " ");
}
