import test from "node:test";
import assert from "node:assert/strict";
import { archiveAdminCoupon, createAdminCoupon, getAdminCoupons, updateAdminCoupon, validateCoupon } from "../src/api.js";
import { draftFromCoupon, minorUnits, payloadFromDraft, statusFor } from "../src/couponModel.js";

test("coupon editor converts percentage, money and restrictions into minor-unit API payloads", () => {
  const draft = {
    code: " harvest10 ",
    discountType: "percentage",
    value: "12.5",
    minimum: "10.01",
    maximum: "5.25",
    globalLimit: "100",
    customerLimit: "2",
    farmerUserId: "7",
    startsAt: "",
    expiresAt: "",
    active: true,
    categoryIds: ["3", "4"],
    productIds: "11, 12",
  };
  const payload = payloadFromDraft(draft);
  assert.deepEqual(payload, {
    code: " harvest10 ", discountType: "percentage", value: 1250,
    minimumSubtotalMinor: 1001, maximumDiscountMinor: 525,
    maxRedemptions: 100, maxRedemptionsPerUser: 2, farmerUserId: 7,
    startsAt: null, expiresAt: null, active: true, categoryIds: [3, 4], productIds: [11, 12],
  });
  assert.equal(minorUnits("0"), 0);
  assert.throws(() => minorUnits("1.234"), /at most two decimal places/i);
  assert.throws(() => payloadFromDraft({ ...payload, value: "12.345" }), /at most two decimal places/i);
  assert.throws(() => payloadFromDraft({ ...payload, discountType: "percentage", value: "101" }), /maximum 100%/i);
  assert.throws(() => payloadFromDraft({ ...payload, value: "10", productIds: "11, 11" }), /unique positive product IDs/i);
  assert.equal(payloadFromDraft({ ...draft, customerLimit: "" }).maxRedemptionsPerUser, null,
    "an empty customer-limit field configures unlimited use");
});

test("coupon editor restores fixed discounts and renders lifecycle status", () => {
  const coupon = {
    code: "FIXED", discountType: "fixed", value: 250, minimumSubtotalMinor: 1000,
    maximumDiscountMinor: null, maxRedemptions: null, maxRedemptionsPerUser: 1,
    farmerUserId: null, startsAt: null, expiresAt: null, active: true,
    categoryIds: [], productIds: [], archivedAt: null,
  };
  const draft = draftFromCoupon(coupon);
  assert.equal(draft.value, "2.5");
  assert.equal(draft.minimum, "10");
  assert.equal(statusFor(coupon, new Date("2026-12-06T12:00:00Z")), "Active");
  assert.equal(statusFor({ ...coupon, active: false }, new Date("2026-12-06T12:00:00Z")), "Inactive");
  assert.equal(statusFor({ ...coupon, archivedAt: "2026-12-06 12:00:00" }, new Date("2026-12-06T12:00:00Z")), "Archived");
});

test("coupon API methods use customer validation and admin management endpoints", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options.method || "GET", body: options.body });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    await validateCoupon({ code: "SAVE", items: [{ productId: 1, quantity: 1 }] });
    await getAdminCoupons({ q: "save", status: "active" });
    await createAdminCoupon({ code: "SAVE" });
    await updateAdminCoupon(4, { active: false });
    await archiveAdminCoupon(4);
    assert.ok(calls[0].url.endsWith("/orders/coupons/validate"));
    assert.equal(calls[0].method, "POST");
    assert.match(calls[1].url, /\/admin\/coupons\?q=save&status=active$/);
    assert.equal(calls[2].url.endsWith("/admin/coupons"), true);
    assert.equal(calls[3].url.endsWith("/admin/coupons/4"), true);
    assert.equal(calls[3].method, "PATCH");
    assert.equal(calls[4].url.endsWith("/admin/coupons/4/archive"), true);
  } finally { globalThis.fetch = originalFetch; }
});
