"use strict";

// Web Push transport. The VAPID private key is read from the server environment
// only. It is never sent to the browser, never stored in the database and never
// written to a delivery job. When the configuration is absent the transport
// reports itself unconfigured; when it is malformed the transport reports an
// explicit invalid state. In both cases it refuses to send, so the application
// can never claim a delivery that did not happen, and a malformed key cannot
// silently prevent the worker from starting.

const crypto = require("node:crypto");
const { createGuardedPushAgent, inspectPushEndpoint } = require("./pushEndpoint");

const DEFAULT_TIMEOUT_MS = 10000;
const MIN_KEY_LENGTH = 16;
const MAX_KEY_LENGTH = 300;

// base64url decoding with one canonical representation. Padded input is accepted
// only when the padding completes a four-character group, and the decoded bytes
// must re-encode to the same unpadded text. Validation and `web-push` therefore
// receive exactly the same canonical string.
function parseBase64Url(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^[A-Za-z0-9_-]{16,300}={0,2}$/.test(text)) return null;
  const unpadded = text.replace(/=+$/, "");
  if (unpadded.length !== text.length && text.length % 4 !== 0) return null;
  if (unpadded.length < MIN_KEY_LENGTH || unpadded.length > MAX_KEY_LENGTH) return null;
  const padded = unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4);
  let bytes;
  try {
    bytes = Buffer.from(padded, "base64url");
  } catch {
    return null;
  }
  if (!bytes.length) return null;
  if (bytes.toString("base64url") !== unpadded) return null;
  return { bytes, canonical: unpadded };
}

function validSubject(subject) {
  if (typeof subject !== "string" || subject.length > 200 || /\s/.test(subject)) return false;
  if (/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/.test(subject)) return true;
  if (/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(subject)) return true;
  return false;
}

function jwkPublic(publicBytes) {
  return {
    kty: "EC",
    crv: "P-256",
    x: publicBytes.subarray(1, 33).toString("base64url"),
    y: publicBytes.subarray(33, 65).toString("base64url"),
  };
}

// A structurally valid pair can still be a mismatched public/private key pair.
// `web-push` would only fail later, at the first real send, so readiness is
// proven here with one signature round trip. No key material leaves this
// function and nothing is logged.
function keyPairMatches(publicBytes, privateBytes) {
  try {
    const privateKey = crypto.createPrivateKey({
      key: { ...jwkPublic(publicBytes), d: privateBytes.toString("base64url") },
      format: "jwk",
    });
    const probe = Buffer.from("farmer-store-vapid-readiness");
    const signature = crypto.sign("sha256", probe, { key: privateKey, dsaEncoding: "ieee-p1363" });
    const publicKey = crypto.createPublicKey({ key: jwkPublic(publicBytes), format: "jwk" });
    return crypto.verify("sha256", probe, { key: publicKey, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    return false;
  }
}

// One validation path for the API, the worker and the status endpoint. The
// returned `publicKey`/`privateKey` are the canonical strings that were checked,
// and they are the exact strings passed to `web-push`.
function normalizeVapid({ publicKey, privateKey, subject } = {}) {
  const empty = { publicKey: "", privateKey: "", subject: "" };
  const pub = String(publicKey || "").trim();
  const priv = String(privateKey || "").trim();
  const sub = String(subject || "").trim();
  if (!pub && !priv && !sub) return { status: "absent", reason: "not_configured", ...empty };
  if (!pub || !priv || !sub) return { status: "invalid", reason: "incomplete_configuration", ...empty };
  const publicParsed = parseBase64Url(pub);
  if (!publicParsed || publicParsed.bytes.length !== 65 || publicParsed.bytes[0] !== 0x04) {
    return { status: "invalid", reason: "invalid_public_key", ...empty };
  }
  const privateParsed = parseBase64Url(priv);
  if (!privateParsed || privateParsed.bytes.length !== 32) {
    return { status: "invalid", reason: "invalid_private_key", ...empty };
  }
  if (!validSubject(sub)) return { status: "invalid", reason: "invalid_subject", ...empty };
  if (!keyPairMatches(publicParsed.bytes, privateParsed.bytes)) {
    return { status: "invalid", reason: "invalid_key_pair", ...empty };
  }
  return {
    status: "ready",
    reason: null,
    publicKey: publicParsed.canonical,
    privateKey: privateParsed.canonical,
    subject: sub,
  };
}

// Structural VAPID validation. It never logs or returns key material; the reason
// code is safe to show to an administrator.
function validateVapid(input = {}) {
  const normalized = normalizeVapid(input);
  return { status: normalized.status, reason: normalized.reason };
}

function readVapidConfig(env = process.env) {
  const normalized = normalizeVapid({
    publicKey: env.PUSH_VAPID_PUBLIC_KEY,
    privateKey: env.PUSH_VAPID_PRIVATE_KEY,
    subject: env.PUSH_VAPID_SUBJECT,
  });
  const enabled = normalized.status === "ready";
  return {
    enabled,
    status: normalized.status,
    reason: normalized.reason,
    publicKey: enabled ? normalized.publicKey : "",
    privateKey: enabled ? normalized.privateKey : "",
    subject: enabled ? normalized.subject : "",
  };
}

function unconfiguredTransport(reason = "not_configured") {
  return {
    name: "unconfigured",
    configured: false,
    reason,
    async send() {
      const error = new Error("Push delivery is not configured on this server");
      error.code = "PUSH_NOT_CONFIGURED";
      throw error;
    },
  };
}

function createWebPushTransport({ vapid = readVapidConfig(), timeoutMs = DEFAULT_TIMEOUT_MS, client, agent } = {}) {
  if (!vapid || vapid.status !== "ready") return unconfiguredTransport(vapid?.reason || "not_configured");
  const webpush = client || require("web-push");
  try {
    webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
  } catch {
    // Do not include the library message: it can echo key fragments.
    return unconfiguredTransport("invalid_vapid_configuration");
  }
  const guardedAgent = agent || createGuardedPushAgent();
  return {
    name: "web-push",
    configured: true,
    reason: null,
    async send({ subscription, payload }) {
      // Structural validation before every request. The guarded agent repeats
      // the DNS check at connect time and refuses a non-allowed host.
      const inspected = inspectPushEndpoint(subscription.endpoint);
      let timer;
      try {
        const timeout = new Promise((_resolve, reject) => {
          timer = setTimeout(() => {
            const error = new Error("Push provider timeout");
            error.code = "PUSH_TIMEOUT";
            reject(error);
          }, timeoutMs);
          timer.unref?.();
        });
        return await Promise.race([
          webpush.sendNotification(
            { endpoint: inspected.endpoint, keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth } },
            payload,
            { TTL: 3600, urgency: "normal", timeout: timeoutMs, agent: guardedAgent },
          ),
          timeout,
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// Deterministic transport for automated tests. It never contacts a push service.
function createTestTransport(handler = async () => ({ statusCode: 201 })) {
  const sent = [];
  return {
    name: "test",
    configured: true,
    reason: null,
    sent,
    async send(message) {
      sent.push(message);
      return handler(message, sent.length);
    },
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  createTestTransport,
  createWebPushTransport,
  readVapidConfig,
  validateVapid,
};
