import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function source(name) {
  return readFileSync(path.join(frontendRoot, "src", name), "utf8");
}

test("Phase 5.1 public marketplace routes are Shell-rendered for guests", () => {
  const app = source("App.jsx");
  for (const route of ["/store", "/products/:id", "/nearby", "/compare"]) {
    const escaped = route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(app, new RegExp(`<Route path="${escaped}" element=\\{<Shell`), `${route} must be public`);
  }
  // /farmers/:publicId stays public.
  assert.match(app, /<Route path="\/farmers\/:publicId" element=\{<Shell/);
});

test("Phase 5.1 protected routes stay login-gated", () => {
  const app = source("App.jsx");
  for (const route of ["/cart", "/checkout", "/wishlist", "/recently-viewed", "/orders", "/orders/:id", "/notifications", "/profile", "/account-security", "/farmer-application"]) {
    const escaped = route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(app, new RegExp(`<Route path="${escaped}" element=\\{page\\(`), `${route} must stay protected`);
  }
  // Farmer and admin dashboards stay protected.
  assert.match(app, /<Route path="\/farmer\/products" element=\{farmerPage\(/);
  assert.match(app, /<Route path="\/dashboard" element=\{adminPage\(/);
  assert.match(app, /<Route path="\/admin\/users" element=\{adminPage\(/);
});

test("Phase 5.1 guest Add to Cart requests authentication", () => {
  for (const file of ["FarmerStore.jsx", "ProductDetail.jsx", "ComparePrices.jsx"]) {
    const src = source(file);
    assert.match(src, /if \(!user\)/, `${file} must guard against guests`);
    assert.match(src, /\/login\?returnTo=/, `${file} must redirect guests to login with returnTo`);
  }
  // Landing page cart helper also guards.
  assert.match(source("App.jsx"), /if \(!user\) \{ navigate\(`\/login\?returnTo=/);
});

test("Phase 5.1 Login validates internal return destinations", () => {
  const src = source("Login.jsx");
  const helper = source("returnTo.js");
  assert.match(src, /explicitReturnTo/);
  assert.match(helper, /startsWith\("\/"\)/);
  assert.match(helper, /startsWith\("\/\/"\)/);
  assert.match(src, /returnTo/);
  // The customer default destination is the marketplace.
  assert.match(helper, /DEFAULT_CUSTOMER_HOME = "\/marketplace"/);
});

test("Phase 5.1 AuthCallback honours a safe returnTo", () => {
  const src = source("AuthCallback.jsx");
  assert.match(src, /returnTo/);
  assert.match(src, /readRememberedReturnTo/);
  assert.match(source("returnTo.js"), /sessionStorage/);
  assert.match(src, /navigate\(resolvePostLoginDestination\(data\.user, returnTo\)/);
});

test("Phase 5.1 no external open redirect in return handling", () => {
  const src = source("Login.jsx") + source("AuthCallback.jsx");
  assert.doesNotMatch(src, /window\.location\.href\s*=\s*returnTo|location\.assign\(returnTo\)/);
});