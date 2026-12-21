"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "d1-upload-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DEPLOYMENT_ENV: "test",
  M3_TEST_SECURITY_BYPASS: "false",
  JWT_SECRET: "d1-upload-test-secret-not-real-1234567890",
  UPLOAD_DIR: path.join(root, "uploads"),
  DB_FILE: path.join(root, "upload.sqlite"),
  ENV_FILE: path.join(root, "absent.env"),
});

const productImages = require("../productImageStorage");

test("d1-upload: imagePath rejects path traversal", async () => {
  const result = await productImages.imagePath("../etc/passwd");
  assert.equal(result, null);
});

test("d1-upload: imagePath rejects malformed key", async () => {
  const result = await productImages.imagePath("not-a-uuid.jpg");
  assert.equal(result, null);
});

test("d1-upload: removeImage rejects traversal", async () => {
  const result = await productImages.removeImage("../etc/passwd");
  assert.equal(result, false);
});

test("d1-upload: storageDirectory uses UPLOAD_DIR", () => {
  assert.equal(productImages.storageDirectory(), path.resolve(process.env.UPLOAD_DIR));
});

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});