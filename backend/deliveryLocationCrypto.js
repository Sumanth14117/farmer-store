"use strict";

const { createCipheriv, createDecipheriv, createHmac, randomBytes } = require("node:crypto");

const VERSION = 1;
const PAYLOAD_LIMIT_BYTES = 16 * 1024;
const PURPOSE_PATTERN = /^[a-z][a-z-]{2,40}$/;

function encryptionKey(env = process.env) {
  const value = env.DELIVERY_LOCATION_ENCRYPTION_KEY;
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) {
    const error = new Error("Delivery location encryption is unavailable");
    error.code = "DELIVERY_LOCATION_KEY_UNAVAILABLE";
    throw error;
  }
  return Buffer.from(value, "hex");
}

function encryptDeliveryPayload(payload, { env = process.env, purpose } = {}) {
  if (typeof purpose !== "string" || !PURPOSE_PATTERN.test(purpose)) throw new TypeError("A delivery payload purpose is required");
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  if (!plaintext.length || plaintext.length > PAYLOAD_LIMIT_BYTES) {
    throw new RangeError("Delivery location payload is outside the permitted size");
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(env), nonce);
  cipher.setAAD(Buffer.from(`farmer-store:${purpose}:v${VERSION}`));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    keyVersion: VERSION,
    nonce: nonce.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    authenticationTag: cipher.getAuthTag().toString("base64"),
  };
}

function decryptDeliveryPayload(record, { env = process.env, purpose } = {}) {
  if (typeof purpose !== "string" || !PURPOSE_PATTERN.test(purpose)) throw new TypeError("A delivery payload purpose is required");
  if (!record || Number(record.keyVersion) !== VERSION) {
    throw new Error("Unsupported delivery location ciphertext version");
  }
  const key = encryptionKey(env);
  const nonce = Buffer.from(record.nonce || "", "base64");
  const ciphertext = Buffer.from(record.ciphertext || "", "base64");
  const authenticationTag = Buffer.from(record.authenticationTag || "", "base64");
  if (nonce.length !== 12 || authenticationTag.length !== 16
    || !ciphertext.length || ciphertext.length > PAYLOAD_LIMIT_BYTES) {
    throw new Error("Invalid delivery location ciphertext");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.from(`farmer-store:${purpose}:v${VERSION}`));
  decipher.setAuthTag(authenticationTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8"));
}

function fingerprintDeliveryPayload(payload, { env = process.env } = {}) {
  return createHmac("sha256", encryptionKey(env)).update(JSON.stringify(payload)).digest("hex");
}

module.exports = { decryptDeliveryPayload, encryptDeliveryPayload, fingerprintDeliveryPayload };
