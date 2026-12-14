import test from "node:test";
import assert from "node:assert/strict";
import {
  adminNavigationDestinations,
  adminNavigationLinks,
  isAdminNavigationVisible,
} from "./adminNavigation.js";

test("admin navigation reaches every requested destination", () => {
  const targets = adminNavigationLinks.map((link) => link.to);
  for (const destination of ["/dashboard", "/admin/users", "/admin/farmer-applications", "/admin/analytics"]) {
    assert.ok(targets.includes(destination), `missing admin destination ${destination}`);
  }
  assert.deepEqual(
    [...adminNavigationDestinations].sort(),
    ["/admin/analytics", "/admin/farmer-applications", "/admin/users", "/dashboard"].sort()
  );
});

test("existing admin links stay in the admin navigation", () => {
  const targets = adminNavigationLinks.map((link) => link.to);
  for (const existing of ["/admin/products", "/admin/coupons", "/admin/order-requests", "/admin/orders"]) {
    assert.ok(targets.includes(existing), `missing existing admin link ${existing}`);
  }
  assert.equal(new Set(targets).size, targets.length, "admin links must be unique");
  assert.equal(adminNavigationLinks.length, 8);
});

test("admin navigation is visible only to verified admins", () => {
  assert.equal(isAdminNavigationVisible({ role: "admin" }, false), true);
  assert.equal(isAdminNavigationVisible({ role: "admin" }, true), false);
  assert.equal(isAdminNavigationVisible({ role: "customer" }, false), false);
  assert.equal(isAdminNavigationVisible({ role: "farmer" }, false), false);
  assert.equal(isAdminNavigationVisible(null, false), false);
  assert.equal(isAdminNavigationVisible(undefined, false), false);
});
