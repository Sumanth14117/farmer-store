"use strict";
const crypto = require("node:crypto");
const securityMode = require("./securityMode");

// IP addresses used for security events and session metadata are keyed hashes, never
// plain SHA-256 digests. An unkeyed digest of an IPv4 address is trivially reversible
// by enumerating the 2^32 address space. The rate-limit HMAC secret is reused with a
// distinct domain prefix so the same secret is not used for two different purposes.
const DOMAIN_PREFIX = "farmer-store-security-ip:v1:";
const TEST_FALLBACK_SECRET = "farmer-store-test-rate-limit-hmac-secret";

function ipPrivacyKey() {
  const configured = process.env.AUTH_RATE_LIMIT_HMAC_SECRET || "";
  if (configured) return configured;
  if (securityMode.testSecurityBypass) return TEST_FALLBACK_SECRET;
  return "";
}

function requestIp(req) {
  return req?.ip || req?.socket?.remoteAddress || "unknown";
}

function hashIp(ip) {
  const key = ipPrivacyKey();
  // Fail closed: if no key is configured we store no IP-derived value rather than
  // falling back to an unkeyed hash that would defeat the privacy control.
  if (!key) return null;
  const value = typeof ip === "string" && ip ? ip : "unknown";
  return crypto.createHmac("sha256", key).update(DOMAIN_PREFIX + value).digest("hex").slice(0, 16);
}

module.exports = { DOMAIN_PREFIX, requestIp, hashIp };
