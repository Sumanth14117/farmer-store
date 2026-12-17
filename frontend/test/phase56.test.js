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
  const act = React.act;
  const vite = await createServer({
    root: frontendRoot,
    configFile: false,
    esbuild: { jsx: "automatic" },
    cacheDir: path.join(os.tmpdir(), `farmer-phase56-vite-${Math.random().toString(36).slice(2)}`),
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
  return { dom, vite, React, act, createRoot, setRoot(value) { root = value; } };
}

function setNativeValue(dom, input, value) {
  const descriptor = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value");
  descriptor.set.call(input, value);
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

test("theme selector is a compact two-icon control with no native select or emoji", () => {
  const source = readFileSync(path.join(frontendRoot, "src", "ThemeSelector.jsx"), "utf8");
  assert.doesNotMatch(source, /<select/);
  assert.match(source, /aria-label="Use light theme"/);
  assert.match(source, /aria-label="Use dark theme"/);
  assert.match(source, /aria-pressed=\{theme === "light"\}/);
  assert.match(source, /aria-pressed=\{theme === "dark"\}/);
  assert.match(source, /theme-control-thumb/);
  assert.doesNotMatch(source, /\p{Extended_Pictographic}/u);
  const css = readFileSync(path.join(frontendRoot, "src", "index.css"), "utf8");
  assert.match(css, /\.theme-control-thumb[^}]*transition:\s*transform/);
  assert.match(css, /\.theme-control\[data-active="dark"\]\s+\.theme-control-thumb\s*\{\s*transform:\s*translateX/);
});

test("theme selector switches light and dark immediately and persists the choice", async (t) => {
  const { dom, vite, React, act, createRoot, setRoot } = await createDom(t);
  const [{ default: ThemeSelector }, { ThemeProvider }] = await Promise.all([
    vite.ssrLoadModule("/src/ThemeSelector.jsx"),
    vite.ssrLoadModule("/src/ThemeContext.jsx")
  ]);
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  await act(async () => {
    root.render(React.createElement(ThemeProvider, null, React.createElement(ThemeSelector)));
  });
  assert.equal(dom.window.document.documentElement.dataset.theme, "light", "system default resolves from the OS preference");
  const [lightButton, darkButton] = container.querySelectorAll(".theme-control-option");
  assert.equal(lightButton.getAttribute("aria-pressed"), "true");
  assert.equal(darkButton.getAttribute("aria-pressed"), "false");

  await act(async () => { darkButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(dom.window.document.documentElement.dataset.theme, "dark");
  assert.equal(dom.window.localStorage.getItem("farmer-store-theme"), "dark");
  assert.equal(container.querySelector(".theme-control").dataset.active, "dark");
  assert.equal(darkButton.getAttribute("aria-pressed"), "true");

  await act(async () => { lightButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(dom.window.document.documentElement.dataset.theme, "light");
  assert.equal(dom.window.localStorage.getItem("farmer-store-theme"), "light");
});

test("OTP form renders six digit boxes, advances focus, handles backspace and paste", async (t) => {
  const { dom, vite, React, act, createRoot, setRoot } = await createDom(t);
  globalThis.fetch = async () => { throw new Error("no network during entry test"); };
  const { default: OtpForm } = await vite.ssrLoadModule("/src/components/OtpForm.jsx");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  await act(async () => {
    root.render(React.createElement(OtpForm, { email: "grower@example.test", expiresAt, resendAfterSeconds: 30, onVerified() {} }));
  });
  const inputs = [...container.querySelectorAll(".otp-digit")];
  assert.equal(inputs.length, 6);
  assert.equal(inputs[0].getAttribute("aria-label"), "Verification code digit 1 of 6");
  assert.equal(inputs[0].inputMode, "numeric");
  assert.equal(dom.window.document.activeElement, inputs[0], "first box receives focus");

  await act(async () => { setNativeValue(dom, inputs[0], "1"); });
  assert.equal(inputs[0].value, "1");
  assert.equal(dom.window.document.activeElement, inputs[1], "focus advances to the next box");

  await act(async () => {
    inputs[1].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
  });
  assert.equal(inputs[0].value, "");
  assert.equal(dom.window.document.activeElement, inputs[0], "backspace in an empty box returns to the previous box");

  const paste = new dom.window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => "12a3456" } });
  await act(async () => { inputs[0].dispatchEvent(paste); });
  assert.deepEqual(inputs.map((input) => input.value), ["1", "2", "3", "4", "5", "6"]);
  assert.equal(dom.window.document.activeElement, inputs[5]);

  const resend = container.querySelector(".otp-secondary");
  assert.equal(resend.disabled, true);
  assert.match(resend.textContent, /Resend code in 00:(30|29|28)/);
});

test("OTP form verifies, reports wrong and expired codes, and resends once until the countdown ends", async (t) => {
  const { dom, vite, React, act, createRoot, setRoot } = await createDom(t);
  const requests = [];
  let verifyResponse = { status: 200, body: { accessToken: "token", user: { id: 7, role: "customer" } } };
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    const body = options.body ? JSON.parse(options.body) : {};
    requests.push({ target, body });
    if (target.includes("/auth/register/otp/resend")) {
      return new Response(JSON.stringify({ expiresInSeconds: 600, resendAfterSeconds: 30 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (target.includes("/auth/register/otp/verify")) {
      return new Response(JSON.stringify(verifyResponse.body), { status: verifyResponse.status, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`unexpected request ${target}`);
  };
  const { default: OtpForm } = await vite.ssrLoadModule("/src/components/OtpForm.jsx");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  let verified = null;

  async function renderForm(props = {}) {
    await act(async () => {
      root.render(React.createElement(OtpForm, {
        key: props.key || "otp",
        email: "grower@example.test",
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        resendAfterSeconds: 0,
        onVerified: (result) => { verified = result; },
        ...props
      }));
    });
  }

  await renderForm();
  const resend = () => container.querySelector(".otp-secondary");
  assert.equal(resend().disabled, false, "resend is enabled when the wait has elapsed");
  await act(async () => { resend().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(requests.filter((request) => request.target.includes("/resend")).length, 1);
  assert.equal(resend().disabled, true, "resend locks again after a successful request");
  assert.match(resend().textContent, /Resend code in 00:(30|29|28)/);
  await act(async () => { resend().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  assert.equal(requests.filter((request) => request.target.includes("/resend")).length, 1, "duplicate resend requests are blocked");

  const paste = new dom.window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => "654321" } });
  await act(async () => { container.querySelector(".otp-digit").dispatchEvent(paste); });
  verifyResponse = { status: 400, body: { error: "Incorrect verification code", attemptsRemaining: 2 } };
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  for (let i = 0; i < 30 && !container.querySelector(".form-error"); i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  assert.match(container.querySelector(".form-error").textContent, /Incorrect verification code/);
  assert.match(container.querySelector(".form-error").textContent, /2 attempts remaining/);

  verifyResponse = { status: 200, body: { accessToken: "token", user: { id: 7, role: "customer" } } };
  await act(async () => { container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  for (let i = 0; i < 30 && !verified; i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  assert.equal(verified.accessToken, "token");
  assert.ok(requests.some((request) => request.target.includes("/verify") && request.body.code === "654321"));

  await renderForm({ key: "expired", expiresAt: new Date(Date.now() - 5000).toISOString() });
  assert.match(container.textContent, /This code may have expired/);
  assert.equal(dom.window.document.querySelectorAll(".otp-digit").length, 6);
});

test("Farmer and admin shells expose collapsing desktop sidebars, mobile drawers and theme selectors", () => {
  for (const [file, expected] of [
    ["FarmerShell.jsx", ["Overview", "Products", "Orders", "Analytics", "Delivery settings", "Profile", "Farm profile"]],
    ["AdminShell.jsx", ["Dashboard", "Analytics", "Users", "Products", "Coupons", "Order requests", "Order oversight", "Farmer applications"]]
  ]) {
    const source = readFileSync(path.join(frontendRoot, "src", file), "utf8");
    for (const label of expected) assert.ok(source.includes(label), `${file} is missing ${label}`);
    assert.match(source, /ThemeSelector/);
    assert.match(source, /aria-controls="(farmer|admin)-sidebar"/);
    assert.match(source, /id="(farmer|admin)-sidebar"/);
    assert.match(source, /Escape/);
    assert.match(source, /Collapse sidebar|Expand sidebar/);
    assert.match(source, /Sign out/);
  }
  const css = readFileSync(path.join(frontendRoot, "src", "index.css"), "utf8");
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /backdrop-filter:\s*blur/);
});
