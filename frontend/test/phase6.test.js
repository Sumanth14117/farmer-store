import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { JSDOM } from "jsdom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function createDom(t) {
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", { url: "http://localhost/" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    Event: globalThis.Event,
    BroadcastChannel: globalThis.BroadcastChannel,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Event = dom.window.Event;
  globalThis.BroadcastChannel = undefined;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  dom.window.matchMedia = () => ({ matches: false, media: "", addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, Routes, Route } = await import("react-router-dom");
  const act = React.act;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-phase6-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent"
  });
  let root;
  t.after(async () => {
    try { if (root) act(() => root.unmount()); } catch { /* window may be torn down */ }
    await vite.close();
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) globalThis[key] = value;
  });
  return { dom, vite, React, act, createRoot, MemoryRouter, Routes, Route, setRoot(value) { root = value; } };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function setNativeValue(dom, input, value) {
  const descriptor = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value");
  descriptor.set.call(input, value);
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

async function flush(act, rounds = 1) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  }
}

async function waitFor(act, check, message = "condition", attempts = 80) {
  for (let index = 0; index < attempts; index += 1) {
    if (check()) return;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  }
  throw new Error(`Timed out waiting for ${message}`);
}

function pasteCode(dom, container, code) {
  const event = new dom.window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => code } });
  container.querySelector(".otp-digit").dispatchEvent(event);
}

