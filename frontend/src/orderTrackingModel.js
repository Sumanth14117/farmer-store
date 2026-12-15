export const TRACKING_STATUS_LABELS = Object.freeze({
  pending_payment: "Awaiting payment",
  pending: "Pending",
  confirmed: "Confirmed",
  processing: "Processing",
  packed: "Packed",
  dispatched: "Dispatched",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  fulfilled: "Fulfilled",
  cancelled: "Cancelled",
  expired: "Expired",
  failed: "Payment failed",
  refunded: "Refunded",
  partially_fulfilled: "Partially fulfilled",
  rejected: "Rejected",
  requested: "Requested",
  under_review: "Under review",
  approved: "Approved",
  completed: "Completed",
  failed_refund: "Failed",
  cancellation_requested: "Cancellation requested",
  cancellation_approved: "Cancellation approved",
  cancellation_rejected: "Cancellation rejected",
  order_placed: "Order placed",
  payment_captured: "Payment captured",
  order_expired: "Order expired",
  payment_failed: "Payment failed",
  farmer_accepted: "Accepted by farmer",
  processing_started: "Processing started",
  order_cancelled: "Order cancelled",
  refund_requested: "Refund requested",
  refund_approved: "Refund approved",
  refund_rejected: "Refund rejected",
  refund_processing: "Refund processing",
  refund_completed: "Refund evidence recorded",
  refund_failed: "Refund failed",
});

export const FULFILLMENT_NEXT_STATUSES = Object.freeze({
  confirmed: ["processing"],
  processing: ["packed"],
  packed: ["dispatched"],
  dispatched: ["in_transit"],
  in_transit: ["out_for_delivery", "delivered"],
  out_for_delivery: ["delivered"],
});


const ETA_STATE_LABELS = Object.freeze({
  current: "Current approximate estimate",
  stale: "Estimate needs an update",
  unavailable: "Estimate unavailable",
  invalid: "Estimate unavailable",
  completed: "Historical estimate",
  not_applicable: "No delivery estimate",
});
const ETA_SOURCE_LABELS = Object.freeze({
  configured_approximation: "Configured preparation and distance model",
  farmer_reported: "Reported by the responsible farmer",
  admin_reported: "Recorded by an administrator",
  none: "Not available",
  unknown: "Not verified",
});
const ETA_STALE_REASON_LABELS = Object.freeze({
  window_elapsed: "The latest time in this window has passed.",
  progress_changed: "Fulfillment progress changed after this window was recorded.",
  responsibility_changed: "Responsibility changed after this window was recorded.",
  model_changed: "The active estimate settings changed or are unavailable.",
  delivery_exception: "A delivery exception affects this window; check the latest status.",
});

export function etaStateLabel(state) {
  return ETA_STATE_LABELS[state] || "Estimate unavailable";
}

export function etaSourceLabel(source) {
  return ETA_SOURCE_LABELS[source] || ETA_SOURCE_LABELS.unknown;
}

export function etaStaleReasonLabel(reason) {
  return ETA_STALE_REASON_LABELS[reason] || "This window may no longer reflect current conditions.";
}

export function deliveryStatusExplanation(status) {
  if (status === "delivered") {
    return "The app records this fulfillment as delivered by the responsible farmer. This is not independent proof of physical receipt.";
  }
  if (["dispatched", "in_transit", "out_for_delivery"].includes(status)) {
    return "Progress is reported by the responsible farmer or administrator, not confirmed by a carrier.";
  }
  return "Progress is reported in the app and may change as the responsible farmer updates this fulfillment.";
}

export function trackingStatusLabel(status) {
  return TRACKING_STATUS_LABELS[status] || String(status || "Unknown").replaceAll("_", " ");
}

const ATTENTION_STATUSES = new Set(["pending_payment", "pending", "requested", "under_review", "cancellation_requested", "refund_requested", "refund_processing", "partially_fulfilled"]);
const ACTIVE_STATUSES = new Set(["confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery"]);
const SUCCESS_STATUSES = new Set(["delivered", "fulfilled", "completed", "approved", "captured", "paid"]);
const DANGER_STATUSES = new Set(["cancelled", "rejected", "failed", "expired", "payment_failed", "failed_refund", "refund_failed", "cancellation_rejected", "refund_rejected"]);

// Visual tone for a status, shared by the order list, tracking page and confirmation.
export function orderStatusTone(status) {
  if (SUCCESS_STATUSES.has(status)) return "success";
  if (DANGER_STATUSES.has(status)) return "danger";
  if (ATTENTION_STATUSES.has(status)) return "attention";
  if (ACTIVE_STATUSES.has(status)) return "active";
  return "neutral";
}

