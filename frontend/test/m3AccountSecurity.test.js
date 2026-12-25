import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router-dom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function harness(t, url, fetchHandler) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url });
  const old = { window: globalThis.window, document: globalThis.document, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"), fetch: globalThis.fetch, BroadcastChannel: globalThis.BroadcastChannel, Event: globalThis.Event, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  globalThis.BroadcastChannel = undefined;
  globalThis.Event = dom.window.Event;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = fetchHandler;
  const { createRoot } = await import("react-dom/client");
  const vite = await createServer({ root: frontendRoot, configFile: path.join(frontendRoot, "vite.config.js"), server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true, include: [] }, appType: "custom" });
  const root = createRoot(dom.window.document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    await vite.close();
    dom.window.close();
    globalThis.fetch = old.fetch;
    globalThis.window = old.window;
    globalThis.document = old.document;
    globalThis.BroadcastChannel = old.BroadcastChannel;
    globalThis.Event = old.Event;
    globalThis.IS_REACT_ACT_ENVIRONMENT = old.act;
    if (old.navigator) Object.defineProperty(globalThis, "navigator", old.navigator);
    else delete globalThis.navigator;
  });
  return { dom, root, vite };
}

function setInput(input, value) {
  const setter = Object.getOwnPropertyDescriptor(input.ownerDocument.defaultView.HTMLInputElement.prototype, "value").set;
  setter.call(input, value);
  input.dispatchEvent(new input.ownerDocument.defaultView.Event("input", { bubbles: true }));
  input.dispatchEvent(new input.ownerDocument.defaultView.Event("change", { bubbles: true }));
}

test("login component handles password login, MFA recovery code, loading, and invalid-code feedback", async (t) => {
  const calls = [];
  let rejectMfa = true;
  const { root, vite, dom } = await harness(t, "http://localhost/login", async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    calls.push({ pathname, options, body: options.body ? JSON.parse(options.body) : null });
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: false });
    if (pathname.endsWith("/auth/login")) return json({ mfaRequired: true, challengeToken: "one-time-challenge" });
    if (pathname.endsWith("/auth/mfa/verify-login")) {
      if (rejectMfa) return json({ error: "Invalid challenge or code" }, 401);
      return json({ accessToken: "short-lived-access", user: { id: 1, email: "customer@example.test" } });
    }
    return json({});
  });
  const { default: Login } = await vite.ssrLoadModule("/src/Login.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  const logins = [];
  const element = React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, null, React.createElement(AuthContext.Provider, { value: { login: (...args) => logins.push(args) } }, React.createElement(Login))));
  await act(async () => root.render(element));
  const inputs = dom.window.document.querySelectorAll("input");
  await act(async () => { setInput(inputs[0], "customer@example.test"); setInput(inputs[1], "correct password"); });
  await act(async () => dom.window.document.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.match(dom.window.document.body.textContent, /Verify it’s you/);
  assert.match(dom.window.document.body.textContent, /Authenticator code/);
  const toggle = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent.includes("recovery code"));
  await act(async () => toggle.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  await act(async () => setInput(dom.window.document.querySelector("input"), "A1B2-C3D4"));
  await act(async () => dom.window.document.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.match(dom.window.document.querySelector('[role="alert"]').textContent, /Invalid challenge or code/);
  assert.deepEqual(calls.find(call => call.pathname.endsWith("/auth/mfa/verify-login")).body, { challengeToken: "one-time-challenge", recoveryCode: "A1B2-C3D4" });
  rejectMfa = false;
  await act(async () => dom.window.document.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.equal(logins.length, 1);
  assert.equal(logins[0][0], "short-lived-access");
  assert.equal(calls.filter(call => call.pathname.endsWith("/auth/login")).length, 1);
});

test("login page exposes labeled fields, password visibility, and an honest Google availability state", async (t) => {
  const { root, vite, dom } = await harness(t, "http://localhost/login", async (url) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: false });
    return json({});
  });
  const { default: Login } = await vite.ssrLoadModule("/src/Login.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  await act(async () => root.render(React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, null, React.createElement(AuthContext.Provider, { value: { login() {} } }, React.createElement(Login))))));

  const email = dom.window.document.querySelector("#login-email");
  const password = dom.window.document.querySelector("#login-password");
  assert.equal(email.type, "email");
  assert.equal(email.required, true);
  assert.equal(email.autocomplete, "email");
  assert.equal(password.type, "password");
  assert.equal(password.autocomplete, "current-password");
  assert.ok(dom.window.document.querySelector('label[for="login-email"]'));
  assert.ok(dom.window.document.querySelector('label[for="login-password"]'));
  const reveal = dom.window.document.querySelector('button[aria-controls="login-password"]');
  assert.equal(reveal.getAttribute("aria-label"), "Show password");
  await act(async () => reveal.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(password.type, "text");
  assert.equal(reveal.getAttribute("aria-pressed"), "true");
  assert.match(dom.window.document.body.textContent, /Google sign-in unavailable/);
  assert.equal(dom.window.document.querySelector(".auth-google-button").disabled, true);
  assert.ok(dom.window.document.querySelector('a[href="/forgot-password"]'));
  assert.ok(dom.window.document.querySelector('a[href="/signup"]'));
});

