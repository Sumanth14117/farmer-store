// Pure presentation model for the farmer dashboard "Needs attention" queue.
// Every count and status comes from the API; this module only groups and
// prioritises what the server already reported. It never invents thresholds
// or statuses.
export function pluralLabel(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function buildFarmerAttentionItems({ productSummary, orders, analyticsSummary } = {}) {
  const summary = productSummary || {};
  const orderList = Array.isArray(orders) ? orders : [];
  const items = [];

  const awaitingAcceptance = orderList.filter(
    ({ order, fulfillment }) =>
      order?.paymentStatus === "paid" &&
      fulfillment?.status === "confirmed" &&
      !fulfillment?.acceptedAt
  );
  if (awaitingAcceptance.length > 0) {
    items.push({
      id: "orders-awaiting-acceptance",
      priority: 1,
      tone: "warning",
      title: "Orders awaiting your acceptance",
      detail: `${pluralLabel(awaitingAcceptance.length, "paid order")} is ready for you to accept or reject.`,
      count: awaitingAcceptance.length,
      to: "/farmer/orders",
      actionLabel: "Review orders",
    });
  }

  const pendingCancellations = orderList.flatMap(({ cancellationRequests }) =>
    Array.isArray(cancellationRequests) ? cancellationRequests : []
  ).filter((request) => request?.status === "pending");
  if (pendingCancellations.length > 0) {
    items.push({
      id: "cancellation-requests",
      priority: 2,
      tone: "warning",
      title: "Cancellation requests to decide",
      detail: `${pluralLabel(pendingCancellations.length, "cancellation request")} needs your decision.`,
      count: pendingCancellations.length,
      to: "/farmer/orders",
      actionLabel: "Decide requests",
    });
  }

  const etaAttention = orderList.filter(({ fulfillment }) => {
    const state = fulfillment?.delivery?.etaState;
    return state === "stale" || state === "unavailable" || state === "invalid";
  });
  if (etaAttention.length > 0) {
    items.push({
      id: "delivery-estimates",
      priority: 3,
      tone: "warning",
      title: "Delivery estimates need an update",
      detail: `${pluralLabel(etaAttention.length, "active delivery")} has a stale or unavailable estimate.`,
      count: etaAttention.length,
      to: "/farmer/orders",
      actionLabel: "Update estimates",
    });
  }

  const rejected = Number(summary.rejected) || 0;
  if (rejected > 0) {
    items.push({
      id: "rejected-listings",
      priority: 4,
      tone: "danger",
      title: "Listings rejected during review",
      detail: `${pluralLabel(rejected, "listing")} needs changes before it can be resubmitted.`,
      count: rejected,
      to: "/farmer/products",
      actionLabel: "Manage products",
    });
  }

  const pendingReview = Number(summary.pending) || 0;
  if (pendingReview > 0) {
    items.push({
      id: "pending-review-listings",
      priority: 5,
      tone: "info",
      title: "Listings pending review",
      detail: `${pluralLabel(pendingReview, "listing")} is waiting for moderation.`,
      count: pendingReview,
      to: "/farmer/products",
      actionLabel: "View listings",
    });
  }

  const unavailable = Number(summary.unavailable) || 0;
  if (unavailable > 0) {
    items.push({
      id: "unavailable-listings",
      priority: 6,
      tone: "info",
      title: "Unavailable or out-of-stock listings",
      detail: `${pluralLabel(unavailable, "listing")} is not currently available to buyers.`,
      count: unavailable,
      to: "/farmer/products",
      actionLabel: "Update stock",
    });
  }

  // Analytics summary is optional supporting context; it must never create
  // fabricated attention items. Only surface an explicit excluded-orders note
  // when the server actually reported excluded orders.
  const excludedOrders = Number(analyticsSummary?.excludedOrders) || 0;
  if (excludedOrders > 0) {
    items.push({
      id: "excluded-analytics-orders",
      priority: 7,
      tone: "info",
      title: "Orders excluded from sales figures",
      detail: `${pluralLabel(excludedOrders, "order")} was excluded from the 30-day sales summary.`,
      count: excludedOrders,
      to: "/farmer/analytics",
      actionLabel: "View analytics",
    });
  }

  return items.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}

export function hasAttentionItems(items) {
  return Array.isArray(items) && items.length > 0;
}
