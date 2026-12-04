import test from "node:test";
import assert from "node:assert/strict";
import {
  initialNavigationMenu,
  navigationMenuAfterKey,
  navigationMenuAfterRouteChange,
  navigationMenuReducer,
} from "./navigationMenu.js";

test("the compact menu starts closed", () => {
  assert.equal(initialNavigationMenu.open, false);
});

test("the menu button toggles open and closed", () => {
  const opened = navigationMenuReducer(initialNavigationMenu, { type: "toggle" });
  assert.equal(opened.open, true);
  assert.equal(navigationMenuReducer(opened, { type: "toggle" }).open, false);
  assert.equal(navigationMenuReducer(initialNavigationMenu, { type: "unknown" }).open, false);
});

test("choosing a destination closes the menu", () => {
  assert.equal(navigationMenuAfterRouteChange({ open: true }).open, false);
  assert.deepEqual(navigationMenuAfterRouteChange({ open: false }), { open: false });
});

test("Escape closes an open menu and leaves a closed menu untouched", () => {
  assert.equal(navigationMenuAfterKey({ open: true }, "Escape").open, false);
  const closed = { open: false };
  assert.equal(navigationMenuAfterKey(closed, "Escape"), closed);
  const open = { open: true };
  assert.equal(navigationMenuAfterKey(open, "Tab"), open);
});
