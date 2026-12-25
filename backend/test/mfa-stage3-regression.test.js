"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mfa-stage3-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "false";
process.env.ENABLE_PERSISTENT_RATE_LIMITS = "false";
process.env.JWT_SECRET = "mfa-stage3-test-secret-12345678901234567890";
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.DB_FILE = path.join(root, "mfa-stage3.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.FRONTEND_BASE_URL = "http://localhost:5173";

const database = require("../db");
const { createApp } = require("../index");
const { get, run } = require("../sqlite");
const MFA = require("../mfaService");

let db;
let server;
let base;

function cookieJar() {
  const jar = {
    values: {},
    header() {
      return Object.entries(this.values).map(([name, value]) => `${name}=${value}`).join("; ");
    },
    capture(header) {
      for (const match of String(header || "").matchAll(/(?:^|,\s*)([^=;,\s]+)=([^;]*)/g)) {
        if (match[1].startsWith("fs_")) this.values[match[1]] = match[2].trim();
      }
    },
  };
  return jar;
}

async function request(pathname, { method = "GET", body, token, cookies, csrf } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookies?.header()) headers.Cookie = cookies.header();
  const csrfToken = csrf === undefined
    ? (cookies?.values?.fs_csrf ? decodeURIComponent(cookies.values.fs_csrf) : undefined)
    : csrf;
  if (csrfToken) headers["X-CSRF-Token"] = csrfToken;
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  cookies?.capture(response.headers.get("set-cookie"));
  let data = {};
  try { data = await response.json(); } catch {}
  return { response, data };
}

async function passwordAccount(label) {
  const cookies = cookieJar();
  const password = "stage3-test-password-123456789";
  const signup = await request("/auth/signup", {
    method: "POST",
    cookies,
    body: { name: "Stage 3 User", email: `${label}@example.test`, password },
  });
  assert.equal(signup.response.status, 201);
  return { cookies, password, token: signup.data.accessToken, id: signup.data.user.id };
}

test.before(async () => {
  db = database.createDatabase(path.join(root, "mfa-stage3.sqlite"));
  await db.ready;
  const app = createApp({ database: db, secret: process.env.JWT_SECRET, rateLimit: (_req, _res, next) => next() });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (db) await db.closeAsync().catch(() => {});
  await database.closeAsync().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test("expired MFA setup cannot be confirmed", async () => {
  const account = await passwordAccount("stage3-expired");
  const setup = await request("/auth/mfa/setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { currentPassword: account.password },
  });
  assert.equal(setup.response.status, 200);

  await run(db, "UPDATE users SET mfa_setup_expires_at=? WHERE id=?", [
    new Date(Date.now() - 60_000).toISOString(),
    account.id,
  ]);

  const confirm = await request("/auth/mfa/verify-enable", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { code: MFA.totpCode(setup.data.secret) },
  });
  assert.equal(confirm.response.status, 400);
  assert.equal((await get(db, "SELECT mfa_enabled FROM users WHERE id=?", [account.id])).mfa_enabled, 0);

  const cancelled = await request("/auth/mfa/cancel-setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: {},
  });
  assert.equal(cancelled.response.status, 200);
});

test("cancelled MFA setup cannot be confirmed", async () => {
  const account = await passwordAccount("stage3-cancelled");
  const setup = await request("/auth/mfa/setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { currentPassword: account.password },
  });
  assert.equal(setup.response.status, 200);

  const cancel = await request("/auth/mfa/cancel-setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: {},
  });
  assert.equal(cancel.response.status, 200);

  const confirm = await request("/auth/mfa/verify-enable", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { code: MFA.totpCode(setup.data.secret) },
  });
  assert.equal(confirm.response.status, 400);
  assert.equal((await get(db, "SELECT mfa_enabled FROM users WHERE id=?", [account.id])).mfa_enabled, 0);
});