test("login keeps its submit button busy while the authentication request is pending", async (t) => {
  let finishLogin;
  const { root, vite, dom } = await harness(t, "http://localhost/login", async (url) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: false });
    if (pathname.endsWith("/auth/login")) return new Promise((resolve) => { finishLogin = resolve; });
    return json({});
  });
  const { default: Login } = await vite.ssrLoadModule("/src/Login.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  const element = React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, null,
    React.createElement(AuthContext.Provider, { value: { login() {} } }, React.createElement(Login))));
  await act(async () => root.render(element));
  await act(async () => {
    setInput(dom.window.document.querySelector("#login-email"), "customer@example.test");
    setInput(dom.window.document.querySelector("#login-password"), "example-password-123");
  });
  await act(async () => {
    dom.window.document.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const submit = dom.window.document.querySelector(".auth-primary");
  assert.equal(submit.disabled, true);
  assert.equal(submit.getAttribute("aria-busy"), "true");
  assert.match(submit.textContent, /Signing in/);
  assert.ok(submit.querySelector(".auth-spinner"));
  await act(async () => {
    finishLogin(json({ accessToken: "short-lived-access", user: { id: 1, email: "customer@example.test" } }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(submit.disabled, false);
  assert.equal(submit.getAttribute("aria-busy"), "false");
});

test("signup preserves required fields, password confirmation, API payload, and email verification state", async (t) => {
  const calls = [];
  const { root, vite, dom } = await harness(t, "http://localhost/signup", async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ pathname, body });
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: false });
    if (pathname.endsWith("/auth/signup")) return json({ otpRequired: true, email: body.email, expiresAt: new Date(Date.now() + 600000).toISOString(), resendAfterSeconds: 60 });
    return json({});
  });
  const { default: Signup } = await vite.ssrLoadModule("/src/Signup.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  await act(async () => root.render(React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, null, React.createElement(AuthContext.Provider, { value: { login() {} } }, React.createElement(Signup))))));

  const name = dom.window.document.querySelector("#signup-name");
  const email = dom.window.document.querySelector("#signup-email");
  const password = dom.window.document.querySelector("#signup-password");
  const confirmation = dom.window.document.querySelector("#signup-confirm");
  assert.ok(dom.window.document.querySelector('a[href="/login"]'));
  assert.equal(name.required, true);
  assert.equal(name.minLength, 2);
  assert.equal(email.required, true);
  assert.equal(email.type, "email");
  assert.equal(password.required, true);
  assert.equal(password.minLength, 15);
  assert.equal(password.autocomplete, "new-password");
  assert.equal(confirmation.required, true);
  assert.equal(confirmation.minLength, 15);
  const showPassword = dom.window.document.querySelector('button[aria-controls="signup-password"]');
  const showConfirmation = dom.window.document.querySelector('button[aria-controls="signup-confirm"]');
  await act(async () => showPassword.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(password.type, "text");
  assert.equal(confirmation.type, "password", "revealing the new password leaves confirmation private");
  await act(async () => showConfirmation.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(confirmation.type, "text");
  await act(async () => showPassword.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(password.type, "password");
  assert.equal(confirmation.type, "text", "each signup password visibility control is independent");

  const inputs = { name: "Fresh Customer", email: "fresh@example.test", password: "fresh-password-123" };
  await act(async () => {
    setInput(name, inputs.name);
    setInput(email, inputs.email);
    setInput(password, inputs.password);
    setInput(confirmation, "different-password-123");
  });
  const form = dom.window.document.querySelector("form");
  await act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.match(dom.window.document.querySelector('[role="alert"]').textContent, /Passwords do not match/);
  assert.equal(calls.some((call) => call.pathname.endsWith("/auth/signup")), false);

  await act(async () => setInput(confirmation, inputs.password));
  await act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.deepEqual(calls.find((call) => call.pathname.endsWith("/auth/signup")).body, inputs);
  assert.match(dom.window.document.body.textContent, /Verify your email/);
  assert.equal(dom.window.document.querySelector("#otp-help") !== null, true);
});

test("Google-only password setup consumes the URL fragment and never persists its proof", async (t) => {
  const proof = "QwErTyUiOpAsDfGhJkLzXcVbNm1234567890abcd";
  const calls = [];
  let hasPassword = false;
  const { root, vite, dom } = await harness(t, `http://localhost/account-security#google-reauth=${proof}`, async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    calls.push({ pathname, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
    if (pathname.endsWith("/auth/verification-status")) return json({ emailVerified: true, canSetPasswordWithGoogle: !hasPassword, mfaEnabled: false });
    if (pathname.endsWith("/auth/sessions")) return json({ sessions: [{ id: "s1", isCurrent: true, device: "This device" }, { id: "s2", isCurrent: false, device: "Other device" }] });
    if (pathname.endsWith("/auth/security-events")) return json({ events: [{ event_type: "login_success", created_at: "2026-12-05T00:00:00.000Z" }] });
    if (pathname.endsWith("/auth/password")) { hasPassword = true; return json({ ok: true }); }
    if (pathname.endsWith("/auth/csrf")) return json({ csrfToken: "test-csrf" });
    if (pathname.endsWith("/auth/mfa/setup")) return json({ secret: "TEST-SECRET" });
    if (pathname.endsWith("/auth/mfa/verify-enable")) return json({ recoveryCodes: ["RECOVERY-CODE"] });
    return json({ ok: true });
  });
  const stored = [];
  const originalSet = dom.window.Storage.prototype.setItem;
  const originalGet = dom.window.Storage.prototype.getItem;
  dom.window.Storage.prototype.setItem = function (key, value) { stored.push([key, value]); return originalSet.call(this, key, value); };
  dom.window.Storage.prototype.getItem = function (key) { stored.push(["read", key]); return originalGet.call(this, key); };
  const { default: AccountSecurity } = await vite.ssrLoadModule("/src/AccountSecurity.jsx");
  await act(async () => root.render(React.createElement(AccountSecurity)));
  assert.equal(dom.window.location.hash, "");
  assert.match(dom.window.document.body.textContent, /Google verification complete/);
  assert.match(dom.window.document.body.textContent, /This device \(current session\)/);
  assert.match(dom.window.document.body.textContent, /Other device/);
  assert.match(dom.window.document.body.textContent, /login_success/);
  const password = [...dom.window.document.querySelectorAll("input")].find(input => input.type === "password");
  await act(async () => setInput(password, "new-account-password-long-12345"));
  const form = [...dom.window.document.querySelectorAll("form")].find(candidate => candidate.textContent.includes("New password"));
  await act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  const body = calls.find(call => call.pathname.endsWith("/auth/password")).body;
  assert.equal(body.googleReauthProof, proof);
  assert.deepEqual(stored, [], "proof is held in component memory and not read or written through Web Storage");
  assert.equal(dom.window.localStorage.length, 0);
  assert.equal(dom.window.sessionStorage.length, 0);

  const resend = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === "Resend verification");
  await act(async () => resend.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.ok(calls.some(call => call.pathname.endsWith("/auth/resend-verification") && call.method === "POST"));
  const revokeOthers = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === "Revoke other sessions");
  await act(async () => revokeOthers.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.ok(calls.some(call => call.pathname.endsWith("/auth/sessions/others") && call.method === "DELETE"));
  const revokeOne = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === "Revoke");
  await act(async () => revokeOne.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.ok(calls.some(call => call.pathname.endsWith("/auth/sessions/s2") && call.method === "DELETE"));
  const setupMfa = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === "Setup MFA");
  const mfaSetupPassword = dom.window.document.querySelector("#security-mfa-setup-password");
  await act(async () => setInput(mfaSetupPassword, "exact mfa setup password 123"));
  await act(async () => setupMfa.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(calls.find(call => call.pathname.endsWith("/auth/mfa/setup")).body.currentPassword, "exact mfa setup password 123");
  assert.equal(mfaSetupPassword.value, "", "successful setup clears the dedicated password input");
  assert.deepEqual(stored, [], "MFA setup credentials are never persisted through Web Storage");
  assert.equal(dom.window.localStorage.length, 0);
  assert.equal(dom.window.sessionStorage.length, 0);
  assert.match(dom.window.document.body.textContent, /TEST-SECRET/);
  const disableForm = [...dom.window.document.querySelectorAll("form")].find(form => form.textContent.includes("Disable MFA"));
  await act(async () => {
    setInput(disableForm.querySelector('input[type="password"]'), "disable-only password 123");
    setInput(disableForm.querySelector('input:not([type="password"])'), "123456");
  });
  await act(async () => disableForm.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.deepEqual(calls.find(call => call.pathname.endsWith("/auth/mfa/disable")).body,
    { currentPassword: "disable-only password 123", code: "123456" });
  const confirmForm = [...dom.window.document.querySelectorAll("form")].find(candidate => candidate.textContent.includes("Confirm enable"));
  await act(async () => setInput(confirmForm.querySelector("input"), "123456"));
  await act(async () => confirmForm.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.match(dom.window.document.body.textContent, /RECOVERY-CODE/);
  assert.ok(calls.some(call => call.pathname.endsWith("/auth/mfa/verify-enable") && call.method === "POST"));
});

test("recovery regeneration obtains CSRF and allows fresh verification after a lost response", async (t) => {
  const calls = [];
  let lost = true;
  const { root, vite, dom } = await harness(t, "http://localhost/account-security", async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/verification-status")) return json({ mfaEnabled: true });
    if (pathname.endsWith("/auth/sessions")) return json({ sessions: [] });
    if (pathname.endsWith("/auth/security-events")) return json({ events: [] });
    if (pathname.endsWith("/auth/csrf")) return json({ csrfToken: "test-csrf" });
    if (pathname.endsWith("/auth/mfa/recovery-codes/regenerate")) {
      calls.push({ body: JSON.parse(options.body), headers: options.headers });
      if (lost) throw new Error("Network unavailable");
      return json({ recoveryCodes: ["NEW-TEST-CODE"] });
    }
    return json({});
  });
  const { default: AccountSecurity } = await vite.ssrLoadModule("/src/AccountSecurity.jsx");
  await act(async () => root.render(React.createElement(AccountSecurity)));
  const form = [...dom.window.document.querySelectorAll("form")].find(el => el.textContent.includes("Regenerate recovery codes"));
  const input = form.querySelector("input");
  await act(async () => setInput(input, "123456"));
  await act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("X-CSRF-Token"), "test-csrf");
  assert.deepEqual(calls[0].body, { code: "123456" });
  assert.match(dom.window.document.body.textContent, /Delivery could not be confirmed/);
  lost = false;
  await act(async () => setInput(input, "654321"));
  await act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.equal(calls.length, 2);
  assert.match(form.textContent, /NEW-TEST-CODE/);
});

test("Google-only MFA setup requires a purpose-bound Google proof and CSRF", async (t) => {
  const proof = "A".repeat(40), calls = [];
  let csrfAvailable = false;
  const { root, vite, dom } = await harness(t, `http://localhost/account-security#mfa-reauth=${proof}&purpose=mfa_setup`, async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/verification-status")) return json({ canSetPasswordWithGoogle: true, mfaEnabled: false });
    if (pathname.endsWith("/auth/sessions")) return json({ sessions: [] });
    if (pathname.endsWith("/auth/security-events")) return json({ events: [] });
    if (pathname.endsWith("/auth/csrf")) return json({ csrfToken: csrfAvailable ? "test-csrf" : null });
    if (pathname.endsWith("/auth/mfa/setup")) {
      assert.ok(new Headers(options.headers).get("X-CSRF-Token") === "test-csrf");
      calls.push(JSON.parse(options.body));
      return json({ secret: "TEST-SETUP-SECRET" });
    }
    return json({});
  });
  const { default: AccountSecurity } = await vite.ssrLoadModule("/src/AccountSecurity.jsx");
  await act(async () => root.render(React.createElement(AccountSecurity)));
  assert.equal(dom.window.location.hash, "");
  assert.equal(dom.window.document.querySelector("#security-mfa-setup-password"), null);
  const setup = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === "Setup MFA");
  await act(async () => setup.click());
  assert.ok([...dom.window.document.querySelectorAll('[role="status"]')].some(el => /session could not be verified/.test(el.textContent)));
  assert.equal(calls.length, 0);
  csrfAvailable = true;
  await act(async () => setup.click());
  assert.ok(calls.length === 1 && calls[0].googleReauthProof === proof);
  assert.match(dom.window.document.body.textContent, /TEST-SETUP-SECRET/);
});

test("Google-only MFA requires fresh verification before setup or disable", async (t) => {
  const { root, vite, dom } = await harness(t, "http://localhost/account-security", async (url) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/verification-status")) return json({ canSetPasswordWithGoogle: true, mfaEnabled: true });
    return json({ sessions: [], events: [] });
  });
  const { default: AccountSecurity } = await vite.ssrLoadModule("/src/AccountSecurity.jsx");
  await act(async () => root.render(React.createElement(AccountSecurity)));
  const buttons = [...dom.window.document.querySelectorAll("button")];
  assert.ok(buttons.find(button => button.textContent === "Setup MFA").disabled);
  assert.ok(buttons.find(button => button.textContent === "Disable MFA").disabled);
  assert.match(dom.window.document.body.textContent, /Verify your Google identity recently/);
  assert.ok(buttons.find(button => button.textContent === "Verify with Google for MFA"));
});

test("Google MFA disable submits a fresh purpose-bound proof and recovery code", async (t) => {
  const proof = "B".repeat(40), calls = [];
  const { root, vite, dom } = await harness(t, `http://localhost/account-security#mfa-reauth=${proof}&purpose=mfa_disable`, async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/verification-status")) return json({ canSetPasswordWithGoogle: true, mfaEnabled: true });
    if (pathname.endsWith("/auth/sessions")) return json({ sessions: [] });
    if (pathname.endsWith("/auth/security-events")) return json({ events: [] });
    if (pathname.endsWith("/auth/mfa/disable")) { calls.push(JSON.parse(options.body)); return json({ ok: true }); }
    return json({});
  });
  const { default: AccountSecurity } = await vite.ssrLoadModule("/src/AccountSecurity.jsx");
  await act(async () => root.render(React.createElement(AccountSecurity)));
  const buttons = [...dom.window.document.querySelectorAll("button")];
  const toggle = buttons.find(button => button.textContent === "Use recovery code");
  await act(async () => toggle.click());
  const form = [...dom.window.document.querySelectorAll("form")].find(el => el.textContent.includes("Disable MFA"));
  await act(async () => setInput(form.querySelector("input"), "TEST-RECOVERY"));
  await act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.ok(calls.length === 1 && calls[0].googleReauthProof === proof && calls[0].recoveryCode === "TEST-RECOVERY");
  assert.equal(dom.window.location.hash, "");
  assert.equal(dom.window.localStorage.length, 0);
});

