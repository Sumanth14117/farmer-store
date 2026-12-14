"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { describeDeliveryEta } = require("../etaTransparency");

const eta = {
  method: "delivery",
  earliestAt: "2026-12-12 12:00:00",
  latestAt: "2026-12-12 13:00:00",
  updatedAt: "2026-12-12 10:00:00",
  updatedByRole: "farmer",
  now: new Date("2026-12-12T11:00:00.000Z"),
};

test("same-second progress is later than the ETA when immutable event IDs say so", () => {
  const result = describeDeliveryEta({
    ...eta,
    etaEventId: 40,
    progressAt: "2026-12-12 10:00:00",
    progressEventId: 41,
  });
  assert.equal(result.state, "stale");
  assert.equal(result.staleReason, "progress_changed");
});

test("same-second reassignment is later than the ETA when immutable event IDs say so", () => {
  const result = describeDeliveryEta({
    ...eta,
    etaEventId: 40,
    responsibilityChangedAt: "2026-12-12 10:00:00",
    responsibilityEventId: 41,
  });
  assert.equal(result.state, "stale");
  assert.equal(result.staleReason, "responsibility_changed");
});

test("same-second event ordering distinguishes earlier events from later events", () => {
  const earlier = describeDeliveryEta({
    ...eta, etaEventId: 40, progressAt: eta.updatedAt, progressEventId: 39,
  });
  const later = describeDeliveryEta({
    ...eta, etaEventId: 40, progressAt: eta.updatedAt, progressEventId: 41,
  });
  assert.equal(earlier.state, "current");
  assert.equal(later.state, "stale");
});

test("equal valid event IDs fail conservatively as stale", () => {
  const result = describeDeliveryEta({
    ...eta, etaEventId: 40, progressAt: eta.updatedAt, progressEventId: 40,
  });
  assert.equal(result.state, "stale");
  assert.equal(result.staleReason, "progress_changed");
});

test("equal timestamps without valid ordering metadata fail conservatively", () => {
  for (const progressEventId of [undefined, "not-an-id", 0, -1, 1.5]) {
    const result = describeDeliveryEta({
      ...eta, etaEventId: 40, progressAt: eta.updatedAt, progressEventId,
    });
    assert.equal(result.state, "stale");
    assert.equal(result.staleReason, "progress_changed");
  }
});

test("an active delivery exception qualifies an ETA even if it was subsequently edited", () => {
  const result = describeDeliveryEta({
    ...eta, etaEventId: 42, exceptionAt: "2026-12-12 10:00:00", exceptionEventId: 41,
    openExceptionCount: 1,
  });
  assert.equal(result.state, "stale");
  assert.equal(result.staleReason, "delivery_exception");
});

test("timestamp fallback still detects later events when event IDs are missing or malformed", () => {
  for (const [etaEventId, progressEventId] of [[undefined, undefined], ["bad", 0]]) {
    const result = describeDeliveryEta({
      ...eta, etaEventId, progressAt: "2026-12-12 10:00:01", progressEventId,
    });
    assert.equal(result.state, "stale");
    assert.equal(result.staleReason, "progress_changed");
  }
});

test("a delivery exception opened after an ETA makes it stale", () => {
  const result = describeDeliveryEta({
    ...eta, etaEventId: 40, exceptionAt: "2026-12-12 10:00:00", exceptionEventId: 41,
  });
  assert.equal(result.state, "stale");
  assert.equal(result.staleReason, "delivery_exception");
});

test("same-second exception freshness follows immutable event ordering", () => {
  const result = describeDeliveryEta({
    ...eta,
    etaEventId: 40,
    exceptionAt: eta.updatedAt,
    exceptionEventId: 41,
  });
  assert.equal(result.state, "stale");
  assert.equal(result.staleReason, "delivery_exception");
});

test("a new ETA after a resolved exception can be current", () => {
  const result = describeDeliveryEta({
    ...eta, etaEventId: 42, exceptionAt: "2026-12-12 10:00:00", exceptionEventId: 41,
  });
  assert.equal(result.state, "current");
});

test("resolving an exception after the ETA does not make that ETA current again", () => {
  const result = describeDeliveryEta({
    ...eta, etaEventId: 40, exceptionAt: "2026-12-12 10:00:00", exceptionEventId: 42,
  });
  assert.equal(result.state, "stale");
  assert.equal(result.staleReason, "delivery_exception");
});

test("an ETA expires at the exact latest instant", () => {
  const result = describeDeliveryEta({
    ...eta,
    earliestAt: "2026-12-12T10:00:00.000Z",
    latestAt: "2026-12-12T11:00:00.000Z",
    now: new Date("2026-12-12T11:00:00.000Z"),
  });
  assert.equal(result.state, "stale");
  assert.equal(result.staleReason, "window_elapsed");
});

test("a completed fulfillment stays completed despite later progress signals", () => {
  const result = describeDeliveryEta({
    ...eta,
    fulfillmentStatus: "delivered",
    etaEventId: 40,
    progressAt: "2026-12-12 10:01:00",
    progressEventId: 41,
    exceptionAt: "2026-12-12 10:02:00",
    exceptionEventId: 42,
  });
  assert.equal(result.state, "completed");
});
