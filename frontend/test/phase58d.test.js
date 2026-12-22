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
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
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
    cacheDir: path.join(os.tmpdir(), `farmer-phase58d-vite-${Math.random().toString(36).slice(2)}`),
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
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

test("MFA code input renders six separate digit boxes with focus, backspace and paste", async (t) => {
  const { dom, vite, React, act, createRoot, setRoot } = await createDom(t);
  const { default: MfaCodeInput } = await vite.ssrLoadModule("/src/components/MfaCodeInput.jsx");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  setRoot(root);
  function Wrapper() {
    return React.createElement(MfaCodeInput, { onChange() {} });
  }
  await act(async () => { root.render(React.createElement(Wrapper)); });
  const inputs = () => [...container.querySelectorAll(".mfa-digit")];
  assert.equal(inputs().length, 6, "six separate inputs");
  assert.equal(inputs()[0].getAttribute("aria-label"), "Authenticator code digit 1 of 6");
  assert.equal(inputs()[0].inputMode, "numeric");
  assert.equal(dom.window.document.activeElement, inputs()[0], "first box receives focus");

  await act(async () => { setNativeValue(dom, inputs()[0], "1"); });
  assert.equal(inputs()[0].value, "1");
  assert.equal(dom.window.document.activeElement, inputs()[1], "focus advances");

  await act(async () => {
    inputs()[1].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
  });
  assert.equal(inputs()[0].value, "");
  assert.equal(dom.window.document.activeElement, inputs()[0], "backspace returns to previous box");

  const paste = new dom.window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => "123456" } });
  await act(async () => { inputs()[0].dispatchEvent(paste); });
  assert.deepEqual(inputs().map((input) => input.value), ["1", "2", "3", "4", "5", "6"]);
});

test("Login source uses MfaCodeInput and no single ordinary MFA text input", () => {
  const source = readFileSync(path.join(frontendRoot, "src", "Login.jsx"), "utf8");
  assert.match(source, /MfaCodeInput/);
  assert.match(source, /disabled=\{busy \|\| \(!useRecovery/);
});

test("Landing page removes floating farmer-photo caption", () => {
  const source = readFileSync(path.join(frontendRoot, "src", "LandingPage.jsx"), "utf8");
  assert.doesNotMatch(source, /landing-farmers-photo-caption/);
  assert.doesNotMatch(source, /Real farms\./);
  assert.match(source, /no exact distance or private farm address is shown/);
});

test("Landing CSS reduces hero bottom padding and footer spacing", () => {
  const css = readFileSync(path.join(frontendRoot, "src", "LandingPage.css"), "utf8");
  const hero = /\.landing-hero\s*\{([^}]*)\}/.exec(css);
  assert.ok(hero, "landing hero rule exists");
  const padding = /(?:^|;)\s*padding:([^;]+);/.exec(hero[1]);
  assert.ok(padding, "landing hero declares padding");
  const parts = padding[1].trim().split(/\s+/);
  assert.equal(parts.length, 3, "landing hero padding uses top horizontal bottom shorthand");
  assert.equal(parts[0], "116px", "hero top padding leaves room for the fixed nav");
  assert.match(parts[1], /^clamp\(32px,8vw,128px\)$/, "hero horizontal padding stays responsive");
  assert.equal(parts[2], "58px", "hero bottom padding stays reduced");
  assert.match(css, /\.landing-final-cta \{[^}]*min-height:400px/);
  assert.match(css, /\.landing-footer \{[^}]*padding:28px/);
});

test("Navbar mobile drawer groups navigation and keeps touch targets", () => {
  const source = readFileSync(path.join(frontendRoot, "src", "Navbar.jsx"), "utf8");
  assert.match(source, /nav-group nav-group--primary/);
  assert.match(source, /nav-group nav-group--account-area/);
  const css = readFileSync(path.join(frontendRoot, "src", "index.css"), "utf8");
  assert.match(css, /\.nav-group-label \{ display: none; \}/);
  assert.match(css, /min-height: 44px/);
});