test("MFA setup requires a password and does not submit an empty value", async (t) => {
  const calls = [];
  const { root, vite, dom } = await harness(t, "http://localhost/account-security", async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    calls.push({ pathname, body: options.body ? JSON.parse(options.body) : null });
    if (pathname.endsWith("/auth/verification-status")) return json({ emailVerified: true, canSetPasswordWithGoogle: false, mfaEnabled: false });
    if (pathname.endsWith("/auth/sessions")) return json({ sessions: [] });
    if (pathname.endsWith("/auth/security-events")) return json({ events: [] });
    return json({});
  });
  const { default: AccountSecurity } = await vite.ssrLoadModule("/src/AccountSecurity.jsx");
  await act(async () => root.render(React.createElement(AccountSecurity)));
  const input = dom.window.document.querySelector("#security-mfa-setup-password");
  assert.equal(input.required, true);
  const setup = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === "Setup MFA");
  await act(async () => setup.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.match(dom.window.document.querySelector('[role="status"]').textContent, /Enter your current password to set up MFA/);
  assert.equal(calls.some(call => call.pathname.endsWith("/auth/mfa/setup")), false);
});

test("MFA setup displays the backend error for an incorrect password without echoing the input", async (t) => {
  const calls = [];
  const wrongPassword = "incorrect mfa setup password 123";
  const { root, vite, dom } = await harness(t, "http://localhost/account-security", async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    calls.push({ pathname, body: options.body ? JSON.parse(options.body) : null });
    if (pathname.endsWith("/auth/verification-status")) return json({ emailVerified: true, canSetPasswordWithGoogle: false, mfaEnabled: false });
    if (pathname.endsWith("/auth/sessions")) return json({ sessions: [] });
    if (pathname.endsWith("/auth/security-events")) return json({ events: [] });
    if (pathname.endsWith("/auth/csrf")) return json({ csrfToken: "test-csrf" });
    if (pathname.endsWith("/auth/mfa/setup")) return json({ error: "Current password is incorrect" }, 403);
    return json({});
  });
  const { default: AccountSecurity } = await vite.ssrLoadModule("/src/AccountSecurity.jsx");
  await act(async () => root.render(React.createElement(AccountSecurity)));
  let expired = false;
  dom.window.addEventListener("auth:expired", () => { expired = true; });
  const input = dom.window.document.querySelector("#security-mfa-setup-password");
  await act(async () => setInput(input, wrongPassword));
  const setup = [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === "Setup MFA");
  await act(async () => setup.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(calls.find(call => call.pathname.endsWith("/auth/mfa/setup")).body.currentPassword, wrongPassword);
  assert.match(dom.window.document.querySelector('[role="status"]').textContent, /Current password is incorrect/);
  assert.equal(expired, false, "a wrong setup password must not end the signed-in session");
  assert.equal(dom.window.document.body.textContent.includes(wrongPassword), false);
});

