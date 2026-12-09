import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ApiError } from "../src/api.js";
import {
  GOOGLE_DISABLED,
  GOOGLE_ENABLED,
  GOOGLE_UNREACHABLE,
  googleStatusFromError,
  googleStatusFromResult,
  googleStatusHelp,
  googleStatusLabel,
} from "../src/googleStatusModel.js";
import { offlineNoticeState } from "../src/offlineModel.js";
import { protectedRouteDecision } from "../src/routeGuard.js";

const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
const USER = { id: 4, name: "Asha", role: "customer" };

test("an unverified identity keeps the storefront route instead of redirecting to login", () => {
  assert.deepEqual(protectedRouteDecision({ user: USER, loading: true, unverified: true }), { action: "loading" });
  assert.deepEqual(protectedRouteDecision({ user: null, loading: false }), { action: "redirect", to: "/login" });
  assert.deepEqual(protectedRouteDecision({ user: USER, unverified: true }), { action: "render" });
  assert.deepEqual(protectedRouteDecision({ user: USER, unverified: true, adminOnly: true }), { action: "redirect", to: "/store" });
  assert.deepEqual(protectedRouteDecision({ user: USER, unverified: true, allowedRoles: ["customer"] }), { action: "redirect", to: "/store" });
});

test("a verified identity keeps the existing role rules", () => {
  assert.deepEqual(protectedRouteDecision({ user: { ...USER, role: "admin" }, adminOnly: true }), { action: "render" });
  assert.deepEqual(protectedRouteDecision({ user: USER, adminOnly: true }), { action: "redirect", to: "/store" });
  assert.deepEqual(protectedRouteDecision({ user: USER, allowedRoles: ["farmer"] }), { action: "redirect", to: "/store" });
  assert.deepEqual(protectedRouteDecision({ user: { ...USER, role: "farmer" }, allowedRoles: ["farmer"] }), { action: "render" });
});

test("the unverified offline notice is shown with a read-only message", () => {
  const notice = offlineNoticeState({ online: true, stale: false, unverified: true });
  assert.equal(notice.visible, true);
  assert.match(notice.message, /saved information/i);
  assert.match(notice.message, /connection/i);
  assert.equal(offlineNoticeState({ online: true, stale: false }).visible, false, "the old behaviour is unchanged");
});

test("Google status separates a disabled server from an unreachable one", () => {
  assert.equal(googleStatusFromResult({ enabled: true }), GOOGLE_ENABLED);
  assert.equal(googleStatusFromResult({ enabled: false }), GOOGLE_DISABLED);
  assert.equal(googleStatusFromResult({}), GOOGLE_DISABLED);
  assert.equal(googleStatusFromError(new TypeError("Failed to fetch")), GOOGLE_UNREACHABLE);
  assert.equal(googleStatusFromError(new ApiError("Bad gateway", 502, {})), GOOGLE_UNREACHABLE);
  assert.equal(googleStatusFromError(new ApiError("Forbidden", 403, {})), GOOGLE_DISABLED);
  assert.equal(googleStatusLabel(GOOGLE_UNREACHABLE), "Google sign-in needs a connection");
  assert.equal(googleStatusLabel(GOOGLE_DISABLED), "Google sign-in unavailable");
  assert.equal(googleStatusLabel(GOOGLE_ENABLED), "Continue with Google");
  assert.match(googleStatusHelp(GOOGLE_UNREACHABLE), /connect to the internet/i);
  assert.equal(googleStatusHelp(GOOGLE_DISABLED), "");
});

test("the auth context wires offline restore, connectivity revalidation and sign-out", () => {
  const source = read("../src/AuthContext.jsx");
  assert.match(source, /restoreSession/);
  assert.match(source, /revalidateSession/);
  assert.match(source, /addEventListener\("online"/);
  assert.match(source, /endSession/);
  assert.match(source, /unverified/);
  const route = read("../src/ProtectedRoute.jsx");
  assert.match(route, /protectedRouteDecision/);
});
