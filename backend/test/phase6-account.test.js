"use strict";

// Phase 6: account ownership, profile validation, address rules and the
// process-scoped test harness contract.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fs-p6-account-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "79".repeat(32);
process.env.JWT_SECRET = "phase6-test-secret-not-a-real-credential-123456";
process.env.DB_FILE = path.join(temp, "test.sqlite");
process.env.ENV_FILE = path.join(temp, "missing-env");
process.env.EMAIL_PROVIDER = "test";
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "45".repeat(32);
process.env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION = "1";
process.env.ORDER_ADDRESS_ENCRYPTION_KEY_V1 = "ab".repeat(32);
process.env.DELIVERY_LOCATION_ENCRYPTION_KEY = "cd".repeat(32);

const db = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const { validateSecurityMode } = require("../securityMode");
const { safeUser } = require("../authSessions");
const PR = require("../passwordRecovery");
const PS = require("../passwordService");

let server;
let base;

function jar() {
  return {
    values: {},
    header() {
      return Object.entries(this.values).map(([key, value]) => `${key}=${value}`).join("; ");
    },
    capture(response) {
      const cookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
      for (const cookie of cookies) {
        const pair = cookie.split(";", 1)[0];
        const index = pair.indexOf("=");
        if (index > 0 && pair.slice(0, index).startsWith("fs_")) this.values[pair.slice(0, index)] = pair.slice(index + 1);
      }
    },
  };
}

async function request(pathname, { method = "GET", body, token, cookies } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookies?.header()) headers.Cookie = cookies.header();
  if (cookies?.values.fs_csrf) headers["X-CSRF-Token"] = decodeURIComponent(cookies.values.fs_csrf);
  const response = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  cookies?.capture(response);
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data };
}

async function signup(name, email) {
  const result = await request("/auth/signup", {
    method: "POST",
    body: { name, email, password: "phase6-browser-password-123" },
    cookies: jar(),
  });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  return result.data;
}

