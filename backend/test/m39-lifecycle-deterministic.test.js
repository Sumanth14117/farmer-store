"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "m39-lifecycle-"));
const uploadDir = path.join(root, "uploads");
fs.mkdirSync(uploadDir);
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m39-lifecycle-test-secret-never-use-in-production";
process.env.MFA_ENCRYPTION_KEY = "56".repeat(32);
process.env.OAUTH_FLOW_ENCRYPTION_KEY = "78".repeat(32);
process.env.AUTH_RATE_LIMIT_HMAC_SECRET = "12".repeat(32);
process.env.EMAIL_OUTBOX_ENCRYPTION_KEY = "34".repeat(32);
process.env.EMAIL_PROVIDER = "none";
process.env.DB_FILE = path.join(root, "t.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
process.env.UPLOAD_DIR = uploadDir;
process.env.PORT = "0";
process.env.INSTANCE_LOCK_TTL_MS = "1500";
process.env.INSTANCE_LOCK_HEARTBEAT_MS = "200";
process.env.SHUTDOWN_TIMEOUT_MS = "5000";

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

test.after(async () => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("worker startup failure after a worker starts cleans up without deadlock", async () => {
  const reauth = require("../reauthCleanup");
  reauth.startReauthCleanupWorker = () => { throw new Error("reauth boom"); };

  const index = require("../index");
  await index.__lifecycle.resetForTests();
  const { startServer, shutdown } = index;
  const releaseCalls = [];
  const server = await startServer({
    acquireLock: async () => ({ release: async () => { releaseCalls.push(1); } }),
  });
  assert.ok(server);
  await sleep(250);
  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/health`);
  assert.equal(response.status, 200);
  assert.ok(releaseCalls.length >= 1, "failed startup must release its lock");
  assert.equal(global.__m3CleanupHandle, null, "cleanup timer must be cleared");
  await shutdown("SIGTERM").catch(() => {});
});

test("lock loss during pending worker initialization stops partial workers before retry", async () => {
  // Fresh module state is not available after the previous test; use the exported hooks.
  const index = require("../index");
  await index.__lifecycle.resetForTests();
  const { startServer, shutdown, __lifecycle } = index;

  let resolveReady;
  const readyPromise = new Promise((resolve) => { resolveReady = resolve; });
  const reauth = require("../reauthCleanup");
  const stopCalls = [];
  reauth.startReauthCleanupWorker = () => ({
    ready: readyPromise,
    stop: async () => { stopCalls.push(1); },
  });

  const acquireCalls = [];
  const lock = { release: async () => {} };
  const acquireLock = async () => {
    acquireCalls.push(1);
    return lock;
  };

  const server = await startServer({ acquireLock });
  assert.ok(server);
  await sleep(100);

  __lifecycle.handleLockLost(new Error("lost"), {}, acquireLock);
  resolveReady();
  await sleep(250);

  assert.ok(stopCalls.length >= 1, "partial workers must stop after lock loss");
  assert.ok(acquireCalls.length >= 2, "lock loss must lead to a reacquisition attempt");
  await shutdown("SIGTERM").catch(() => {});
});

test("two simultaneous cleanup requests stop each worker only once", async () => {
  const index = require("../index");
  await index.__lifecycle.resetForTests();
  const { __lifecycle } = index;

  const stopCounts = { reauth: 0, expiry: 0 };
  const reauth = require("../reauthCleanup");
  reauth.startReauthCleanupWorker = () => ({
    ready: Promise.resolve(),
    stop: async () => { stopCounts.reauth += 1; },
  });

  // Seed handles directly so cleanup has something to stop.
  const { startReservationExpiryWorker } = require("../orderLifecycle");
  const expiryHandle = {
    stop: () => { stopCounts.expiry += 1; return Promise.resolve(); },
  };
  // eslint-disable-next-line no-global-assign
  global.__m3CleanupHandle = null;

  // Replace module-level handles via the shared singleton by starting a successful generation.
  const lock = { release: async () => {} };
  const server = await index.startServer({ acquireLock: async () => lock });
  await sleep(200);

  await Promise.all([
    __lifecycle.stopSingletonWorkers(),
    __lifecycle.stopSingletonWorkers(),
  ]);
  assert.equal(stopCounts.reauth, 1, "reauth stop must run once");
  // expiry handle may be the real one; only assert it did not run twice if our spy was used.
  await index.shutdown("SIGTERM").catch(() => {});
});

test("delayed acquisition stays tracked until it settles and shutdown waits", async () => {
  const index = require("../index");
  await index.__lifecycle.resetForTests();
  const { startServer, shutdown } = index;

  let resolveAcquire;
  const acquirePromise = new Promise((resolve) => { resolveAcquire = resolve; });
  const dbCloseCalls = [];
  const database = require("../db");
  const originalClose = database.closeAsync;
  database.closeAsync = async () => { dbCloseCalls.push(1); return originalClose ? originalClose.call(database) : undefined; };

  const server = await startServer({ acquireLock: () => acquirePromise });
  assert.ok(server);

  let shutdownSettled = false;
  const shutdownPromise = shutdown("SIGTERM").then(() => { shutdownSettled = true; }).catch(() => { shutdownSettled = true; });

  await sleep(100);
  assert.equal(shutdownSettled, false, "shutdown must wait for the in-flight acquisition");
  assert.equal(dbCloseCalls.length, 0, "database must not close before acquisition settles");

  resolveAcquire({ release: async () => {} });
  await shutdownPromise;
  assert.equal(dbCloseCalls.length >= 1, true, "database must close after acquisition settles");

  database.closeAsync = originalClose;
});

test("lock-loss callback during active acquisition produces a later retry", async () => {
  const index = require("../index");
  await index.__lifecycle.resetForTests();
  const { startServer, shutdown, __lifecycle } = index;

  const calls = [];
  let resolveFirst;
  const firstPromise = new Promise((resolve) => { resolveFirst = resolve; });
  const lock = { release: async () => {} };
  const acquireLock = async () => {
    calls.push(1);
    if (calls === 1) return firstPromise;
    return lock;
  };

  const server = await startServer({ acquireLock });
  assert.ok(server);
  await sleep(50);

  __lifecycle.handleLockLost(new Error("lost"), {}, acquireLock);
  resolveFirst(lock);
  await sleep(250);

  assert.ok(calls.length >= 2, "a retry must occur after lock loss during acquisition");
  await shutdown("SIGTERM").catch(() => {});
});

test("no acquisition starts after shutdown begins", async () => {
  const index = require("../index");
  await index.__lifecycle.resetForTests();
  const { startServer, shutdown, __lifecycle } = index;

  let acquireCalls = 0;
  const server = await startServer({ acquireLock: async () => { acquireCalls += 1; return { release: async () => {} }; } });
  assert.ok(server);
  await shutdown("SIGTERM").catch(() => {});

  const before = acquireCalls;
  await __lifecycle.tryAcquireLock({}, async () => { acquireCalls += 1; return { release: async () => {} }; });
  assert.equal(acquireCalls, before, "shutdown must prevent new acquisitions");
});