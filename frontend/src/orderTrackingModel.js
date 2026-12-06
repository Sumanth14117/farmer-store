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

export function trackingStatusLabel(status) {
  return TRACKING_STATUS_LABELS[status] || String(status || "Unknown").replaceAll("_", " ");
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
