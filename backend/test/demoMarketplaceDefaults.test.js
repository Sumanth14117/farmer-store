const test = require("node:test");
const assert = require("node:assert/strict");

const { demoMarketplaceEnabled } = require("../catalogueRoutes");

test("demo marketplace is disabled by default", () => {
  delete process.env.DEMO_MARKETPLACE_ENABLED;
  delete process.env.DEMO_MARKETPLACE;
  assert.equal(demoMarketplaceEnabled(), false);
});

test("explicit false keeps demo marketplace disabled", () => {
  process.env.DEMO_MARKETPLACE_ENABLED = "false";
  process.env.DEMO_MARKETPLACE = "false";
  assert.equal(demoMarketplaceEnabled(), false);
  delete process.env.DEMO_MARKETPLACE_ENABLED;
  delete process.env.DEMO_MARKETPLACE;
});

test("only explicit true enables demo marketplace", () => {
  process.env.DEMO_MARKETPLACE_ENABLED = "true";
  assert.equal(demoMarketplaceEnabled(), true);
  delete process.env.DEMO_MARKETPLACE_ENABLED;
  delete process.env.DEMO_MARKETPLACE;
});