test("email verification and password recovery components show generic, success, and expired-token states", async (t) => {
  const calls = [];
  const { root, vite, dom } = await harness(t, "http://localhost", async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    const body = typeof options.body === "string" ? JSON.parse(options.body) : options.body || null;
    calls.push({ pathname, body });
    if (pathname.endsWith("/auth/verify-email")) return body.token === "expired" ? json({ error: "Verification link expired" }, 400) : json({ ok: true });
    if (pathname.endsWith("/auth/forgot-password")) return json({ message: "If an account exists, a reset link has been sent." });
    if (pathname.endsWith("/auth/reset-password")) return json({ error: "Reset link expired" }, 400);
    return json({});
  });
  const { default: VerifyEmail } = await vite.ssrLoadModule("/src/VerifyEmail.jsx");
  const { default: ForgotPassword } = await vite.ssrLoadModule("/src/ForgotPassword.jsx");
  const { default: ResetPassword } = await vite.ssrLoadModule("/src/ResetPassword.jsx");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  dom.window.history.replaceState(null, "", "/verify-email#token=valid");
  await act(async () => root.render(React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, { initialEntries: ["/verify-email"] }, React.createElement(VerifyEmail)))));
  assert.match(dom.window.document.body.textContent, /Email verified successfully/);
  assert.equal(dom.window.location.hash, "", "verification token fragment is removed from history");
  await act(async () => root.render(React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, { initialEntries: ["/forgot-password"] }, React.createElement(ForgotPassword)))));
  await act(async () => setInput(dom.window.document.querySelector("input[type=email]"), "person@example.test"));
  await act(async () => dom.window.document.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.match(dom.window.document.body.textContent, /If an account exists/);
  assert.deepEqual(calls.find(call => call.pathname.endsWith("/auth/forgot-password")).body, { email: "person@example.test" });
  dom.window.history.replaceState(null, "", "/reset-password#token=expired");
  await act(async () => root.render(React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, { initialEntries: ["/reset-password"] }, React.createElement(ResetPassword)))));
  assert.equal(dom.window.location.hash, "", "reset token fragment is removed from history");
  await act(async () => setInput(dom.window.document.querySelector("input[type=password]"), "long-enough-password-12345"));
  await act(async () => dom.window.document.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  assert.match(dom.window.document.querySelector('[role="alert"]').textContent, /Reset link expired/);
  assert.ok(calls.some(call => call.pathname.endsWith("/auth/verify-email") && call.body.token === "valid"));
  assert.ok(calls.some(call => call.pathname.endsWith("/auth/reset-password") && call.body.token === "expired"));
});

