// M22-06 regression tests for the shared notification destination rules used by
// the service worker. The same classic script is loaded by frontend/public/sw.js.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const SOURCE = readFileSync(fileURLToPath(new URL("../public/pushTargets.js", import.meta.url)), "utf8");

function load() {
  const self = {};
  const context = vm.createContext({ self });
  vm.runInContext(SOURCE, context, { filename: "pushTargets.js" });
  return self.FarmerStorePushTargets;
}

const targets = load();

test("M22-06 each audience has one approved destination", () => {
  assert.equal(targets.targetForAudience("customer", 7), "/orders/7");
  assert.equal(targets.targetForAudience("farmer", 7), "/farmer/orders");
  assert.equal(targets.targetForAudience("admin", 7), "/admin/orders");
  assert.equal(targets.targetForAudience("customer", null), "/notifications");
  assert.equal(targets.targetForAudience("unknown", 7), "/orders/7", "an unknown role is treated as a customer");
  assert.equal(targets.normalizeTarget("/farmer/orders", "farmer", 7), "/farmer/orders");
  assert.equal(targets.normalizeTarget("/admin/orders", "admin", 7), "/admin/orders");
});

test("M22-06 a role mismatch falls back to the destination of the real audience", () => {
  assert.equal(targets.normalizeTarget("/admin/orders", "customer", 7), "/orders/7");
  assert.equal(targets.normalizeTarget("/orders/7", "farmer", 7), "/farmer/orders");
  assert.equal(targets.normalizeTarget("/orders/7", "admin", 7), "/admin/orders");
  assert.equal(targets.normalizeTarget("/orders/9", "customer", 7), "/orders/7", "a different order id is replaced");
  assert.equal(targets.normalizeTarget("/notifications", "customer", 7), "/notifications");
  assert.equal(targets.normalizeTarget("/notifications", "farmer", 7), "/farmer/orders");
});

test("M22-06 external, protocol-relative and malformed destinations are rejected", () => {
  const rejected = [
    "https://evil.example.com/orders/7",
    "http://localhost/orders/7",
    "//evil.example.com/orders/7",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "orders/7",
    "/orders/../admin/orders",
    "/orders/7?next=https://evil.example.com",
    "/orders/7#fragment",
    "/\\evil.example.com/orders/7",
    "/orders/7 ",
    "",
    null,
    undefined,
    42,
  ];
  for (const value of rejected) {
    assert.equal(targets.normalizeTarget(value, "customer", 7), "/orders/7", `rejected: ${String(value)}`);
  }
  assert.equal(targets.normalizeTarget("/orders/0", "customer", 7), "/orders/7");
  assert.equal(targets.normalizeTarget("/admin/orders", "customer", 7), "/orders/7");
});

test("M22-06 only approved same-origin paths pass the click guard", () => {
  for (const value of ["/orders/7", "/notifications", "/farmer/orders", "/admin/orders"]) {
    assert.equal(targets.isApprovedTarget(value), true);
  }
  for (const value of [
    "/orders/07", "/orders/7/../admin", "//evil.test/orders/7", "https://evil.test/orders/7",
    "/orders/7?x=1", "/admin", "/store", null, undefined,
  ]) {
    assert.equal(targets.isApprovedTarget(value), false, `must reject ${String(value)}`);
  }
});
