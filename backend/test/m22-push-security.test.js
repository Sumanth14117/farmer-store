"use strict";

// M22-01 and M22-07 regression tests. Every outbound path is exercised with an
// injected DNS resolver and a fake push client. No test contacts a real push
// service or a private network address.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "farmer-store-m22sec-"));
process.env.NODE_ENV = "test";
process.env.DEPLOYMENT_ENV = "test";
process.env.M3_TEST_SECURITY_BYPASS = "true";
process.env.JWT_SECRET = "m22-security-test-secret-never-use-in-production";
process.env.DB_FILE = path.join(root, "security.sqlite");
process.env.ENV_FILE = path.join(root, "absent.env");
delete process.env.PUSH_VAPID_PUBLIC_KEY;
delete process.env.PUSH_VAPID_PRIVATE_KEY;
delete process.env.PUSH_VAPID_SUBJECT;

const webpush = require("web-push");
const database = require("../db");
const { all, get, run } = require("../sqlite");
const pushEndpoint = require("../pushEndpoint");
const pushTransport = require("../pushTransport");
const notificationQueue = require("../notificationQueue");
const pushService = require("../pushService");

const PUBLIC_IP = { address: "142.250.72.14", family: 4 };
const KEYS = { p256dh: "B".repeat(87), auth: "A".repeat(22) };

function publicResolver(calls = []) {
  return async (hostname) => {
    calls.push(hostname);
    return [PUBLIC_IP];
  };
}

