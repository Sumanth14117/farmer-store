// M22 presentation helpers. Everything here is derived from server records:
// no courier, tracking number, delivery promise or notification success is
// invented in the browser.
import { pluralize } from "./pluralize.js";

export const FULFILLMENT_SEQUENCE = Object.freeze([
  "confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery", "delivered",
]);

export const PICKUP_FULFILLMENT_SEQUENCE = Object.freeze([
  "confirmed", "processing", "packed", "delivered",
]);

export const TERMINAL_FULFILLMENT_STATES = Object.freeze(["delivered", "cancelled", "rejected"]);

const EVENT_EXPLANATIONS = Object.freeze({
  order_placed: "You placed this order. It waits for payment confirmation.",
  order_confirmed: "Payment is verified and the order is confirmed.",
  payment_captured: "Payment was verified by the server.",
  fulfillment_confirmed: "A farmer received this part of your order.",
  farmer_accepted: "The farmer accepted this fulfillment.",
  processing_started: "The farmer started preparing this part of your order.",
  processing: "The farmer is preparing this part of your order.",
  packed: "This part of your order is packed.",
  dispatched: "The responsible farmer reported dispatch; no carrier confirmation is available.",
  in_transit: "The responsible farmer or administrator reported that delivery is in progress.",
  out_for_delivery: "The responsible farmer or administrator reported that delivery is out for delivery; no carrier confirmation is available.",
  delivered: "The responsible farmer marked this fulfillment as delivered; this is not independent proof of physical receipt.",
  pickup_ready: "The farmer marked this pickup order ready for collection.",
  pickup_collected: "This pickup order was marked as collected.",
  order_rejected: "A farmer could not fulfill this part. Review the refund status.",
  cancellation_requested: "A cancellation request was submitted and waits for a decision.",
  cancellation_approved: "The cancellation was approved. Stock is released.",
  cancellation_rejected: "The cancellation request was declined.",
  order_cancelled: "The order was cancelled before payment.",
  order_expired: "The payment window expired and the stock reservation was released.",
  refund_requested: "A refund request was recorded and needs review.",
  refund_approved: "The refund request was approved. Money has not moved yet.",
  refund_rejected: "The refund request was declined.",
  refund_processing: "The refund is being processed. This is not proof of payment.",
  refund_completed: "Verified refund evidence was recorded.",
  refund_failed: "The refund could not be completed.",
  delivery_eta_published: "An approximate delivery window was published. It is not guaranteed.",
  delivery_eta_updated: "The approximate delivery window changed.",
  delivery_exception_opened: "A delivery exception was recorded.",
  delivery_exception_resolved: "The delivery exception was resolved.",
  delivery_exception_reopened: "A resolved delivery exception was reopened.",
  fulfillment_assigned: "An administrator assigned this fulfillment to a farmer.",
  fulfillment_reassigned: "The responsible farmer for this fulfillment changed.",
});

export function trackingEventExplanation(eventType) {
  return EVENT_EXPLANATIONS[eventType] || "An order update was recorded.";
}

export function fulfillmentStepState(status, step, method = null) {
  if (status === "cancelled" || status === "rejected") {
    return step === "confirmed" ? "complete" : "skipped";
  }
  const sequence = method === "pickup" ? PICKUP_FULFILLMENT_SEQUENCE : FULFILLMENT_SEQUENCE;
  const current = sequence.indexOf(status);
  const index = sequence.indexOf(step);
  if (current < 0 || index < 0) return "pending";
  if (index < current) return "complete";
  if (index === current) return "current";
  return "pending";
}

export function fulfillmentEvents(events, fulfillmentId) {
  if (!Array.isArray(events)) return [];
  return events
    .filter((event) => Number(event?.fulfillment_id ?? event?.fulfillmentId) === Number(fulfillmentId))
    .slice()
    .sort((a, b) => String(a.created_at || a.createdAt || "").localeCompare(String(b.created_at || b.createdAt || ""))
      || Number(a.id || 0) - Number(b.id || 0));
}

export function multiFarmerProgress(fulfillments = []) {
  const entries = Array.isArray(fulfillments) ? fulfillments : [];
  if (!entries.length) return { farmerCount: 0, delivered: 0, active: 0, cancelled: 0, allDelivered: false };
  const delivered = entries.filter((entry) => entry.status === "delivered").length;
  const cancelled = entries.filter((entry) => ["cancelled", "rejected"].includes(entry.status)).length;
  return {
    farmerCount: entries.length,
    delivered,
    cancelled,
    active: entries.length - delivered - cancelled,
    allDelivered: delivered === entries.length,
  };
}

export const DELIVERY_JOB_STATUS_LABELS = Object.freeze({
  pending: "Waiting to send",
  processing: "Sending",
  delivered: "Delivered to push service",
  retrying: "Retry scheduled",
  failed: "Failed permanently",
  expired: "Expired before delivery",
});

export function deliveryJobStatusLabel(status) {
  return DELIVERY_JOB_STATUS_LABELS[status] || String(status || "Unknown").replaceAll("_", " ");
}

// A queued job is not a delivered notification. The admin view must say so.
export function deliveryJobHint(job) {
  if (!job) return "";
  if (job.status === "delivered") return "The push service accepted this message. The device may still be offline.";
  if (job.status === "retrying") return job.nextAttemptAt ? `Next attempt after ${job.nextAttemptAt} UTC.` : "A retry is scheduled.";
  if (job.status === "failed") return job.errorClass === "subscription_gone"
    ? "The device subscription is no longer valid. It was removed."
    : "This job will not be retried automatically.";
  if (job.status === "expired") return job.errorClass === "queue_quota" || job.errorClass === "queue_backlog"
    ? "The job was expired to keep the queue bounded. The in-app notification remains."
    : "The job expired before delivery. No notification was delivered.";
  if (job.status === "processing") return "A worker holds the delivery lease.";
  return "The job is stored durably and not yet sent.";
}

// Server timestamps are UTC without a zone marker. An expired job can never be
// retried, so the admin view disables the action instead of offering it.
export function jobExpired(job, now = new Date()) {
  if (!job?.expiresAt) return false;
  const text = String(job.expiresAt).replace(" ", "T");
  const value = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(text) ? text : `${text}Z`);
  return Number.isFinite(value) && value <= now.getTime();
}

export function adminOrderQuery(filters = {}) {
  const params = new URLSearchParams();
  const add = (key, value) => {
    if (value === undefined || value === null) return;
    const text = String(value).trim();
    if (!text || text === "all") return;
    params.set(key, text);
  };
  add("q", filters.query);
  add("status", filters.status);
  add("paymentStatus", filters.paymentStatus);
  add("from", filters.from);
  add("to", filters.to);
  if (filters.limit) params.set("limit", String(filters.limit));
  if (filters.offset) params.set("offset", String(filters.offset));
  return params.toString();
}

export function orderSearchSummary(total, returned) {
  if (!total) return "No orders match these filters.";
  return `Showing ${returned} of ${pluralize(total, "matching order")}.`;
}
