import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createAuthGuard } from "../src/authSequence.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

// Mirrors how AuthContext applies a settled restore/revalidation: the result is
// used only when its ticket is still the newest.
function applyWhenCurrent(guard, state, ticket, user) {
  if (guard.isCurrent(ticket)) state.user = user;
}

test("a newer operation makes an older ticket stale", () => {
  const guard = createAuthGuard();
  const older = guard.begin();
  const newer = guard.begin();
  assert.equal(guard.isCurrent(older), false);
  assert.equal(guard.isCurrent(newer), true);
});

test("an older slow restore cannot overwrite a newer result", async () => {
  const guard = createAuthGuard();
  const state = { user: null };
  const slow = deferred();
  const older = guard.begin();
  const olderRun = slow.promise.then(() => applyWhenCurrent(guard, state, older, "stale user"));
  const newer = guard.begin();
  applyWhenCurrent(guard, state, newer, "fresh user");
  slow.resolve();
  await olderRun;
  assert.equal(state.user, "fresh user");
});

test("an out-of-order revalidation does not overwrite the latest", async () => {
  const guard = createAuthGuard();
  const state = { user: "initial" };
  const first = deferred();
  const second = deferred();
  const firstTicket = guard.begin();
  const firstRun = first.promise.then(() => applyWhenCurrent(guard, state, firstTicket, "first"));
  const secondTicket = guard.begin();
  const secondRun = second.promise.then(() => applyWhenCurrent(guard, state, secondTicket, "second"));
  second.resolve();
  await secondRun;
  first.resolve();
  await firstRun;
  assert.equal(state.user, "second");
});

test("logout invalidates a pending /auth/me response", async () => {
  const guard = createAuthGuard();
  const state = { user: { id: 4 } };
  const pending = deferred();
  const ticket = guard.begin();
  const run = pending.promise.then(() => applyWhenCurrent(guard, state, ticket, { id: 4 }));
  // Explicit sign-out clears the user and invalidates the pending request.
  guard.invalidate();
  state.user = null;
  pending.resolve();
  await run;
  assert.equal(state.user, null, "a late profile response must not restore the user");
});

test("login invalidates a pending restore", () => {
  const guard = createAuthGuard();
  const ticket = guard.begin();
  guard.invalidate();
  assert.equal(guard.isCurrent(ticket), false);
});

test("the app wires the sequence guard and the storage fallback", () => {
  const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  const source = read("../src/AuthContext.jsx");
  assert.match(source, /createAuthGuard/);
  assert.match(source, /isCurrent\(ticket\)/);
  assert.match(source, /invalidate\(\)/);
  assert.match(source, /addEventListener\("storage"/);
  assert.match(source, /isLogoutSignalEvent/);
});
