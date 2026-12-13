"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createCipheriv, randomBytes } = require("node:crypto");
const {
  decryptOrderAddress, encryptOrderAddress, readOrderAddress, validateOrderAddressEncryptionConfig,
} = require("../orderAddressCrypto");
const { decryptDeliveryPayload } = require("../deliveryLocationCrypto");

const address = { name: "Privacy Test", phone: "+91 98765 43210", street: "12 Secret Road", city: "Mysuru", pincode: "570001" };
const keyV1 = "11".repeat(32);
const keyV2 = "22".repeat(32);
const envV1 = { ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1", ORDER_ADDRESS_ENCRYPTION_KEY_V1: keyV1 };

function legacyV1Ciphertext(payload, key = keyV1, keyVersion = 1) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), nonce);
  cipher.setAAD(Buffer.from(`farmer-store:order-address:format-v1:key-v${keyVersion}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload))), cipher.final()]);
  return { ciphertext: ciphertext.toString("base64"), nonce: nonce.toString("base64"),
    authenticationTag: cipher.getAuthTag().toString("base64"), formatVersion: 1, keyVersion };
}

test("format v2 encrypts order snapshots with an explicit format, key version and order ID", () => {
  const encrypted = encryptOrderAddress(address, { orderId: 101, env: envV1 });
  assert.equal(encrypted.formatVersion, 2);
  assert.equal(encrypted.keyVersion, 1);
  assert.notEqual(encrypted.ciphertext, Buffer.from(JSON.stringify(address)).toString("base64"));
  assert.deepEqual(decryptOrderAddress(encrypted, { expectedOrderId: 101, env: envV1 }), address);
});

test("format v2 rejects ciphertext copied between orders and requires an expected order ID", () => {
  const encrypted = encryptOrderAddress(address, { orderId: 101, env: envV1 });
  assert.throws(() => decryptOrderAddress(encrypted, { expectedOrderId: 102, env: envV1 }), {
    code: "ORDER_ADDRESS_DECRYPTION_FAILED", message: "Order address is temporarily unavailable",
  });
  assert.throws(() => decryptOrderAddress(encrypted, { env: envV1 }), { code: "ORDER_ADDRESS_DECRYPTION_FAILED" });
});

test("ciphertext, authentication-tag and format tampering fail without plaintext details", () => {
  const encrypted = encryptOrderAddress(address, { orderId: 101, env: envV1 });
  for (const record of [
    { ...encrypted, ciphertext: `${encrypted.ciphertext.slice(0, -4)}AAAA` },
    { ...encrypted, authenticationTag: Buffer.alloc(16).toString("base64") },
    { ...encrypted, formatVersion: 3 },
  ]) {
    assert.throws(() => decryptOrderAddress(record, { expectedOrderId: 101, env: envV1 }), (error) => {
      assert.equal(error.code, "ORDER_ADDRESS_DECRYPTION_FAILED");
      assert.equal(error.message.includes(address.street), false);
      return true;
    });
  }
});

test("existing format v1 ciphertext remains readable during migration", () => {
  const encrypted = legacyV1Ciphertext(address);
  assert.deepEqual(decryptOrderAddress(encrypted, { expectedOrderId: 101, env: envV1 }), address);
});

test("order-address purpose context cannot be decrypted as a delivery-location payload", () => {
  const encrypted = encryptOrderAddress(address, { orderId: 101, env: envV1 });
  assert.throws(() => decryptDeliveryPayload({
    keyVersion: encrypted.keyVersion, nonce: encrypted.nonce, ciphertext: encrypted.ciphertext,
    authenticationTag: encrypted.authenticationTag,
  }, { env: { DELIVERY_LOCATION_ENCRYPTION_KEY: keyV1 }, purpose: "order-address" }));
});

test("new encryption fails closed when the active key is missing or invalid", () => {
  assert.throws(() => encryptOrderAddress(address, { orderId: 101, env: {} }), { code: "ORDER_ADDRESS_KEY_UNAVAILABLE" });
  assert.throws(() => encryptOrderAddress(address, { orderId: 101, env: {
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "1", ORDER_ADDRESS_ENCRYPTION_KEY_V1: "not-a-key",
  } }), { code: "ORDER_ADDRESS_KEY_UNAVAILABLE" });
});

test("key rotation retains V1 decryption while V2 becomes the active write key", () => {
  const first = encryptOrderAddress(address, { orderId: 101, env: envV1 });
  const rotatedEnv = {
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "2", ORDER_ADDRESS_ENCRYPTION_KEY_V1: keyV1,
    ORDER_ADDRESS_ENCRYPTION_KEY_V2: keyV2,
  };
  const second = encryptOrderAddress(address, { orderId: 102, env: rotatedEnv });
  assert.equal(second.keyVersion, 2);
  assert.deepEqual(decryptOrderAddress(first, { expectedOrderId: 101, env: rotatedEnv }), address);
  assert.deepEqual(decryptOrderAddress(second, { expectedOrderId: 102, env: rotatedEnv }), address);
});

test("key configuration supports only V1 and V2 and requires the active production key", () => {
  assert.equal(validateOrderAddressEncryptionConfig(envV1).activeKeyVersion, 1);
  assert.equal(validateOrderAddressEncryptionConfig({
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "2", ORDER_ADDRESS_ENCRYPTION_KEY_V1: keyV1,
    ORDER_ADDRESS_ENCRYPTION_KEY_V2: keyV2,
  }, { production: true }).activeKeyVersion, 2);
  assert.throws(() => validateOrderAddressEncryptionConfig({
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "3", ORDER_ADDRESS_ENCRYPTION_KEY_V1: keyV1,
  }), { code: "ORDER_ADDRESS_KEY_VERSION_UNSUPPORTED" });
  assert.throws(() => validateOrderAddressEncryptionConfig({
    ORDER_ADDRESS_ENCRYPTION_ACTIVE_KEY_VERSION: "2", ORDER_ADDRESS_ENCRYPTION_KEY_V1: keyV1,
  }, { production: true }), { code: "ORDER_ADDRESS_KEY_UNAVAILABLE" });
});

test("legacy plaintext rows remain readable and are not mutated by the compatibility reader", () => {
  const row = { id: 101, address: JSON.stringify(address), order_address_ciphertext: null,
    order_address_nonce: null, order_address_authentication_tag: null,
    order_address_format_version: null, order_address_key_version: null };
  assert.deepEqual(readOrderAddress(row, { env: {} }), address);
  assert.equal(row.address, JSON.stringify(address));
});
