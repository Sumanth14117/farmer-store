"use strict";

const COMPLETED_STATES = new Set(["delivered", "cancelled", "rejected"]);

function timestampMillis(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const input = value.includes("T") ? value.trim() : `${value.trim().replace(" ", "T")}Z`;
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(input)) return null;
  const calendarDate = /^(\d{4})-(\d{2})-(\d{2})T/.exec(input);
  if (!calendarDate) return null;
  const year = Number(calendarDate[1]), month = Number(calendarDate[2]), day = Number(calendarDate[3]);
  const normalizedDay = new Date(Date.UTC(year, month - 1, day));
  if (normalizedDay.getUTCFullYear() !== year || normalizedDay.getUTCMonth() + 1 !== month
    || normalizedDay.getUTCDate() !== day) return null;
  const result = Date.parse(input);
  return Number.isFinite(result) ? result : null;
}

function validEventId(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function eventAfterEta({ eventAt, eventId, etaAt, etaEventId }) {
  const hasEvent = (typeof eventAt === "string" && eventAt.trim())
    || eventId !== null && eventId !== undefined;
  if (!hasEvent) return false;

  const eventSequence = validEventId(eventId);
  const etaSequence = validEventId(etaEventId);
  if (eventSequence !== null && etaSequence !== null) return eventSequence >= etaSequence;

  const eventMillis = timestampMillis(eventAt);
  const etaMillis = timestampMillis(etaAt);
  if (eventMillis !== null && etaMillis !== null) {
    if (eventMillis !== etaMillis) return eventMillis > etaMillis;
    // Timestamps are second-precision in SQLite. Equal times with no reliable
    // sequence cannot establish freshness, so fail conservatively as stale.
    return true;
  }
  // A relevant event exists but neither sequence nor timestamp can establish
  // its position relative to the ETA. Do not call the estimate current.
  return true;
}

function describeDeliveryEta({
  method,
  earliestAt,
  latestAt,
  updatedAt = null,
  quotedAt = null,
  updatedByRole = null,
  modelVersion = null,
  currentModelVersion = null,
  fulfillmentStatus = null,
  progressAt = null,
  responsibilityChangedAt = null,
  etaEventId = null,
  progressEventId = null,
  responsibilityEventId = null,
  exceptionAt = null,
  exceptionEventId = null,
  openExceptionCount = 0,
  now = new Date(),
} = {}) {
  if (method !== "delivery") return { state: "not_applicable", source: "none", staleReason: null };
  const base = { earliestAt: earliestAt || null, latestAt: latestAt || null };
  if (!earliestAt || !latestAt) {
    return { ...base, state: "unavailable", source: "none", staleReason: null };
  }

  const earliest = timestampMillis(earliestAt);
  const latest = timestampMillis(latestAt);
  const nowMillis = now instanceof Date ? now.getTime() : timestampMillis(String(now));
  const source = updatedByRole === "farmer" ? "farmer_reported"
    : updatedByRole === "admin" ? "admin_reported"
      : (updatedByRole === "system" || !updatedByRole) && typeof modelVersion === "string" && modelVersion.trim()
        ? "configured_approximation" : "unknown";
  const lastUpdatedAt = updatedAt || quotedAt || null;
  const updatedMillis = timestampMillis(lastUpdatedAt);
  if (earliest === null || latest === null || latest < earliest || !Number.isFinite(nowMillis)
    || updatedMillis === null || source === "unknown") {
    return { ...base, state: "invalid", source, lastUpdatedAt, staleReason: null };
  }
  if (COMPLETED_STATES.has(fulfillmentStatus)) {
    return { ...base, state: "completed", source, lastUpdatedAt, staleReason: null };
  }
  if (source === "configured_approximation" && modelVersion !== currentModelVersion) {
    return { ...base, state: "stale", source, lastUpdatedAt, staleReason: "model_changed" };
  }
  if (latest <= nowMillis) {
    return { ...base, state: "stale", source, lastUpdatedAt, staleReason: "window_elapsed" };
  }
  if (eventAfterEta({ eventAt: progressAt, eventId: progressEventId, etaAt: lastUpdatedAt, etaEventId })) {
    return { ...base, state: "stale", source, lastUpdatedAt, staleReason: "progress_changed" };
  }
  if (eventAfterEta({
    eventAt: responsibilityChangedAt, eventId: responsibilityEventId, etaAt: lastUpdatedAt, etaEventId,
  })) {
    return { ...base, state: "stale", source, lastUpdatedAt, staleReason: "responsibility_changed" };
  }
  if ((Number.isSafeInteger(openExceptionCount) && openExceptionCount > 0)
    || eventAfterEta({ eventAt: exceptionAt, eventId: exceptionEventId, etaAt: lastUpdatedAt, etaEventId })) {
    return { ...base, state: "stale", source, lastUpdatedAt, staleReason: "delivery_exception" };
  }
  return { ...base, state: "current", source, lastUpdatedAt, staleReason: null };
}

module.exports = { describeDeliveryEta, timestampMillis };