test("password visibility buttons stay outside the label so the field name stays clean", async (t) => {
  const { root, vite, dom } = await harness(t, "http://localhost/login", async (url) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: true });
    return json({});
  });
  const { default: Login } = await vite.ssrLoadModule("/src/Login.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  await act(async () => root.render(React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, null, React.createElement(AuthContext.Provider, { value: { login() {} } }, React.createElement(Login))))));
  const doc = dom.window.document;
  const label = doc.querySelector('label[for="login-password"]');
  const toggle = doc.querySelector('button[aria-controls="login-password"]');
  assert.equal(label.textContent.trim(), "Password", "the label must not contain the Show button text");
  assert.equal(label.querySelector("button"), null);
  assert.equal(label.contains(toggle), false);
  assert.equal(doc.querySelector("#login-password").getAttribute("aria-describedby"), null);
});

test("signup password guidance matches the backend minimum and is announced", async (t) => {
  const { root, vite, dom } = await harness(t, "http://localhost/signup", async (url) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: true });
    return json({});
  });
  const { default: Signup } = await vite.ssrLoadModule("/src/Signup.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  await act(async () => root.render(React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, null, React.createElement(AuthContext.Provider, { value: { login() {} } }, React.createElement(Signup))))));
  const doc = dom.window.document;
  const password = doc.querySelector("#signup-password");
  const hint = doc.querySelector("#signup-password-hint");
  assert.equal(password.minLength, 15, "the client minimum must match the server policy for password-only accounts");
  assert.equal(doc.querySelector("#signup-confirm").minLength, 15);
  assert.ok(hint, "the password rule must be visible before the user submits");
  assert.match(hint.textContent, /at least 15 characters/i);
  assert.equal(password.getAttribute("aria-describedby"), "signup-password-hint");
});

