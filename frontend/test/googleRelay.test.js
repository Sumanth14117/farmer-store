import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createServer } from "vite";
import { JSDOM } from "jsdom";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function harness(t, url, fetchHandler) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url });
  const original = new URL(url);
  const replaceStateCalls = [];
  const location = {
    hash: original.hash,
    pathname: original.pathname,
    search: original.search,
    replaced: null,
    replace(next) { this.replaced = next; }
  };
  const history = {
    replaceState(_state, _title, nextUrl) {
      replaceStateCalls.push({ url: nextUrl, hashBefore: location.hash });
      const target = new URL(nextUrl, original.origin);
      location.hash = target.hash;
      location.pathname = target.pathname;
      location.search = target.search;
    }
  };
  const fakeWindow = {
    location,
    history,
    document: dom.window.document,
    navigator: dom.window.navigator,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; }
  };
  const old = {
    window: globalThis.window, document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    fetch: globalThis.fetch, BroadcastChannel: globalThis.BroadcastChannel,
    Event: globalThis.Event, act: globalThis.IS_REACT_ACT_ENVIRONMENT
  };
  globalThis.window = fakeWindow;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  globalThis.BroadcastChannel = undefined;
  globalThis.Event = dom.window.Event;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = fetchHandler;
  const { createRoot } = await import("react-dom/client");
  const vite = await createServer({
    root: frontendRoot,
    configFile: path.join(frontendRoot, "vite.config.js"),
    server: { middlewareMode: true },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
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
  return { dom, root, vite, location, replaceStateCalls };
}

async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

async function renderRelay(t, url, fetchHandler, observation = {}) {
  const h = await harness(t, url, fetchHandler);
  observation.location = h.location;
  observation.replaceStateCalls = h.replaceStateCalls;
  const { default: GoogleRelay } = await h.vite.ssrLoadModule("/src/GoogleRelay.jsx");
  const element = React.createElement(
    MemoryRouter,
    { initialEntries: ["/auth/google-relay"] },
    React.createElement(
      Routes,
      null,
      React.createElement(Route, { path: "/auth/google-relay", element: React.createElement(GoogleRelay) })
    )
  );
  await act(async () => { h.root.render(element); });
  await flush();
  return h;
}

test("relay clears the fragment before POSTing JSON with code and state", async (t) => {
  const calls = [];
  const observation = {};
  let hashAtRequest = null;
  const h = await renderRelay(t, "http://127.0.0.1:5173/auth/google-relay#state=p.abc&code=secret-code", (url, options = {}) => {
    calls.push({ url: String(url), options });
    hashAtRequest = observation.location.hash;
    return Promise.resolve(json({ redirect: "/auth/callback?google=success" }));
  }, observation);

  assert.equal(calls.length, 1);
  const requestUrl = new URL(calls[0].url, "http://127.0.0.1:5173");
  assert.equal(requestUrl.pathname, "/api/auth/google/callback", "relay uses the /api callback route");
  assert.equal(requestUrl.search, "", "relay request URL has no query string");
  assert.equal(calls[0].url.includes("secret-code"), false, "the code is never in the request URL");
  assert.equal(calls[0].url.includes("p.abc"), false, "the state is never in the request URL");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.credentials, "include");
  assert.equal(calls[0].options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].options.body), { state: "p.abc", code: "secret-code" });

  assert.equal(h.replaceStateCalls.length, 1, "history is cleaned exactly once");
  assert.equal(h.replaceStateCalls[0].url, "/auth/google-relay");
  assert.equal(h.replaceStateCalls[0].hashBefore, "#state=p.abc&code=secret-code");
  assert.equal(hashAtRequest, "", "the fragment is removed before the network request starts");
  assert.equal(h.location.replaced, "/auth/callback?google=success", "redirect uses location.replace");
});

test("a malformed relay fragment clears history and never calls the backend", async (t) => {
  let fetched = 0;
  const h = await renderRelay(t, "http://127.0.0.1:5173/auth/google-relay#code=orphan-code", () => {
    fetched += 1;
    return Promise.resolve(json({}));
  });
  assert.equal(fetched, 0, "a fragment without state must not trigger a relay request");
  assert.equal(h.replaceStateCalls.length, 1, "the malformed fragment must be removed from history");
  assert.equal(h.location.hash, "");
  assert.ok(h.dom.window.document.querySelector('[role="alert"]'));
  assert.ok(h.dom.window.document.querySelector('a[href="/login"]'));
});

test("a relay network error fails safely without navigation", async (t) => {
  const h = await renderRelay(t, "http://127.0.0.1:5173/auth/google-relay#state=p.abc&code=secret-code", () => Promise.reject(new TypeError("Failed to fetch")));
  assert.equal(h.replaceStateCalls.length, 1, "the fragment is cleared even when the request fails");
  assert.equal(h.location.replaced, null);
  assert.ok(h.dom.window.document.querySelector('[role="alert"]'));
});

test("an unsafe backend redirect fails safely without navigation", async (t) => {
  const h = await renderRelay(t, "http://127.0.0.1:5173/auth/google-relay#state=p.abc&code=secret-code", () => Promise.resolve(json({ redirect: "https://evil.test/steal" })));
  assert.equal(h.location.replaced, null, "an external redirect must be rejected");
  assert.ok(h.dom.window.document.querySelector('[role="alert"]'));
});
