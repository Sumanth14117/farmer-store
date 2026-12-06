"use strict";
const crypto = require("node:crypto");
const securityMode = require("./securityMode");

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(buf) {
  let bits = 0, value = 0, out = "";
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const s = String(str).toUpperCase().replace(/=+$/, "").replace(/\s/g, "");
  let bits = 0, value = 0, out = Buffer.alloc(0);
  const chunks = [];
  for (const ch of s) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      chunks.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(chunks);
}

function generateSecret() { return base32Encode(crypto.randomBytes(20)); }

function totpCode(secretBase32, timeStep = Math.floor(Date.now() / 1000 / 30), digits = 6) {
  const key = base32Decode(secretBase32);
  const buf = Buffer.alloc(8);
  buf.writeBigInt64BE(BigInt(timeStep));
  const hmac = crypto.createHmac("sha1", key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24) | (hmac[offset+1] << 16) | (hmac[offset+2] << 8) | hmac[offset+3];
  return String(code % Math.pow(10, digits)).padStart(digits, "0");
}

function verifyTotp(secretBase32, code, lastStep = null, window = 1) {
  const nowStep = Math.floor(Date.now() / 1000 / 30);
  for (let w = -window; w <= window; w++) {
    const step = nowStep + w;
    if (lastStep !== null && step <= lastStep) continue;
    if (totpCode(secretBase32, step) === String(code).trim()) {
      return { ok: true, step };
    }
  }
  return { ok: false };
}

function mfaKey() {
  const raw = process.env.MFA_ENCRYPTION_KEY || (securityMode.testSecurityBypass ? "farmer-store-test-mfa-encryption-key" : "");
  if (securityMode.deploymentEnv === "production" && !/^[0-9a-fA-F]{64}$/.test(process.env.MFA_ENCRYPTION_KEY || "")) throw new Error("MFA_ENCRYPTION_KEY must be a 32-byte hexadecimal key in production");
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  if (!raw) throw new Error("MFA_ENCRYPTION_KEY is required");
  return crypto.scryptSync(raw, "farmer-store-mfa", 32, { N: 16384, r: 8, p: 1 });
}
function encryptSecret(value) {
  const key = mfaKey();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return [iv.toString("base64url"), c.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}
function decryptSecret(value) {
  const [iv, tag, data] = value.split(".");
  const d = crypto.createDecipheriv("aes-256-gcm", mfaKey(), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
}

function generateRecoveryCodes(count = 10) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    codes.push(crypto.randomBytes(16).toString("base64url").toUpperCase().match(/.{1,4}/g).join("-"));
  }
  return codes;
}

function hashRecoveryCode(code) {
  return crypto.createHash("sha256").update(code.replace(/-/g, "").toUpperCase()).digest("hex");
}

module.exports = {
  generateSecret, totpCode, verifyTotp, encryptSecret, decryptSecret,
  generateRecoveryCodes, hashRecoveryCode, base32Encode, base32Decode,
};