test("forgot password screen renders the aligned recovery form", async (t) => {
  const { root, vite, dom } = await harness(t, "http://localhost/forgot-password", async () => json({}));
  const { default: ForgotPassword } = await vite.ssrLoadModule("/src/ForgotPassword.jsx");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  await act(async () => root.render(React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, { initialEntries: ["/forgot-password"] }, React.createElement(ForgotPassword)))));
  assert.match(dom.window.document.body.textContent, /Forgot password/);
  assert.ok(dom.window.document.querySelector("#forgot-email"));
  assert.ok(dom.window.document.querySelector('a[href="/login"]'));
});

test("reset password screen renders the aligned password form", async (t) => {
  const { root, vite, dom } = await harness(t, "http://localhost/reset-password", async () => json({}));
  dom.window.history.replaceState(null, "", "/reset-password#token=valid");
  const { default: ResetPassword } = await vite.ssrLoadModule("/src/ResetPassword.jsx");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  await act(async () => root.render(React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, { initialEntries: ["/reset-password"] }, React.createElement(ResetPassword)))));
  assert.match(dom.window.document.body.textContent, /Reset password/);
  assert.ok(dom.window.document.querySelector('input[type="password"]'));
});

test("verify email screen renders the aligned verification state", async (t) => {
  const { root, vite, dom } = await harness(t, "http://localhost/verify-email", async () => json({ ok: true }));
  dom.window.history.replaceState(null, "", "/verify-email#token=valid");
  const { default: VerifyEmail } = await vite.ssrLoadModule("/src/VerifyEmail.jsx");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  await act(async () => root.render(React.createElement(ThemeProvider, null, React.createElement(MemoryRouter, { initialEntries: ["/verify-email"] }, React.createElement(VerifyEmail)))));
  assert.match(dom.window.document.body.textContent, /Email verification/);
  assert.ok(dom.window.document.querySelector('[role="status"]'));
});