test("OTP form masks the destination, handles keyboard editing, clears after success and trusts server resend cooldown", async (t) => {
  const { dom, vite, React, act, createRoot, setRoot } = await createDom(t);
  const requests = [];
  let releaseVerify;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ target, body });
    if (target.includes("/auth/register/otp/verify")) {
      return new Promise((resolve) => { releaseVerify = () => resolve(json({ accessToken: "otp-access", user: { id: 9, role: "customer" } })); });
    }
    if (target.includes("/auth/register/otp/resend")) {
      return json({ ok: true, resendAfterSeconds: 20, message: "If an unverified account exists for this address, a new code has been sent." });
    }
    throw new Error(`unexpected request ${target}`);
  };
  const { default: OtpForm } = await vite.ssrLoadModule("/src/components/OtpForm.jsx");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  let verified = null;
  await act(async () => {
    root.render(React.createElement(OtpForm, {
      email: "grower@example.test",
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      resendAfterSeconds: 0,
      onVerified: (result) => { verified = result; }
    }));
  });
  assert.match(container.querySelector(".otp-intro").textContent, /gr\*\*\*@example\.test/);
  assert.equal(container.textContent.includes("grower@example.test"), false, "the full destination is not displayed");
  const inputs = [...container.querySelectorAll(".otp-digit")];
  assert.equal(inputs.length, 6);

  await act(async () => { pasteCode(dom, container, "123456"); });
  assert.deepEqual(inputs.map((input) => input.value), ["1", "2", "3", "4", "5", "6"]);
  assert.equal(dom.window.document.activeElement, inputs[5]);
  await act(async () => {
    inputs[5].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
  });
  assert.equal(dom.window.document.activeElement, inputs[0]);
  await act(async () => {
    inputs[0].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
  });
  assert.equal(inputs[0].value, "", "Delete clears the focused digit");
  assert.equal(container.querySelector(".auth-primary").disabled, true);
  await act(async () => {
    inputs[0].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
  });
  assert.equal(dom.window.document.activeElement, inputs[5]);

  await act(async () => { pasteCode(dom, container, "654321"); });
  const form = container.querySelector("form");
  await act(async () => { form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  const verifyRequest = requests.find((request) => request.target.includes("/verify"));
  assert.equal(verifyRequest.body.code, "654321");
  await act(async () => { form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  assert.equal(requests.filter((request) => request.target.includes("/verify")).length, 1, "duplicate submissions are blocked while verifying");
  assert.equal(container.querySelector(".auth-primary").getAttribute("aria-busy"), "true");
  await act(async () => { releaseVerify(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  await waitFor(act, () => verified !== null, "verification callback");
  assert.equal(verified.accessToken, "otp-access");
  assert.deepEqual(inputs.map((input) => input.value), ["", "", "", "", "", ""], "the OTP is cleared after success");

  const resend = container.querySelector(".otp-secondary");
  assert.equal(resend.disabled, false);
  await act(async () => { resend.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(act, () => /Resend code in 00:(20|19)/.test(resend.textContent), "server cooldown countdown");
  assert.equal(resend.disabled, true);
  assert.match(container.querySelector(".otp-status").textContent, /If an unverified account exists/);
  assert.equal(requests.filter((request) => request.target.includes("/resend")).length, 1);
});

test("OTP form clears exhausted codes and disables expired input while allowing resend", async (t) => {
  const { dom, vite, React, act, createRoot, setRoot } = await createDom(t);
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/register/otp/verify")) {
      return json({ error: "Too many incorrect codes. Request a new code.", code: "attempts", attemptsRemaining: 0 }, 400);
    }
    if (String(url).includes("/auth/register/otp/resend")) {
      return json({ ok: true, resendAfterSeconds: 30, expiresAt: new Date(Date.now() + 600000).toISOString(), expiresInSeconds: 600 });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const { default: OtpForm } = await vite.ssrLoadModule("/src/components/OtpForm.jsx");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(OtpForm, {
      key: "attempts",
      email: "grower@example.test",
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      resendAfterSeconds: 0,
      onVerified() {}
    }));
  });
  await act(async () => { pasteCode(dom, container, "111111"); });
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await waitFor(act, () => container.querySelector(".form-error"), "attempts error");
  assert.match(container.querySelector(".form-error").textContent, /Too many incorrect codes/);
  assert.deepEqual([...container.querySelectorAll(".otp-digit")].map((input) => input.value), ["", "", "", "", "", ""], "exhausted OTP input is cleared");
  assert.equal(dom.window.document.activeElement, container.querySelector(".otp-digit"), "focus returns to the first box");

  await act(async () => {
    root.render(React.createElement(OtpForm, {
      key: "expired",
      email: "grower@example.test",
      expiresAt: new Date(Date.now() - 5000).toISOString(),
      resendAfterSeconds: 0,
      onVerified() {}
    }));
  });
  const inputs = [...container.querySelectorAll(".otp-digit")];
  assert.equal(inputs.length, 6);
  assert.match(container.textContent, /This code may have expired/);
  assert.ok(inputs.every((input) => input.disabled), "expired boxes do not accept digits");
  assert.equal(container.querySelector(".auth-primary").disabled, true, "an expired code cannot be submitted");
  const resend = container.querySelector(".otp-secondary");
  assert.equal(resend.disabled, false, "resend is enabled when the backend cooldown permits it");
  await act(async () => { resend.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(act, () => container.querySelectorAll(".otp-digit")[0]?.disabled === false, "resend restores a fresh code window");
  assert.equal(container.querySelector(".auth-primary").disabled, true);
});

test("login shows a verified notice, toggles password visibility and preserves a safe returnTo", async (t) => {
  const { dom, vite, React, act, createRoot, MemoryRouter, Routes, Route, setRoot } = await createDom(t);
  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: false });
    if (pathname.endsWith("/auth/login")) return json({ accessToken: "login-access", user: { id: 4, role: "customer", name: "Asha" } });
    throw new Error(`unexpected request ${url}`);
  };
  const { default: Login } = await vite.ssrLoadModule("/src/Login.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  const logins = [];
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(ThemeProvider, null,
      React.createElement(MemoryRouter, { initialEntries: [{ pathname: "/login", search: "?returnTo=%2Faccount%2Faddresses", state: { message: "Email verified. Sign in to continue." } }] },
        React.createElement(AuthContext.Provider, { value: { login: (...args) => logins.push(args), user: null, setUser() {}, logout() {}, unverified: false, loading: false } },
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/login", element: React.createElement(Login) }),
            React.createElement(Route, { path: "/account/addresses", element: React.createElement("div", null, "Addresses destination") }),
            React.createElement(Route, { path: "/store", element: React.createElement("div", null, "Store destination") })
          )
        )
      )
    ));
  });
  assert.match(container.querySelector('[role="status"]').textContent, /Email verified\. Sign in to continue\./);
  assert.match(container.textContent, /Sign in to continue to \/account\/addresses/);
  const password = container.querySelector("#login-password");
  assert.equal(password.type, "password");
  const reveal = container.querySelector('button[aria-controls="login-password"]');
  await act(async () => { reveal.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(password.type, "text");
  assert.equal(reveal.getAttribute("aria-pressed"), "true");
  await act(async () => { reveal.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(password.type, "password");

  await act(async () => {
    setNativeValue(dom, container.querySelector("#login-email"), "asha@example.test");
    setNativeValue(dom, password, "correct password value");
  });
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await waitFor(act, () => container.textContent.includes("Addresses destination"), "returnTo destination");
  assert.equal(logins.length, 1);
  assert.equal(logins[0][0], "login-access");
});

test("login rejects external returnTo destinations after a verified signup", async (t) => {
  const { dom, vite, React, act, createRoot, MemoryRouter, Routes, Route, setRoot } = await createDom(t);
  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: false });
    if (pathname.endsWith("/auth/login")) return json({ accessToken: "login-access", user: { id: 4, role: "customer", name: "Asha" } });
    throw new Error(`unexpected request ${url}`);
  };
  const { default: Login } = await vite.ssrLoadModule("/src/Login.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(ThemeProvider, null,
      React.createElement(MemoryRouter, { initialEntries: ["/login?returnTo=%2F%2Fevil.example"] },
        React.createElement(AuthContext.Provider, { value: { login() {}, user: null, setUser() {}, logout() {}, unverified: false, loading: false } },
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/login", element: React.createElement(Login) }),
            React.createElement(Route, { path: "/marketplace", element: React.createElement("div", null, "Marketplace destination") })
          )
        )
      )
    ));
  });
  assert.equal(container.textContent.includes("evil.example"), false, "an external destination is never shown or followed");
  await act(async () => {
    setNativeValue(dom, container.querySelector("#login-email"), "asha@example.test");
    setNativeValue(dom, container.querySelector("#login-password"), "correct password value");
  });
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await waitFor(act, () => container.textContent.includes("Marketplace destination"), "safe marketplace fallback");
});

