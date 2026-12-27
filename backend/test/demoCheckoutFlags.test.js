const test = require("node:test");
const assert = require("node:assert/strict");
const { isDemoCheckoutRequest } = require("../orderRoutes");

test("demo checkout flags are parsed from request only", () => {
  assert.equal(isDemoCheckoutRequest({ body: { demo: true } }), true);
  assert.equal(isDemoCheckoutRequest({ body: { demoMode: "true" } }), true);
  assert.equal(isDemoCheckoutRequest({ query: { demo: "1" } }), true);
  assert.equal(isDemoCheckoutRequest({ body: {}, query: {} }), false);
});