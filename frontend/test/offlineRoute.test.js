import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ApiError } from "../src/api.js";
import {
  GOOGLE_DISABLED,
  GOOGLE_ENABLED,
  GOOGLE_OFFLINE,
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
  assert.deepEqual(protectedRouteDecision({ user: USER, unverified: true, adminOnly: true }), { action: "redirect", to: "/marketplace" });
  assert.deepEqual(protectedRouteDecision({ user: USER, unverified: true, allowedRoles: ["customer"] }), { action: "redirect", to: "/marketplace" });
});

test("a verified identity keeps the existing role rules", () => {
  assert.deepEqual(protectedRouteDecision({ user: { ...USER, role: "admin" }, adminOnly: true }), { action: "render" });
  assert.deepEqual(protectedRouteDecision({ user: USER, adminOnly: true }), { action: "redirect", to: "/marketplace" });
  assert.deepEqual(protectedRouteDecision({ user: USER, allowedRoles: ["farmer"] }), { action: "redirect", to: "/marketplace" });
  assert.deepEqual(protectedRouteDecision({ user: { ...USER, role: "farmer" }, allowedRoles: ["farmer"] }), { action: "render" });
  assert.deepEqual(protectedRouteDecision({ user: { ...USER, role: "farmer" }, adminOnly: true }), { action: "redirect", to: "/farmer" });
  assert.deepEqual(protectedRouteDecision({ user: { ...USER, role: "admin" }, allowedRoles: ["farmer"] }), { action: "redirect", to: "/dashboard" });
});

test("unknown routes use the role home while catalogue routes stay explicit", () => {
  const app = read("../src/App.jsx");
  assert.match(app, /function UnknownRouteRedirect/);
  assert.match(app, /roleHome\(user\?\.role\)/);
  assert.doesNotMatch(app, /path="\*" element=\{<Navigate to="\/store"/);
  assert.match(app, /path="\/store" element=\{<Shell[^>]*><Catalogue \/>/);
  assert.match(app, /path="\/catalogue\/:slug" element=\{<Shell[^>]*><CatalogueDetail \/>/);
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
  assert.equal(googleStatusFromError(new TypeError("Failed to fetch"), { online: false }), GOOGLE_OFFLINE);
  assert.equal(googleStatusFromError(new ApiError("Bad gateway", 502, {}), { online: false }), GOOGLE_OFFLINE);
  assert.equal(googleStatusFromError(new ApiError("Forbidden", 403, {})), GOOGLE_DISABLED);
  assert.equal(googleStatusLabel(GOOGLE_OFFLINE), "Google sign-in needs a connection");
  assert.equal(googleStatusLabel(GOOGLE_UNREACHABLE), "Google sign-in is not reachable");
  assert.equal(googleStatusLabel(GOOGLE_DISABLED), "Google sign-in unavailable");
  assert.equal(googleStatusLabel(GOOGLE_ENABLED), "Continue with Google");
  assert.match(googleStatusHelp(GOOGLE_OFFLINE), /connect to the internet/i);
  assert.equal(googleStatusHelp(GOOGLE_DISABLED), "");
});

// Regression: a stopped backend or a refused origin once showed "Google sign-in
// needs a connection" and told an online user to connect to the internet.
test("a failed Google status request is not reported as a missing internet connection", () => {
  const online = googleStatusFromError(new TypeError("Failed to fetch"), { online: true });
  assert.equal(online, GOOGLE_UNREACHABLE);
  assert.doesNotMatch(googleStatusLabel(online), /internet|connection/i);
  assert.doesNotMatch(googleStatusHelp(online), /internet/i);
  assert.match(googleStatusHelp(online), /server/i);
  // The default is online, so a caller that forgets the flag never claims the
  // user is offline.
  assert.equal(googleStatusFromError(new TypeError("Failed to fetch")), GOOGLE_UNREACHABLE);
  // Only the browser offline flag produces the internet wording.
  assert.match(googleStatusHelp(googleStatusFromError(new TypeError("Failed to fetch"), { online: false })), /internet/i);
});


test("the auth pages pass the browser online flag to the Google status check", () => {
  for (const page of ["../src/Login.jsx", "../src/Signup.jsx"]) {
    const source = read(page);
    assert.match(source, /googleStatusFromError\(error, \{ online: isBrowserOnline\(\) \}\)/);
    assert.match(source, /addEventListener\("online", checkGoogle\)/);
  }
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