test("signup validates matching passwords, exposes visibility controls and preserves returnTo", async (t) => {
  const { dom, vite, React, act, createRoot, MemoryRouter, Routes, Route, setRoot } = await createDom(t);
  let signups = 0;
  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/auth/google/status")) return json({ enabled: false });
    if (pathname.endsWith("/auth/signup")) {
      signups += 1;
      return json({ accessToken: "signup-access", user: { id: 11, role: "customer", name: "New Customer" } }, 201);
    }
    throw new Error(`unexpected request ${url}`);
  };
  const { default: Signup } = await vite.ssrLoadModule("/src/Signup.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const { ThemeProvider } = await vite.ssrLoadModule("/src/ThemeContext.jsx");
  const logins = [];
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(ThemeProvider, null,
      React.createElement(MemoryRouter, { initialEntries: ["/signup?returnTo=%2Fprofile"] },
        React.createElement(AuthContext.Provider, { value: { login: (...args) => logins.push(args), user: null, setUser() {}, logout() {}, unverified: false, loading: false } },
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/signup", element: React.createElement(Signup) }),
            React.createElement(Route, { path: "/profile", element: React.createElement("div", null, "Profile destination") }),
            React.createElement(Route, { path: "/store", element: React.createElement("div", null, "Store destination") })
          )
        )
      )
    ));
  });
  assert.match(container.textContent, /Create an account to continue to \/profile/);
  assert.equal(container.querySelector('a[href="/login?returnTo=%2Fprofile"]')?.textContent, "Sign in");
  const confirm = container.querySelector("#signup-confirm");
  assert.equal(confirm.type, "password");
  const revealConfirm = container.querySelector('button[aria-controls="signup-confirm"]');
  await act(async () => { revealConfirm.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(confirm.type, "text");
  await act(async () => {
    setNativeValue(dom, container.querySelector("#signup-name"), "New Customer");
    setNativeValue(dom, container.querySelector("#signup-email"), "new@example.test");
    setNativeValue(dom, container.querySelector("#signup-password"), "a".repeat(16));
    setNativeValue(dom, confirm, "b".repeat(16));
  });
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  assert.match(container.querySelector('[role="alert"]').textContent, /Passwords do not match/);
  assert.equal(signups, 0);
  await act(async () => { setNativeValue(dom, confirm, "a".repeat(16)); });
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await waitFor(act, () => container.textContent.includes("Profile destination"), "signup returnTo destination");
  assert.equal(signups, 1);
  assert.equal(logins.length, 1);
});