const ORDER_PROGRESS = [
  { key: "placed", label: "Order placed", rank: 0 },
  { key: "payment", label: "Payment confirmed", rank: 1 },
  { key: "confirmed", label: "Confirmed", rank: 2 },
  { key: "processing", label: "Preparing", rank: 3 },
  { key: "packed", label: "Packed", rank: 4 },
  { key: "dispatched", label: "On the way", rank: 5 },
  { key: "delivered", label: "Delivered", rank: 6 },
];
const STATUS_RANK = Object.freeze({
  confirmed: 2, processing: 3, packed: 4, dispatched: 5, in_transit: 5, out_for_delivery: 5,
  delivered: 6, fulfilled: 6, partially_fulfilled: 4,
});

// Progress is derived only from the real order and payment status. An order that waits for
// payment never shows fulfillment steps as started.
export function orderProgressSteps(order, trackingStatus) {
  const status = trackingStatus || order?.status || "";
  const paid = order?.paymentStatus === "paid";
  const terminal = ["cancelled", "rejected", "expired", "failed"].includes(status);
  const awaitingPayment = ["pending_payment", "pending"].includes(status);
  if (terminal) return ORDER_PROGRESS.map(step => ({ ...step, state: step.key === "placed" ? "complete" : "upcoming" }));
  if (awaitingPayment) {
    return ORDER_PROGRESS.map(step => ({ ...step, state: step.key === "placed" ? "complete" : step.key === "payment" ? "current" : "upcoming" }));
  }
  const rank = STATUS_RANK[status] ?? (paid ? 2 : 1);
  return ORDER_PROGRESS.map(step => {
    let state = "upcoming";
    if (step.rank < rank) state = "complete";
    else if (step.rank === rank) state = "current";
    return { ...step, state };
  });
}

// What the customer should expect next. Wording stays truthful for the current
// online-payment-later architecture: no payment, confirmation or shipment is invented.
export function orderNextStep(order, trackingStatus) {
  const status = trackingStatus || order?.status || "";
  if (status === "pending_payment" || status === "pending") {
    return {
      tone: "attention",
      title: "Payment is pending",
      body: "Online payment is not available yet, so no money has been taken. Your order is saved with this order number. Check this page for updates.",
    };
  }
  if (status === "confirmed") return { tone: "active", title: "Order confirmed", body: "The farmer has confirmed your order and will start preparing it soon." };
  if (status === "processing") return { tone: "active", title: "Being prepared", body: "The farmer is preparing your order. Updates will appear here as the status changes." };
  if (status === "packed") return { tone: "active", title: "Packed", body: "Your order is packed and waits for dispatch." };
  if (["dispatched", "in_transit", "out_for_delivery"].includes(status)) return { tone: "active", title: "On the way", body: "Your order is on the way. Delivery updates are reported by the farmer." };
  if (["delivered", "fulfilled"].includes(status)) return { tone: "success", title: "Delivered", body: "This order is marked as delivered." };
  if (status === "cancelled") return { tone: "danger", title: "Order cancelled", body: "This order was cancelled. Any refund is shown in the payment details below." };
  if (status === "expired") return { tone: "danger", title: "Order expired", body: "This order expired before payment was confirmed." };
  if (status === "rejected") return { tone: "danger", title: "Order not accepted", body: "This order was not accepted. No further action is needed from you." };
  if (status === "partially_fulfilled") return { tone: "attention", title: "Part of this order changed", body: "One or more farmer orders were cancelled. The remaining items continue below." };
  return { tone: "neutral", title: "Order updates", body: "Order updates will appear here as the status changes." };
}

export function orderTimeline(events = []) {
  if (!Array.isArray(events)) return [];
  return [...events].sort((a, b) => {
    const time = String(a.created_at || "").localeCompare(String(b.created_at || ""));
    return time || Number(a.id || 0) - Number(b.id || 0);
  });
}

export function formatOrderTimestamp(value, locale) {
  if (typeof value !== "string" || !value) return "Time not recorded";
  const iso = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "Time unavailable" : date.toLocaleString(locale);
}

export async function getRefundIdempotencyKey(payload, {
  storage = globalThis.sessionStorage,
  cryptoProvider = globalThis.crypto,
} = {}) {
  if (!storage || !cryptoProvider?.subtle?.digest || !cryptoProvider.randomUUID) {
    throw new Error("Secure storage is unavailable; this refund request cannot be retried safely.");
  }
  const normalized = JSON.stringify({
    orderId: String(payload.orderId),
    fulfillmentId: String(payload.fulfillmentId),
    amountMinor: payload.amountMinor ?? null,
    reason: payload.reason?.trim() || null,
  });
  const digest = await cryptoProvider.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  const fingerprint = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
  const storageKey = `farmer-store.pending-refund.${fingerprint}`;
  let key = storage.getItem(storageKey);
  if (!key) {
    key = cryptoProvider.randomUUID();
    storage.setItem(storageKey, key);
  }
  return { key, storageKey };
}

export function clearRefundIdempotencyKey(storageKey, storage = globalThis.sessionStorage) {
  storage?.removeItem(storageKey);
}
