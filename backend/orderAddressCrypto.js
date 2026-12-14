"use strict";

const { createCipheriv, createDecipheriv, randomBytes } = require("node:crypto");

const LEGACY_FORMAT_VERSION = 1;
const FORMAT_VERSION = 2;
const SUPPORTED_KEY_VERSIONS = Object.freeze([1, 2]);
const MAX_PAYLOAD_BYTES = 8192;
const ADDRESS_FIELDS = Object.freeze(["name", "phone", "street", "city", "pincode"]);

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function parseVersion(value, fallback) {
  const raw = value === undefined || value === "" ? fallback : value;
  if (typeof raw !== "string" || !/^[1-9]$/.test(raw)) return null;
  const version = Number(raw);
  return SUPPORTED_KEY_VERSIONS.includes(version) ? version : null;
}

function getKey(version, env) {
  const value = env[`ORDER_ADDRESS_ENCRYPTION_KEY_V${version}`];
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw failure("ORDER_ADDRESS_KEY_UNAVAILABLE", "Order address encryption is unavailable");
  }
  return Buffer.from(value, "hex");
}

function validateOrderAddressEncryptionConfig(env = process.env, { production = false } = {}) {
  const activeKeyVersion = parseVersion(env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION, "1");
  if (!activeKeyVersion) {
    throw failure("ORDER_ADDRESS_KEY_VERSION_UNSUPPORTED", "ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION must be 1 or 2");
  }
  for (const version of SUPPORTED_KEY_VERSIONS) {
    const value = env[`ORDER_ADDRESS_ENCRYPTION_KEY_V${version}`];
    if (value !== undefined && value !== "" && (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value))) {
      throw failure("ORDER_ADDRESS_KEY_INVALID", `ORDER_ADDRESS_ENCRYPTION_KEY_V${version} must be a 32-byte hexadecimal key`);
    }
  }
  if (production) {
    try { getKey(1, env); }
    catch { throw failure("ORDER_ADDRESS_KEY_UNAVAILABLE", "ORDER_ADDRESS_ENCRYPTION_KEY_V1 is required in production for historical snapshot decryption"); }
    try { getKey(activeKeyVersion, env); }
    catch { throw failure("ORDER_ADDRESS_KEY_UNAVAILABLE", `ORDER_ADDRESS_ENCRYPTION_KEY_V${activeKeyVersion} is required for the active production key version`); }
  }
  return Object.freeze({ activeKeyVersion, supportedKeyVersions: SUPPORTED_KEY_VERSIONS });
}

function validOrderId(value) {
  const orderId = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(orderId) && orderId > 0 ? orderId : null;
}

function validateAddressPayload(payload) {
  return payload && typeof payload === "object" && !Array.isArray(payload)
    && Object.keys(payload).length === ADDRESS_FIELDS.length
    && ADDRESS_FIELDS.every((field) => typeof payload[field] === "string"
      && payload[field].length <= (field === "street" ? 240 : field === "name" ? 100 : field === "phone" ? 20 : field === "city" ? 100 : 12));
}

function aadFor(formatVersion, keyVersion, orderId) {
  if (formatVersion === LEGACY_FORMAT_VERSION) {
    return Buffer.from(`farmer-store:order-address:format-v1:key-v${keyVersion}`, "utf8");
  }
  if (formatVersion === FORMAT_VERSION) {
    return Buffer.from(`farmer-store:order-address:format-v2:key-v${keyVersion}:order-id:${orderId}`, "utf8");
  }
  throw failure("ORDER_ADDRESS_DECRYPTION_FAILED", "Order address is temporarily unavailable");
}

function assertOrderAddressWriteReady({ env = process.env } = {}) {
  const keyVersion = parseVersion(env.ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION, "1");
  if (!keyVersion) throw failure("ORDER_ADDRESS_KEY_VERSION_UNSUPPORTED", "Order address encryption is unavailable");
  getKey(keyVersion, env);
  return keyVersion;
}