test("OAuth callback error is visible, clears stale returnTo and offers sign in", async (t) => {
  const { dom, vite, React, act, createRoot, MemoryRouter, Routes, Route, setRoot } = await createDom(t);
  dom.window.sessionStorage.setItem("fs:returnTo", "/account/addresses");
  const { default: AuthCallback } = await vite.ssrLoadModule("/src/AuthCallback.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/auth/callback?error=access_denied"] },
      React.createElement(AuthContext.Provider, { value: { login() {}, user: null, setUser() {}, logout() {}, unverified: false, loading: false } },
        React.createElement(Routes, null,
          React.createElement(Route, { path: "/auth/callback", element: React.createElement(AuthCallback) }),
          React.createElement(Route, { path: "/login", element: React.createElement("div", null, "Login destination") })
        )
      )
    ));
  });
  await flush(act, 2);
  assert.match(container.querySelector('[role="alert"]').textContent, /cancelled/);
  assert.ok(container.querySelector('a[href="/login"]'), "a retry link is always present");
  assert.equal(dom.window.sessionStorage.getItem("fs:returnTo"), null, "stale destination is cleared after a failed callback");
});

test("profile loads, validates, cancels and saves only supported identity-safe fields", async (t) => {
  const { dom, vite, React, act, createRoot, MemoryRouter, setRoot } = await createDom(t);
  const baseUser = {
    id: 5,
    name: "Asha Rao",
    email: "asha@example.test",
    role: "customer",
    status: "active",
    phone: "+91 90000 11111",
    profile_image_url: "",
    email_verified: true,
    has_password: true,
    google_linked: false,
    mfa_enabled: false,
    created_at: "2026-01-02T00:00:00.000Z"
  };
  const patches = [];
  let releaseProfile;
  globalThis.fetch = async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/profile") && (!options.method || options.method === "GET")) {
      return new Promise((resolve) => { releaseProfile = () => resolve(json({ user: baseUser })); });
    }
    if (pathname.endsWith("/profile") && options.method === "PATCH") {
      const body = JSON.parse(options.body);
      patches.push(body);
      return json({ user: { ...baseUser, ...body, email_verified: true, has_password: true } });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const { default: Profile } = await vite.ssrLoadModule("/src/Profile.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const updatedUsers = [];
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, null,
      React.createElement(AuthContext.Provider, { value: { user: baseUser, setUser: (next) => updatedUsers.push(next), logout() {}, login() {}, unverified: false, loading: false } },
        React.createElement(Profile)
      )
    ));
  });
  assert.ok(container.querySelector(".account-loading-skeleton"), "loading state is shown first");
  await act(async () => { releaseProfile(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  await waitFor(act, () => container.querySelector("#profile-edit-heading"), "profile form");
  assert.match(container.textContent, /asha@example\.test/);
  assert.match(container.textContent, /Verified/);
  assert.match(container.textContent, /\+91 90000 11111/);
  assert.equal(container.querySelector("select"), null, "role is never an editable control");
  assert.equal(container.querySelector('input[name="role"], input[id*="role"]'), null);
  assert.equal(container.textContent.includes("password_hash"), false);
  assert.ok(container.querySelector('button[aria-controls="profile-new-password"]'), "password visibility control exists");

  const nameInput = container.querySelector("#profile-name");
  const imageInput = container.querySelector("#profile-image");
  const save = () => [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Save profile");
  assert.equal(save().disabled, true, "save is disabled until the form changes");

  await act(async () => { setNativeValue(dom, nameInput, "A"); });
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  assert.match(container.querySelector('[role="alert"]').textContent, /Name must be between 2 and 100/);
  assert.equal(patches.length, 0);

  await act(async () => {
    setNativeValue(dom, nameInput, "Asha Rao Updated");
    setNativeValue(dom, imageInput, "http://insecure.example/photo.jpg");
  });
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  assert.match(container.textContent, /Enter a valid HTTPS image URL/);
  assert.equal(patches.length, 0);

  await act(async () => { setNativeValue(dom, imageInput, "https://example.test/asha.jpg"); });
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await waitFor(act, () => patches.length === 1, "profile PATCH");
  assert.deepEqual(patches[0], { name: "Asha Rao Updated", phone: "+91 90000 11111", profile_image_url: "https://example.test/asha.jpg" });
  assert.equal(Object.keys(patches[0]).some((key) => ["role", "email", "email_verified"].includes(key)), false);
  await waitFor(act, () => container.textContent.includes("Profile saved."), "profile success state");
  assert.ok(updatedUsers.length >= 1);
  assert.equal(updatedUsers.at(-1).name, "Asha Rao Updated");
  assert.equal(updatedUsers.at(-1).email_verified, true, "session user keeps verification flags after save");

  await act(async () => { setNativeValue(dom, nameInput, "Temporary Name"); });
  const cancel = [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Cancel");
  await act(async () => { cancel.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(nameInput.value, "Asha Rao Updated");
  assert.match(container.textContent, /Unsaved profile changes were discarded/);
});

test("profile shows a recoverable load error and does not reuse another account's identity", async (t) => {
  const { dom, vite, React, act, createRoot, MemoryRouter, setRoot } = await createDom(t);
  let attempts = 0;
  let account = {
    id: 5, name: "Asha Rao", email: "asha@example.test", role: "customer", phone: null,
    profile_image_url: null, email_verified: true, has_password: true, google_linked: false, mfa_enabled: false, created_at: null
  };
  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    if (pathname.endsWith("/profile")) {
      attempts += 1;
      if (attempts === 1) return json({ error: "Profile service unavailable" }, 503);
      return json({ user: account });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const { default: Profile } = await vite.ssrLoadModule("/src/Profile.jsx");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  const provider = (user) => React.createElement(MemoryRouter, null,
    React.createElement(AuthContext.Provider, { value: { user, setUser() {}, logout() {}, login() {}, unverified: false, loading: false } },
      React.createElement(Profile, { key: user.id })
    )
  );
  await act(async () => { root.render(provider(account)); });
  await waitFor(act, () => container.textContent.includes("Profile service unavailable"), "profile load error");
  const retry = [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Retry");
  await act(async () => { retry.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(act, () => container.querySelector("#profile-edit-heading"), "profile after retry");
  assert.match(container.textContent, /asha@example\.test/);

  account = {
    id: 12, name: "Ravi Kumar", email: "ravi@example.test", role: "customer", phone: null,
    profile_image_url: null, email_verified: true, has_password: true, google_linked: false, mfa_enabled: false, created_at: null
  };
  await act(async () => { root.render(provider(account)); });
  await waitFor(act, () => container.textContent.includes("ravi@example.test"), "second account profile");
  assert.equal(container.textContent.includes("asha@example.test"), false, "another account never sees the previous identity");
  assert.equal(container.textContent.includes("Asha Rao"), false);
});

test("address book validates, creates, edits, sets default and deletes saved addresses", async (t) => {
  const { dom, vite, React, act, createRoot, MemoryRouter, setRoot } = await createDom(t);
  let addresses = [];
  let nextId = 1;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const pathname = new URL(String(url), "http://localhost").pathname;
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ method, pathname, body });
    if (pathname.endsWith("/customer/addresses") && method === "GET") return json({ addresses });
    if (pathname.endsWith("/customer/addresses") && method === "POST") {
      const isDefault = Boolean(body.isDefault) || addresses.length === 0;
      if (isDefault) addresses = addresses.map((item) => ({ ...item, isDefault: false }));
      const created = { ...body, id: nextId, isDefault, latitude: body.latitude ?? null, longitude: body.longitude ?? null };
      nextId += 1;
      addresses = [...addresses, created];
      return json({ address: created }, 201);
    }
    const match = pathname.match(/\/customer\/addresses\/(\d+)$/);
    if (match && method === "PATCH") {
      const id = Number(match[1]);
      const current = addresses.find((item) => item.id === id);
      if (!current) return json({ error: "Delivery address not found" }, 404);
      const merged = { ...current, ...body };
      if (merged.isDefault) addresses = addresses.map((item) => ({ ...item, isDefault: item.id === id }));
      addresses = addresses.map((item) => (item.id === id ? merged : item));
      return json({ address: merged });
    }
    if (match && method === "DELETE") {
      const id = Number(match[1]);
      const wasDefault = addresses.find((item) => item.id === id)?.isDefault;
      addresses = addresses.filter((item) => item.id !== id);
      if (wasDefault && addresses.length) {
        const promoted = addresses[addresses.length - 1];
        addresses = addresses.map((item) => ({ ...item, isDefault: item.id === promoted.id }));
      }
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };
  const { default: AccountAddresses } = await vite.ssrLoadModule("/src/AccountAddresses.jsx");
  const { validateAddress } = await vite.ssrLoadModule("/src/accountModel.js");
  const { AuthContext } = await vite.ssrLoadModule("/src/authContext.js");
  const user = { id: 5, name: "Asha Rao", email: "asha@example.test", role: "customer", phone: "+91 90000 11111" };
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: ["/account/addresses"] },
      React.createElement(AuthContext.Provider, { value: { user, setUser() {}, logout() {}, login() {}, unverified: false, loading: false } },
        React.createElement(AccountAddresses)
      )
    ));
  });
  await waitFor(act, () => container.querySelector(".account-empty"), "empty address state");
  assert.match(container.textContent, /No saved addresses yet/);
  assert.match(container.textContent, /Delivery coverage is checked for each farmer at checkout/);
  assert.equal(container.querySelector('a[href="/account/addresses"]').getAttribute("aria-current"), "page");
  assert.match(container.querySelector('a[href="/profile"]').textContent, /Profile/);

  const valid = { name: "Asha Rao", phone: "+91 90000 12345", street: "12 Account Lane", city: "Mysuru", pincode: "570001", latitude: "", longitude: "" };
  assert.ok(validateAddress({ ...valid, pincode: "!" }).pincode);
  assert.ok(validateAddress({ ...valid, phone: "123" }).phone);
  assert.ok(validateAddress({ ...valid, latitude: "12.3" }).latitude, "partial coordinates are rejected");
  assert.ok(validateAddress({ ...valid, latitude: "0", longitude: "0" }).latitude, "0,0 is rejected with guidance");

  const openAdd = () => [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Add address" || button.textContent.trim() === "Add your first address");
  await act(async () => { openAdd().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  const setField = async (selector, value) => { await act(async () => { setNativeValue(dom, container.querySelector(selector), value); }); };
  await setField("#address-name", "A");
  await setField("#address-phone", "123");
  await setField("#address-street", "x");
  await setField("#address-city", "Y");
  await setField("#address-pincode", "!");
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  assert.match(container.textContent, /Check the highlighted address fields/);
  assert.ok(container.querySelector("#address-name-error"));
  assert.ok(container.querySelector("#address-pincode-error"));
  assert.equal(calls.filter((call) => call.method === "POST").length, 0);

  await setField("#address-name", valid.name);
  await setField("#address-phone", valid.phone);
  await setField("#address-street", valid.street);
  await setField("#address-city", valid.city);
  await setField("#address-pincode", valid.pincode);
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await waitFor(act, () => container.querySelectorAll(".address-card").length === 1, "first address card");
  assert.match(container.textContent, /Address saved\./);
  assert.match(container.querySelector(".address-card").textContent, /Default address/);
  assert.equal(container.querySelector("#address-form-heading"), null, "the add form closes after save");

  await act(async () => { openAdd().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(container.querySelector("#address-default").checked, false, "the add form starts with default unchecked");
  await setField("#address-name", "Asha Office");
  await setField("#address-phone", "+91 90000 12346");
  await setField("#address-street", "44 Office Road");
  await setField("#address-city", "Mysuru");
  await setField("#address-pincode", "570002");
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await waitFor(act, () => container.querySelectorAll(".address-card").length === 2, "second address card");
  const officeCard = () => [...container.querySelectorAll(".address-card")].find((card) => card.textContent.includes("Asha Office"));
  assert.match(officeCard().textContent, /44 Office Road/);

  const officeEdit = [...officeCard().querySelectorAll("button")].find((button) => button.textContent.trim() === "Edit");
  await act(async () => { officeEdit.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(container.querySelector("#address-street").value, "44 Office Road", "edit form is prefilled");
  await setField("#address-street", "45 Office Road");
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  await waitFor(act, () => officeCard()?.textContent.includes("45 Office Road"), "edited address");
  assert.match(container.textContent, /Address updated\./);

  const makeDefault = [...officeCard().querySelectorAll("button")].find((button) => button.textContent.trim() === "Set as default");
  await act(async () => { makeDefault.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(act, () => officeCard()?.textContent.includes("Default address"), "default badge moved");
  assert.equal([...container.querySelectorAll(".address-card")].find((card) => card.textContent.includes("12 Account Lane"))?.textContent.includes("Default address"), false);
  assert.deepEqual(calls.filter((call) => call.method === "PATCH").at(-1), { method: "PATCH", pathname: "/api/customer/addresses/2", body: { isDefault: true } });
  assert.match(container.textContent, /Default address updated\./);

  const firstCard = () => [...container.querySelectorAll(".address-card")].find((card) => card.textContent.includes("12 Account Lane"));
  const deleteFirst = [...firstCard().querySelectorAll("button")].find((button) => button.textContent.trim() === "Delete");
  await act(async () => { deleteFirst.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.match(container.querySelector(".address-delete-confirm").textContent, /Delete this address\?/);
  const confirm = [...container.querySelectorAll(".address-delete-confirm button")].find((button) => button.textContent.trim() === "Confirm delete");
  await act(async () => { confirm.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(act, () => container.querySelectorAll(".address-card").length === 1, "delete first address");
  assert.match(container.textContent, /Address deleted\./);
  assert.ok(officeCard().textContent.includes("Default address"));

  const deleteOffice = [...officeCard().querySelectorAll("button")].find((button) => button.textContent.trim() === "Delete");
  await act(async () => { deleteOffice.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  const confirmOffice = [...container.querySelectorAll(".address-delete-confirm button")].find((button) => button.textContent.trim() === "Confirm delete");
  await act(async () => { confirmOffice.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await waitFor(act, () => container.querySelector(".account-empty"), "empty state after deleting all addresses");
  assert.match(container.textContent, /No saved addresses yet/);
});

test("account styles define responsive breakpoints, touch targets and theme-token colours", () => {
  const css = readFileSync(path.join(frontendRoot, "src", "Account.css"), "utf8");
  assert.match(css, /@media \(min-width: 960px\)/);
  assert.match(css, /@media \(max-width: 640px\)/);
  assert.match(css, /min-height: 44px/);
  assert.match(css, /var\(--surface\)/);
  assert.match(css, /var\(--text-primary\)/);
  assert.match(css, /var\(--color-success-soft\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.doesNotMatch(css, /overflow-x:\s*scroll/);
  assert.equal(fsCheckForHardcodedWhite(css), false, "account cards do not hardcode light-only white backgrounds");
});

function fsCheckForHardcodedWhite(css) {
  return /background:\s*(#fff|#ffffff|white)\b/i.test(css);
}