test("Phase 6 account profile, ownership, address CRUD and default rules", async (t) => {
  await db.ready;
  server = createApp({
    database: db,
    secret: process.env.JWT_SECRET,
    allowedOrigins: ["http://localhost:5173"],
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.closeAsync().catch(() => {});
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const customer = await signup("Phase Six Customer", "phase6-customer@example.test");
  const other = await signup("Other Phase Six Customer", "phase6-other@example.test");
  assert.equal(customer.user.role, "customer");
  assert.equal(customer.user.email_verified, true);

  // Profile reads and updates stay on the authenticated account.
  const read = await request("/profile", { token: customer.accessToken });
  assert.equal(read.response.status, 200);
  assert.equal(read.data.user.email, "phase6-customer@example.test");
  assert.equal("password_hash" in read.data.user, false, "profile responses never expose password hashes");
  assert.equal("mfa_secret_ciphertext" in read.data.user, false);

  const updated = await request("/profile", {
    token: customer.accessToken,
    method: "PATCH",
    body: { name: "Updated Phase Six", phone: "+91 90000 12345", profile_image_url: "https://example.test/avatar.jpg" },
  });
  assert.equal(updated.response.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.user.name, "Updated Phase Six");
  assert.equal(updated.data.user.email_verified, true, "saving a profile must not reset verification flags");
  assert.equal(updated.data.user.has_password, true);

  const otherRead = await request("/profile", { token: other.accessToken });
  assert.equal(otherRead.data.user.name, "Other Phase Six Customer", "each customer only reads their own profile");

  const roleEscalation = await request("/profile", {
    token: customer.accessToken,
    method: "PATCH",
    body: { role: "admin" },
  });
  assert.equal(roleEscalation.response.status, 400, "ordinary profile editing cannot change roles");
  const emailChange = await request("/profile", {
    token: customer.accessToken,
    method: "PATCH",
    body: { email: "attacker@example.test" },
  });
  assert.equal(emailChange.response.status, 400, "ordinary profile editing cannot change account identity");
  const badName = await request("/profile", { token: customer.accessToken, method: "PATCH", body: { name: "A" } });
  assert.equal(badName.response.status, 400);
  const badPhone = await request("/profile", { token: customer.accessToken, method: "PATCH", body: { phone: "1".repeat(31) } });
  const storedPhone = await get(db, "SELECT phone FROM users WHERE id=?", [customer.user.id]);
  assert.equal(badPhone.response.status, 400);
  assert.equal(storedPhone.phone, "+91 90000 12345", "rejected profile updates do not write partial changes");
  const badImage = await request("/profile", {
    token: customer.accessToken,
    method: "PATCH",
    body: { profile_image_url: "http://example.test/avatar.jpg" },
  });
  assert.equal(badImage.response.status, 400, "non-HTTPS profile images are rejected");

  const address = {
    name: "Phase Six Customer",
    phone: "+91 90000 12345",
    street: "12 Account Lane",
    city: "Mysuru",
    pincode: "570001",
  };

  // Validation mirrors the backend contract before anything is stored.
  const invalidPhone = await request("/customer/addresses", { token: customer.accessToken, method: "POST", body: { ...address, phone: "123" } });
  assert.equal(invalidPhone.response.status, 400);
  const invalidPin = await request("/customer/addresses", { token: customer.accessToken, method: "POST", body: { ...address, pincode: "!!" } });
  assert.equal(invalidPin.response.status, 400);
  const partialCoordinates = await request("/customer/addresses", { token: customer.accessToken, method: "POST", body: { ...address, latitude: 12.31 } });
  assert.equal(partialCoordinates.response.status, 400);

  // First address becomes default automatically.
  const first = await request("/customer/addresses", { token: customer.accessToken, method: "POST", body: address });
  assert.equal(first.response.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.address.isDefault, true);
  assert.equal(first.response.headers.get("cache-control"), "no-store");
  const firstId = first.data.address.id;

  const second = await request("/customer/addresses", {
    token: customer.accessToken,
    method: "POST",
    body: { ...address, street: "44 Second Street", isDefault: false },
  });
  assert.equal(second.response.status, 201);
  assert.equal(second.data.address.isDefault, false, "a second non-default address does not replace the default");
  const secondId = second.data.address.id;

  const makeDefault = await request(`/customer/addresses/${secondId}`, {
    token: customer.accessToken,
    method: "PATCH",
    body: { isDefault: true },
  });
  assert.equal(makeDefault.response.status, 200, JSON.stringify(makeDefault.data));
  assert.equal(makeDefault.data.address.isDefault, true);
  const firstAfter = await request("/customer/addresses", { token: customer.accessToken });
  assert.deepEqual(firstAfter.data.addresses.map((item) => [item.id, item.isDefault]), [[secondId, true], [firstId, false]]);

  const update = await request(`/customer/addresses/${firstId}`, {
    token: customer.accessToken,
    method: "PATCH",
    body: { ...address, street: "99 Updated Account Lane" },
  });
  assert.equal(update.response.status, 200);
  assert.equal(update.data.address.street, "99 Updated Account Lane");
  assert.equal(update.data.address.isDefault, false);

  // Cross-account isolation: list, update, delete and checkout lookup all deny.
  const foreignList = await request("/customer/addresses", { token: other.accessToken });
  assert.deepEqual(foreignList.data.addresses, []);
  const foreignUpdate = await request(`/customer/addresses/${firstId}`, { token: other.accessToken, method: "PATCH", body: { city: "Other" } });
  assert.equal(foreignUpdate.response.status, 404);
  const foreignDelete = await request(`/customer/addresses/${firstId}`, { token: other.accessToken, method: "DELETE", body: {} });
  assert.equal(foreignDelete.response.status, 404);
  const foreignCheckout = await request("/orders/delivery-options", {
    token: other.accessToken,
    method: "POST",
    body: { items: [{ productId: 1, quantity: 1 }], addressId: firstId },
  });
  assert.equal(foreignCheckout.response.status, 404, "another customer's saved address cannot be used at checkout");

  const deleted = await request(`/customer/addresses/${secondId}`, { token: customer.accessToken, method: "DELETE", body: {} });
  assert.equal(deleted.response.status, 204);
  const remaining = await request("/customer/addresses", { token: customer.accessToken });
  assert.deepEqual(remaining.data.addresses.map((item) => item.id), [firstId]);
  assert.equal(remaining.data.addresses[0].isDefault, true, "deleting the default promotes the next saved address");

  // Password reset goes through the router's real default handler, which must bind
  // the database instead of calling the recovery service without it.
  await t.test("password reset route uses the default database-bound handler", async () => {
    const issued = await PR.issueResetToken(db, { userId: customer.user.id, ipHash: "phase6-test-ip" });
    const newPassword = "phase6-new-password-is-long-enough-12345";
    const reset = await request("/auth/reset-password", { method: "POST", body: { token: issued.token, newPassword } });
    assert.equal(reset.response.status, 200, JSON.stringify(reset.data));
    assert.equal(reset.data.ok, true);
    const updated = await get(db, "SELECT password_hash FROM users WHERE id=?", [customer.user.id]);
    assert.equal((await PS.verifyPassword(newPassword, updated.password_hash)).ok, true);
  });
});

test("Phase 6 test harness safety and profile safe fields", () => {
  assert.throws(
    () => validateSecurityMode({ NODE_ENV: "production", DEPLOYMENT_ENV: "production", M3_TEST_SECURITY_BYPASS: "true" }),
    /prohibited in production/
  );
  assert.throws(
    () => validateSecurityMode({ NODE_ENV: "development", DEPLOYMENT_ENV: "development", M3_TEST_SECURITY_BYPASS: "true" }),
    /only with NODE_ENV=test/
  );
  assert.equal(validateSecurityMode({ NODE_ENV: "development", DEPLOYMENT_ENV: "development" }).testSecurityBypass, false);
  assert.equal(validateSecurityMode({ NODE_ENV: "test", DEPLOYMENT_ENV: "test", M3_TEST_SECURITY_BYPASS: "true" }).testSecurityBypass, true);

  const user = safeUser({
    id: 1, name: "Safe User", email: "safe@example.test", role: "customer", status: "active",
    phone: null, profile_image_url: null, google_sub: null, password_hash: "hash",
    email_verified: 1, mfa_enabled: 0,
  });
  assert.equal(user.email_verified, true);
  assert.equal(user.has_password, true);
  assert.equal(user.google_linked, false);
  assert.deepEqual(Object.keys(user).sort(), [
    "created_at", "email", "email_verified", "google_linked", "has_password", "id", "is_admin",
    "mfa_enabled", "name", "phone", "profile_image_url", "role", "status",
  ]);
  assert.equal("password_hash" in user, false);
});

test("Phase 6 backend test script pins the test environment and removes ambient PORT", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "scripts", "run-tests.cjs"), "utf8");
  assert.match(source, /NODE_ENV: "test"/);
  assert.match(source, /DEPLOYMENT_ENV: "test"/);
  assert.match(source, /M3_TEST_SECURITY_BYPASS: "true"/);
  assert.match(source, /delete env\.PORT/);
  assert.equal(require("../package.json").scripts.test, "node scripts/run-tests.cjs");
});