function encryptOrderAddress(payload, { orderId, env = process.env } = {}) {
  const stableOrderId = validOrderId(orderId);
  if (!stableOrderId) throw failure("ORDER_ADDRESS_ORDER_ID_REQUIRED", "A valid order ID is required for address encryption");
  if (!validateAddressPayload(payload)) throw failure("ORDER_ADDRESS_INVALID", "Order address payload is invalid");
  const keyVersion = assertOrderAddressWriteReady({ env });
  const key = getKey(keyVersion, env);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  if (!plaintext.length || plaintext.length > MAX_PAYLOAD_BYTES) {
    throw failure("ORDER_ADDRESS_INVALID", "Order address payload is invalid");
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aadFor(FORMAT_VERSION, keyVersion, stableOrderId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    nonce: nonce.toString("base64"),
    authenticationTag: cipher.getAuthTag().toString("base64"),
    formatVersion: FORMAT_VERSION,
    keyVersion,
  };
}

function strictBase64(value) {
  if (typeof value !== "string" || !value || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  const buffer = Buffer.from(value, "base64");
  return buffer.toString("base64") === value ? buffer : null;
}

function decryptOrderAddress(record, { expectedOrderId, env = process.env } = {}) {
  const stableOrderId = validOrderId(expectedOrderId);
  const formatVersion = Number(record?.formatVersion);
  const keyVersion = parseVersion(String(record?.keyVersion ?? ""), null);
  if (!stableOrderId || ![LEGACY_FORMAT_VERSION, FORMAT_VERSION].includes(formatVersion) || !keyVersion) {
    throw failure("ORDER_ADDRESS_DECRYPTION_FAILED", "Order address is temporarily unavailable");
  }
  let key;
  try { key = getKey(keyVersion, env); }
  catch { throw failure("ORDER_ADDRESS_KEY_UNAVAILABLE", "Order address is temporarily unavailable"); }
  const nonce = strictBase64(record.nonce);
  const ciphertext = strictBase64(record.ciphertext);
  const authenticationTag = strictBase64(record.authenticationTag);
  if (!nonce || nonce.length !== 12 || !ciphertext || ciphertext.length > MAX_PAYLOAD_BYTES
    || !authenticationTag || authenticationTag.length !== 16) {
    throw failure("ORDER_ADDRESS_DECRYPTION_FAILED", "Order address is temporarily unavailable");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aadFor(formatVersion, keyVersion, stableOrderId));
    decipher.setAuthTag(authenticationTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (!plaintext.length || plaintext.length > MAX_PAYLOAD_BYTES) throw new Error("Invalid address payload");
    const payload = JSON.parse(plaintext.toString("utf8"));
    if (!validateAddressPayload(payload)) throw new Error("Invalid address payload");
    return payload;
  } catch {
    throw failure("ORDER_ADDRESS_DECRYPTION_FAILED", "Order address is temporarily unavailable");
  }
}

function readOrderAddress(row, { expectedOrderId, env = process.env } = {}) {
  const names = ["order_address_ciphertext", "order_address_nonce", "order_address_authentication_tag",
    "order_address_format_version", "order_address_key_version"];
  const values = names.map((name) => row?.[name]);
  if (values.every((value) => value === null || value === undefined)) {
    try {
      const legacy = row?.address ? JSON.parse(row.address) : {};
      return legacy && typeof legacy === "object" && !Array.isArray(legacy) ? legacy : {};
    } catch {
      return {};
    }
  }
  if (values.some((value) => value === null || value === undefined)) {
    throw failure("ORDER_ADDRESS_DECRYPTION_FAILED", "Order address is temporarily unavailable");
  }
  const expected = validOrderId(expectedOrderId);
  const storedId = validOrderId(row?.id ?? row?.order_id);
  if (!expected || !storedId || expected !== storedId) {
    throw failure("ORDER_ADDRESS_DECRYPTION_FAILED", "Order address is temporarily unavailable");
  }
  return decryptOrderAddress({
    ciphertext: row.order_address_ciphertext,
    nonce: row.order_address_nonce,
    authenticationTag: row.order_address_authentication_tag,
    formatVersion: row.order_address_format_version,
    keyVersion: row.order_address_key_version,
  }, { expectedOrderId: expected, env });
}

module.exports = {
  ADDRESS_FIELDS,
  FORMAT_VERSION,
  LEGACY_FORMAT_VERSION,
  SUPPORTED_KEY_VERSIONS,
  assertOrderAddressWriteReady,
  decryptOrderAddress,
  encryptOrderAddress,
  readOrderAddress,
  validateOrderAddressEncryptionConfig,
};