test("setup cancellation does not disable already enabled MFA", async () => {
  const account = await passwordAccount("stage3-cancel-enabled");
  const setup = await request("/auth/mfa/setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { currentPassword: account.password },
  });
  assert.equal(setup.response.status, 200);
  const enable = await request("/auth/mfa/verify-enable", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { code: MFA.totpCode(setup.data.secret) },
  });
  assert.equal(enable.response.status, 200);

  const login = await request("/auth/login", {
    method: "POST",
    body: { email: "stage3-cancel-enabled@example.test", password: account.password },
  });
  assert.equal(login.data.mfaRequired, true);
  const cookies = cookieJar();
  const completed = await request("/auth/mfa/verify-login", {
    method: "POST",
    cookies,
    body: { challengeToken: login.data.challengeToken, recoveryCode: enable.data.recoveryCodes[1] },
  });
  assert.equal(completed.response.status, 200);

  const before = await get(db, "SELECT mfa_enabled, mfa_secret_ciphertext FROM users WHERE id=?", [account.id]);
  const cancel = await request("/auth/mfa/cancel-setup", {
    method: "POST",
    cookies,
    token: completed.data.accessToken,
    body: {},
  });
  assert.equal(cancel.response.status, 200);
  const after = await get(db, "SELECT mfa_enabled, mfa_secret_ciphertext FROM users WHERE id=?", [account.id]);
  assert.equal(after.mfa_enabled, 1);
  assert.equal(after.mfa_secret_ciphertext, before.mfa_secret_ciphertext);
});

test("CSRF is enforced on MFA endpoints", async () => {
  const account = await passwordAccount("stage3-csrf");
  const setup = await request("/auth/mfa/setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { currentPassword: account.password },
  });
  assert.equal(setup.response.status, 200);

  const missingSetup = await request("/auth/mfa/setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { currentPassword: account.password },
    csrf: "",
  });
  assert.equal(missingSetup.response.status, 403);
  assert.equal(missingSetup.data.error, "CSRF validation failed");

  const invalidSetup = await request("/auth/mfa/setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { currentPassword: account.password },
    csrf: "invalid-csrf-token",
  });
  assert.equal(invalidSetup.response.status, 403);
  assert.equal(invalidSetup.data.error, "CSRF validation failed");

  const cancelBeforeValid = await request("/auth/mfa/cancel-setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: {},
  });
  assert.equal(cancelBeforeValid.response.status, 200);

  const validSetup = await request("/auth/mfa/setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { currentPassword: account.password },
  });
  assert.equal(validSetup.response.status, 200);

  const missingCancel = await request("/auth/mfa/cancel-setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: {},
    csrf: "",
  });
  assert.equal(missingCancel.response.status, 403);
  assert.equal(missingCancel.data.error, "CSRF validation failed");

  const missingVerify = await request("/auth/mfa/verify-enable", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { code: "000000" },
    csrf: "",
  });
  assert.equal(missingVerify.response.status, 403);
  assert.equal(missingVerify.data.error, "CSRF validation failed");

  const missingDisable = await request("/auth/mfa/disable", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { currentPassword: account.password, code: "000000" },
    csrf: "",
  });
  assert.equal(missingDisable.response.status, 403);
  assert.equal(missingDisable.data.error, "CSRF validation failed");
});

test("concurrent recovery-code consumption allows only one success", async () => {
  const account = await passwordAccount("stage3-recovery-race");
  const setup = await request("/auth/mfa/setup", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { currentPassword: account.password },
  });
  assert.equal(setup.response.status, 200);
  const enable = await request("/auth/mfa/verify-enable", {
    method: "POST",
    cookies: account.cookies,
    token: account.token,
    body: { code: MFA.totpCode(setup.data.secret) },
  });
  assert.equal(enable.response.status, 200);

  const recoveryCode = enable.data.recoveryCodes[0];

  const firstLogin = await request("/auth/login", {
    method: "POST",
    body: { email: "stage3-recovery-race@example.test", password: account.password },
  });
  assert.equal(firstLogin.data.mfaRequired, true);
  const secondLogin = await request("/auth/login", {
    method: "POST",
    body: { email: "stage3-recovery-race@example.test", password: account.password },
  });
  assert.equal(secondLogin.data.mfaRequired, true);

  const firstCookies = cookieJar();
  const secondCookies = cookieJar();
  const results = await Promise.all([
    request("/auth/mfa/verify-login", {
      method: "POST",
      cookies: firstCookies,
      body: { challengeToken: firstLogin.data.challengeToken, recoveryCode },
    }),
    request("/auth/mfa/verify-login", {
      method: "POST",
      cookies: secondCookies,
      body: { challengeToken: secondLogin.data.challengeToken, recoveryCode },
    }),
  ]);

  assert.deepEqual(results.map((result) => result.response.status).sort(), [200, 401]);
  const user = await get(db, "SELECT mfa_recovery_codes_json FROM users WHERE id=?", [account.id]);
  const codes = JSON.parse(user.mfa_recovery_codes_json);
  assert.equal(codes.includes(MFA.hashRecoveryCode(recoveryCode)), false);
});
