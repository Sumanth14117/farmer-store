import test from "node:test";
import assert from "node:assert/strict";
import { resolveApiBase, LOCAL_DEVELOPMENT_API_BASE } from "../src/apiConfig.js";

test("development keeps the documented local API default", () => {
  assert.equal(resolveApiBase(undefined, false), LOCAL_DEVELOPMENT_API_BASE);
  assert.equal(resolveApiBase("", false), LOCAL_DEVELOPMENT_API_BASE);
});

test("production without a configured base uses the documented same-origin path", () => {
  assert.equal(resolveApiBase(undefined, true), "/api");
  assert.equal(resolveApiBase("   ", true), "/api");
});

test("production never embeds the development localhost URL", () => {
  for (const value of [undefined, "", "https://api.example.test/api", "/api"]) {
    assert.doesNotMatch(resolveApiBase(value, true), /localhost:4000/);
  }
});

test("production ignores a cross-origin API base so auth cookies stay first-party", () => {
  assert.equal(resolveApiBase("https://api.example.test/api/", true), "/api");
  assert.equal(resolveApiBase("https://farmer-store-backend.onrender.com/api", true), "/api");
});

test("development accepts absolute API URLs and trims trailing slashes", () => {
  assert.equal(resolveApiBase("http://127.0.0.1:4000/api/", false), "http://127.0.0.1:4000/api");
});

test("production keeps the same-origin path by default and when the E2E opt-in is false", () => {
  assert.equal(resolveApiBase("http://127.0.0.1:4310/api", true), "/api");
  assert.equal(resolveApiBase("http://127.0.0.1:4310/api", true, false), "/api");
});

test("E2E opt-in allows an absolute API URL in production builds", () => {
  assert.equal(resolveApiBase("http://127.0.0.1:4310/api/", true, true), "http://127.0.0.1:4310/api");
  assert.equal(resolveApiBase("https://e2e-api.example.test/api", true, true), "https://e2e-api.example.test/api");
});

test("invalid configuration still fails when the E2E opt-in is enabled", () => {
  assert.throws(() => resolveApiBase("localhost:4000/api", true, true), /must include a scheme/);
  assert.throws(() => resolveApiBase("api", true, true), /must be an absolute http\(s\) URL or an absolute path/);
  assert.throws(() => resolveApiBase("ftp://api.example.test", true, true), /must use http or https/);
});

test("same-origin paths are accepted", () => {
  assert.equal(resolveApiBase("/api", true), "/api");
  assert.equal(resolveApiBase("/api/", true), "/api");
});

test("invalid configuration fails clearly instead of shipping a broken bundle", () => {
  assert.throws(() => resolveApiBase("localhost:4000/api", true), /must include a scheme/);
  assert.throws(() => resolveApiBase("api", true), /must be an absolute http\(s\) URL or an absolute path/);
  assert.throws(() => resolveApiBase("/", true), /must be an absolute path/);
  assert.throws(() => resolveApiBase("ftp://api.example.test", true), /must use http or https/);
});