test.after(async () => {
  pushEndpoint.resetPushEndpointResolver();
  await database.closeAsync?.();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("M22-01 endpoint allow-list accepts only known browser push services", async () => {
  pushEndpoint.setPushEndpointResolver(publicResolver());
  const allowed = [
    "https://fcm.googleapis.com/fcm/send/abc123",
    "https://updates.push.services.mozilla.com/wpush/v2/abc123",
    "https://wns2-bn3p.notify.windows.com/w/?token=abc123",
    "https://web.push.apple.com/QGxhbGxvd2Vk",
  ];
  for (const endpoint of allowed) {
    const result = await pushEndpoint.validatePushEndpoint(endpoint);
    assert.equal(result.endpoint.startsWith("https://"), true);
    assert.equal(result.addresses.length, 1);
  }
  // Suffix matching must respect label boundaries.
  assert.equal(pushEndpoint.hostAllowed("fcm.googleapis.com"), true);
  assert.equal(pushEndpoint.hostAllowed("evil-fcm.googleapis.com"), false);
  assert.equal(pushEndpoint.hostAllowed("fcm.googleapis.com.evil.test"), false);
  assert.equal(pushEndpoint.hostAllowed("fcm.googleapis.com."), true);
  assert.equal(pushEndpoint.hostAllowed("fcm.googleapis.com:443"), false);
});

test("M22.2 the default HTTPS port is accepted and normalised away", async () => {
  pushEndpoint.setPushEndpointResolver(publicResolver());
  const withDefaultPort = await pushEndpoint.validatePushEndpoint("https://fcm.googleapis.com:443/fcm/send/abc123");
  const withoutPort = await pushEndpoint.validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc123");
  assert.equal(withDefaultPort.endpoint, withoutPort.endpoint, "the default port is normalised, not rejected");
  assert.equal(withDefaultPort.endpoint, "https://fcm.googleapis.com/fcm/send/abc123");
  // A non-default explicit port stays rejected.
  for (const endpoint of ["https://fcm.googleapis.com:8443/fcm/send/abc", "https://fcm.googleapis.com:80/fcm/send/abc"]) {
    assert.throws(() => pushEndpoint.inspectPushEndpoint(endpoint), (error) => error.code === "PUSH_ENDPOINT_PORT");
  }
});

test("M22-01 malformed, insecure and internal endpoints are rejected", () => {
  const rejected = [
    ["https://unknown-push.example.com/send/abc", "PUSH_ENDPOINT_HOST_NOT_ALLOWED"],
    ["https://evil-fcm.googleapis.com/send/abc", "PUSH_ENDPOINT_HOST_NOT_ALLOWED"],
    ["http://fcm.googleapis.com/fcm/send/abc", "PUSH_ENDPOINT_INSECURE"],
    ["https://fcm.googleapis.com:8443/fcm/send/abc", "PUSH_ENDPOINT_PORT"],
    ["https://fcm.googleapis.com:80/fcm/send/abc", "PUSH_ENDPOINT_PORT"],
    ["https://user:secret@fcm.googleapis.com/fcm/send/abc", "PUSH_ENDPOINT_CREDENTIALS"],
    ["https://fcm.googleapis.com/fcm/send/abc#fragment", "PUSH_ENDPOINT_FRAGMENT"],
    ["https://127.0.0.1/fcm/send/abc", "PUSH_ENDPOINT_IP_LITERAL"],
    ["https://127.1/fcm/send/abc", "PUSH_ENDPOINT_IP_LITERAL"],
    ["https://2130706433/fcm/send/abc", "PUSH_ENDPOINT_IP_LITERAL"],
    ["https://0x7f.0.0.1/fcm/send/abc", "PUSH_ENDPOINT_IP_LITERAL"],
    ["https://[::1]/fcm/send/abc", "PUSH_ENDPOINT_IP_LITERAL"],
    ["https://[fe80::1]/fcm/send/abc", "PUSH_ENDPOINT_IP_LITERAL"],
    ["https://localhost/fcm/send/abc", "PUSH_ENDPOINT_LOCAL"],
    ["https://push.localhost/fcm/send/abc", "PUSH_ENDPOINT_LOCAL"],
    ["https://router.local/fcm/send/abc", "PUSH_ENDPOINT_LOCAL"],
    ["https://fcm.googleapis.com/", "PUSH_ENDPOINT_INVALID"],
    ["https://fcm.googleapis.com", "PUSH_ENDPOINT_INVALID"],
    ["fcm.googleapis.com/fcm/send/abc", "PUSH_ENDPOINT_INVALID"],
    [`https://fcm.googleapis.com/fcm/send/${"a".repeat(1100)}`, "PUSH_ENDPOINT_INVALID"],
    ["//fcm.googleapis.com/fcm/send/abc", "PUSH_ENDPOINT_INVALID"],
    ["https://", "PUSH_ENDPOINT_INVALID"],
    ["", "PUSH_ENDPOINT_INVALID"],
    ["not a url", "PUSH_ENDPOINT_INVALID"],
    [null, "PUSH_ENDPOINT_INVALID"],
    [42, "PUSH_ENDPOINT_INVALID"],
  ];
  for (const [endpoint, code] of rejected) {
    assert.throws(() => pushEndpoint.inspectPushEndpoint(endpoint), (error) => {
      assert.equal(error.code, code, `${String(endpoint)} should fail with ${code}, got ${error.code}`);
      return true;
    });
  }
});

test("M22-01 private, link-local, reserved and mapped addresses are not public", () => {
  const privateAddresses = [
    "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "127.0.0.1", "0.0.0.0",
    "169.254.169.254", "100.64.0.1", "192.0.0.5", "192.0.2.5", "198.18.0.1", "198.51.100.1",
    "203.0.113.7", "224.0.0.1", "239.1.1.1", "240.0.0.1", "255.255.255.255",
    "::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "2001:db8::1",
    "2002:0a00:0001::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "64:ff9b::a00:1",
  ];
  for (const address of privateAddresses) {
    assert.equal(pushEndpoint.isPublicAddress(address), false, `${address} must not be public`);
  }
  for (const address of ["142.250.72.14", "8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(pushEndpoint.isPublicAddress(address), true, `${address} must be public`);
  }
});

test("M22-01 DNS answers are validated, mixed answers are rejected and rebinding fails", async () => {
  const calls = [];
  pushEndpoint.setPushEndpointResolver(publicResolver(calls));
  await pushEndpoint.validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc");
  assert.deepEqual(calls, ["fcm.googleapis.com"]);

  // A private answer is rejected.
  pushEndpoint.setPushEndpointResolver(async () => [{ address: "10.0.0.5", family: 4 }]);
  await assert.rejects(
    pushEndpoint.validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc"),
    /non-public address/,
  );

  // One private answer among public answers is rejected as a whole.
  pushEndpoint.setPushEndpointResolver(async () => [PUBLIC_IP, { address: "192.168.0.10", family: 4 }]);
  await assert.rejects(
    pushEndpoint.validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc"),
    /non-public address/,
  );

  // A DNS failure is a safe rejection, not a silent bypass.
  pushEndpoint.setPushEndpointResolver(async () => { throw new Error("ENOTFOUND"); });
  await assert.rejects(
    pushEndpoint.validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc"),
    (error) => error.code === "PUSH_ENDPOINT_DNS",
  );

  // Rebinding: registration sees a public address, the connection-time lookup
  // sees a private one. The guarded lookup must reject.
  let answer = "public";
  const rebinding = async () => (answer === "public" ? [PUBLIC_IP] : [{ address: "127.0.0.1", family: 4 }]);
  const guarded = pushEndpoint.createGuardedLookup({ resolve: rebinding });
  answer = "public";
  await new Promise((resolve, reject) => {
    guarded("fcm.googleapis.com", { all: true }, (error, addresses) => {
      if (error) return reject(error);
      try {
        assert.deepEqual(addresses, [PUBLIC_IP]);
        resolve();
      } catch (failure) { reject(failure); }
    });
  });
  answer = "private";
  await new Promise((resolve) => {
    guarded("fcm.googleapis.com", { all: false }, (error) => {
      try {
        assert.ok(error, "the second resolution must be rejected");
        assert.equal(error.code, "PUSH_ENDPOINT_PRIVATE_ADDRESS");
        resolve();
      } catch (failure) { resolve(Promise.reject(failure)); }
    });
  });

  // The connect-time lookup never returns a private address, and the agent
  // refuses a non-allowlisted host before creating a socket.
  const agent = pushEndpoint.createGuardedPushAgent({ resolve: rebinding });
  await new Promise((resolve) => {
    agent.createConnection({ host: "attacker.example.com", port: 443 }, (error) => {
      try {
        assert.ok(error);
        assert.equal(error.code, "PUSH_ENDPOINT_HOST_NOT_ALLOWED");
        resolve();
      } catch (failure) { resolve(Promise.reject(failure)); }
    });
  });
});

test("M22-01 a stored endpoint is revalidated before delivery and revoked when invalid", async () => {
  const db = database.createDatabase(path.join(root, "stored.sqlite"));
  await db.ready;
  try {
    await run(db, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified)
      VALUES(1,'Legacy User','legacy@example.test','x','x','customer','active',1)`);
    const subscription = await run(db, `INSERT INTO push_subscriptions
      (user_id,endpoint,endpoint_hash,p256dh,auth,created_at,last_seen_at)
      VALUES(1,'https://push.example.test/send/legacy','legacy-hash',?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [KEYS.p256dh, KEYS.auth]);
    await run(db, `INSERT INTO notification_delivery_jobs
      (user_id,subscription_id,event_key,event_type,audience,title,body,link_path,status,attempts,max_attempts,
       next_attempt_at,expires_at,created_at,updated_at)
      VALUES(1,?, 'order:1:legacy','order_confirmed','customer','Title','Body','/orders/1','pending',0,6,
       CURRENT_TIMESTAMP,datetime('now','+1 day'),CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [subscription.lastID]);
    const transport = pushTransport.createTestTransport();
    assert.equal(await notificationQueue.processOne(db, transport, { workerId: "legacy" }), true);
    const job = await get(db, "SELECT status,error_class FROM notification_delivery_jobs");
    assert.deepEqual([job.status, job.error_class], ["failed", "endpoint_rejected"]);
    assert.equal(transport.sent.length, 0, "an invalid stored endpoint is never contacted");
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM push_subscriptions")).n, 0, "the unusable subscription is removed");
    assert.equal(notificationQueue.classifyPushFailure({ code: "PUSH_ENDPOINT_HOST_NOT_ALLOWED" }).errorClass, "endpoint_rejected");
  } finally {
    await db.closeAsync();
  }
});

test("M22-07 VAPID states are absent, invalid or ready, and keys are never echoed", () => {
  const keys = webpush.generateVAPIDKeys();
  assert.deepEqual(pushTransport.validateVapid({}), { status: "absent", reason: "not_configured" });
  assert.deepEqual(
    pushTransport.validateVapid({ publicKey: "abc" }),
    { status: "invalid", reason: "incomplete_configuration" },
  );
  assert.equal(pushTransport.validateVapid({
    publicKey: "not-a-key", privateKey: keys.privateKey, subject: "mailto:ops@example.test",
  }).reason, "invalid_public_key");
  assert.equal(pushTransport.validateVapid({
    publicKey: keys.publicKey, privateKey: "short", subject: "mailto:ops@example.test",
  }).reason, "invalid_private_key");
  assert.equal(pushTransport.validateVapid({
    publicKey: keys.publicKey, privateKey: keys.privateKey, subject: "not a subject",
  }).reason, "invalid_subject");
  assert.equal(pushTransport.validateVapid({
    publicKey: keys.publicKey, privateKey: keys.privateKey, subject: "mailto:ops@example.test",
  }).status, "ready");

  const absent = pushTransport.readVapidConfig({});
  assert.deepEqual([absent.enabled, absent.status], [false, "absent"]);
  const invalid = pushTransport.readVapidConfig({
    PUSH_VAPID_PUBLIC_KEY: "broken", PUSH_VAPID_PRIVATE_KEY: keys.privateKey, PUSH_VAPID_SUBJECT: "mailto:ops@example.test",
  });
  assert.deepEqual([invalid.enabled, invalid.status, invalid.reason], [false, "invalid", "invalid_public_key"]);
  assert.equal(invalid.publicKey, "", "an invalid configuration exposes no key material");
  assert.equal(invalid.privateKey, "");

  const valid = pushTransport.readVapidConfig({
    PUSH_VAPID_PUBLIC_KEY: keys.publicKey, PUSH_VAPID_PRIVATE_KEY: keys.privateKey, PUSH_VAPID_SUBJECT: "mailto:ops@example.test",
  });
  assert.equal(valid.enabled, true);
  assert.equal(valid.status, "ready");

  // The public endpoint reports a safe status and never the private key.
  const invalidTransport = pushTransport.createWebPushTransport({ vapid: invalid });
  assert.deepEqual([invalidTransport.configured, invalidTransport.reason], [false, "invalid_public_key"]);
  assert.equal(JSON.stringify(invalidTransport).includes(keys.privateKey), false);
});

test("M22-07 a transport that cannot initialize is reported as unconfigured, not ready", async () => {
  const keys = webpush.generateVAPIDKeys();
  const vapid = pushTransport.readVapidConfig({
    PUSH_VAPID_PUBLIC_KEY: keys.publicKey, PUSH_VAPID_PRIVATE_KEY: keys.privateKey, PUSH_VAPID_SUBJECT: "mailto:ops@example.test",
  });
  const failingClient = {
    setVapidDetails() { throw new Error(`rejected ${keys.privateKey}`); },
    sendNotification() { throw new Error("must not be called"); },
  };
  const transport = pushTransport.createWebPushTransport({ vapid, client: failingClient });
  assert.deepEqual([transport.configured, transport.reason], [false, "invalid_vapid_configuration"]);
  assert.equal(JSON.stringify(transport).includes(keys.privateKey), false, "a startup failure never leaks key material");

  // notifyPush refuses to create work that no worker can process.
  pushService.setWorkerState({ available: false, reason: "worker_start_failed" });
  const status = pushService.getPushStatus();
  assert.equal(status.workerAvailable, false);
  assert.equal(status.deliveryOperational, false);
  const db = database.createDatabase(path.join(root, "worker-down.sqlite"));
  await db.ready;
  try {
    await run(db, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified)
      VALUES(1,'Worker Down','down@example.test','x','x','customer','active',1)`);
    process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.PUSH_VAPID_SUBJECT = "mailto:ops@example.test";
    const result = await pushService.notifyPush(db, {
      userId: 1, eventKey: "order:1:down", eventType: "order_confirmed", title: "Title", body: "Body", orderId: 1,
    });
    assert.deepEqual(result, { queued: 0, reason: "worker_start_failed" });
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs")).n, 0);
  } finally {
    delete process.env.PUSH_VAPID_PUBLIC_KEY;
    delete process.env.PUSH_VAPID_PRIVATE_KEY;
    delete process.env.PUSH_VAPID_SUBJECT;
    pushService.setWorkerState({ available: null, reason: null });
    await db.closeAsync();
  }
});

// M22.2 F4: the canonical key strings that validation accepted are exactly the
// strings handed to `web-push`, so structural readiness cannot disagree with the
// transport.
test("M22.2 padded VAPID keys are normalised to the representation web-push receives", () => {
  const keys = webpush.generateVAPIDKeys();
  const pad = (value) => value + "=".repeat((4 - (value.length % 4)) % 4);
  const paddedPublic = pad(keys.publicKey);
  const paddedPrivate = pad(keys.privateKey);
  assert.notEqual(paddedPublic, keys.publicKey, "the generated public key needs padding for this check");

  const vapid = pushTransport.readVapidConfig({
    PUSH_VAPID_PUBLIC_KEY: paddedPublic,
    PUSH_VAPID_PRIVATE_KEY: paddedPrivate,
    PUSH_VAPID_SUBJECT: "mailto:ops@example.test",
  });
  assert.deepEqual([vapid.enabled, vapid.status, vapid.reason], [true, "ready", null]);
  assert.equal(vapid.publicKey, keys.publicKey, "a padded key is accepted in its canonical form");
  assert.equal(vapid.privateKey, keys.privateKey);

  let received = null;
  const client = {
    setVapidDetails(subject, publicKey, privateKey) { received = { subject, publicKey, privateKey }; },
    sendNotification() { throw new Error("must not be called"); },
  };
  const transport = pushTransport.createWebPushTransport({ vapid, client, agent: {} });
  assert.deepEqual([transport.configured, transport.reason], [true, null]);
  assert.deepEqual(received, {
    subject: "mailto:ops@example.test",
    publicKey: vapid.publicKey,
    privateKey: vapid.privateKey,
  });
  assert.equal(received.publicKey.includes("="), false, "web-push never receives a padded key that validation accepted");

  // Unpadded generated keys are accepted unchanged.
  const unpadded = pushTransport.readVapidConfig({
    PUSH_VAPID_PUBLIC_KEY: keys.publicKey,
    PUSH_VAPID_PRIVATE_KEY: keys.privateKey,
    PUSH_VAPID_SUBJECT: "mailto:ops@example.test",
  });
  assert.deepEqual([unpadded.enabled, unpadded.publicKey, unpadded.privateKey], [true, keys.publicKey, keys.privateKey]);
});

test("M22.2 invalid VAPID lengths, material and key pairs are rejected before readiness", () => {
  const keys = webpush.generateVAPIDKeys();
  const other = webpush.generateVAPIDKeys();
  const subject = "mailto:ops@example.test";
  const publicBytes = Buffer.from(keys.publicKey, "base64url");
  const wrongPrefix = Buffer.from(publicBytes);
  wrongPrefix[0] = 0x05;
  const truncated = Buffer.from(publicBytes).subarray(0, 64).toString("base64url");
  const cases = [
    [{ publicKey: keys.publicKey.slice(0, 40), privateKey: keys.privateKey, subject }, "invalid_public_key"],
    [{ publicKey: truncated, privateKey: keys.privateKey, subject }, "invalid_public_key"],
    [{ publicKey: wrongPrefix.toString("base64url"), privateKey: keys.privateKey, subject }, "invalid_public_key"],
    [{ publicKey: `${keys.publicKey}==`, privateKey: keys.privateKey, subject }, "invalid_public_key"],
    [{ publicKey: keys.publicKey, privateKey: keys.privateKey.slice(0, 20), subject }, "invalid_private_key"],
    [{ publicKey: keys.publicKey, privateKey: keys.privateKey, subject: "not a subject" }, "invalid_subject"],
    [{ publicKey: keys.publicKey, privateKey: other.privateKey, subject }, "invalid_key_pair"],
  ];
  for (const [input, reason] of cases) {
    assert.equal(pushTransport.validateVapid(input).reason, reason, `expected ${reason} for ${JSON.stringify(Object.keys(input))}`);
    assert.equal(pushTransport.readVapidConfig({
      PUSH_VAPID_PUBLIC_KEY: input.publicKey,
      PUSH_VAPID_PRIVATE_KEY: input.privateKey,
      PUSH_VAPID_SUBJECT: input.subject,
    }).enabled, false);
  }
});

test("M22.2 readiness is false when the transport or worker cannot start", async () => {
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.PUSH_VAPID_SUBJECT = "mailto:ops@example.test";
  const db = database.createDatabase(path.join(root, "readiness.sqlite"));
  await db.ready;
  try {
    await run(db, `INSERT INTO users(id,name,email,password,password_hash,role,status,email_verified)
      VALUES(1,'Readiness User','readiness@example.test','x','x','customer','active',1)`);

    // The environment looks valid, but web-push rejected the keys when the
    // transport was built. No part of the API may claim readiness.
    pushService.reportWorkerStarted({ transport: { configured: false, reason: "invalid_vapid_configuration" } });
    let status = pushService.getPushStatus();
    assert.equal(status.vapidStatus, "ready", "the structural state stays distinct and truthful");
    assert.deepEqual([status.configured, status.status, status.transportStatus], [false, "unavailable", "unavailable"]);
    assert.equal(status.deliveryReason, "invalid_vapid_configuration");
    assert.equal(status.workerAvailable, false, "a worker with an unconfigured transport is not available");
    assert.equal(status.deliveryOperational, false);
    assert.equal(pushService.isPushConfigured(), false);

    const refused = await pushService.notifyPush(db, {
      userId: 1, eventKey: "order:1:not-ready", eventType: "order_confirmed", title: "T", body: "B", orderId: 1,
    });
    assert.deepEqual(refused, { queued: 0, reason: "invalid_vapid_configuration" });
    assert.equal((await get(db, "SELECT COUNT(*) AS n FROM notification_delivery_jobs")).n, 0,
      "no job accumulates while the transport cannot deliver");

    // A worker that failed to start keeps delivery non-operational.
    pushService.setTransportState({ configured: true });
    pushService.setWorkerState({ available: false, reason: "worker_start_failed" });
    status = pushService.getPushStatus();
    assert.deepEqual([status.configured, status.workerAvailable, status.deliveryOperational], [true, false, false]);

    // A ready transport and a started worker are the only operational state.
    pushService.reportWorkerStarted({ transport: { configured: true } });
    status = pushService.getPushStatus();
    assert.deepEqual([status.configured, status.workerAvailable, status.deliveryOperational], [true, true, true]);
    assert.equal(status.transportStatus, "ready");
  } finally {
    delete process.env.PUSH_VAPID_PUBLIC_KEY;
    delete process.env.PUSH_VAPID_PRIVATE_KEY;
    delete process.env.PUSH_VAPID_SUBJECT;
    pushService.setWorkerState({ available: null });
    pushService.setTransportState({ configured: null });
    await db.closeAsync();
  }
});

test("M22-07 malformed configuration fails startup with a bounded message", () => {
  const result = spawnSync(process.execPath, ["-e", "require('./config')"], {
    cwd: path.resolve(__dirname, ".."),
    env: { ...process.env, PUSH_NOTIFICATION_MAX_ATTEMPTS: "0", DB_FILE: path.join(root, "startup.sqlite") },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0, "an out-of-range push setting must block startup");
  assert.match(result.stderr, /Invalid push notification settings: PUSH_NOTIFICATION_MAX_ATTEMPTS/);
});
