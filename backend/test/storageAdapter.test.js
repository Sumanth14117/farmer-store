const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const {
  LocalStorageProvider,
  S3CompatibleStorageProvider,
  createStorageProvider,
  readS3Configuration,
  validateObjectKey,
} = require("../storageAdapter");

test("local storage put/get/delete", async () => {
  const root = path.join(os.tmpdir(), "p6155-local");
  await fs.rm(root, { recursive: true, force: true });
  const provider = new LocalStorageProvider(root);
  await provider.healthCheck();
  const put = await provider.put("a/b.txt", Buffer.from("hello"));
  assert.equal(put.ok, true);
  const got = await provider.get("a/b.txt");
  assert.equal(got.buffer.toString(), "hello");
  const exists = await provider.exists("a/b.txt");
  assert.equal(exists.exists, true);
  const meta = await provider.getMetadata("a/b.txt");
  assert.equal(meta.size, 5);
  const del = await provider.delete("a/b.txt");
  assert.equal(del.deleted, true);
  const missing = await provider.exists("a/b.txt");
  assert.equal(missing.exists, false);
});

test("local storage missing object", async () => {
  const root = path.join(os.tmpdir(), "p6155-missing");
  await fs.rm(root, { recursive: true, force: true });
  const provider = new LocalStorageProvider(root);
  await assert.rejects(() => provider.get("nope.txt"));
});

test("object keys reject traversal, absolute, empty-segment and invalid characters", () => {
  for (const key of ["", "../etc/passwd", "a/../../b", "/abs.txt", "a//b", "a/", "a\\b", "a b", "a\0b", ".".repeat(1), "..", 123, null, "a/".repeat(600)]) {
    assert.throws(() => validateObjectKey(key), (error) => error.code === "STORAGE_INVALID_KEY", `expected invalid key: ${String(key).slice(0, 30)}`);
  }
  assert.equal(validateObjectKey("uploads/abc-123.webp"), "uploads/abc-123.webp");
});

test("local provider validates paths on every operation, lists deterministically and is idempotent on delete", async () => {
  const root = path.join(os.tmpdir(), `fs-storage-local-${process.pid}-${Date.now()}`);
  try {
    const provider = new LocalStorageProvider(root);
    const health = await provider.healthCheck();
    assert.equal(health.ok, true);
    await provider.put("dir/z.jpg", Buffer.from("z"));
    await provider.put("dir/a.jpg", Buffer.from("a"));
    assert.deepEqual(await provider.listKeys(), ["dir/a.jpg", "dir/z.jpg"]);
    const missing = await provider.delete("dir/missing.jpg");
    assert.equal(missing.deleted, false);
    await assert.rejects(() => provider.get("dir/missing.jpg"), (error) => error.code === "STORAGE_NOT_FOUND");
    await assert.rejects(() => provider.put("../escape.jpg", Buffer.from("x")), (error) => error.code === "STORAGE_INVALID_KEY");
    await assert.rejects(() => provider.delete("dir/../../escape.jpg"));
    const meta = await provider.getMetadata("dir/a.jpg");
    assert.equal(meta.size, 1);
    const removed = await provider.delete("dir/a.jpg");
    assert.equal(removed.deleted, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

function fakeS3Client() {
  const calls = [];
  const client = {
    calls,
    async putObject(input) { calls.push(["putObject", input]); return {}; },
    async getObject(input) {
      calls.push(["getObject", input]);
      if (input.Key === "missing.txt") throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      return { Body: { transformToByteArray: async () => Uint8Array.from([1, 2, 3, 4]) } };
    },
    async deleteObject(input) {
      calls.push(["deleteObject", input]);
      if (input.Key === "missing.txt") throw Object.assign(new Error("missing"), { $metadata: { httpStatusCode: 404 } });
      return {};
    },
    async headObject(input) {
      calls.push(["headObject", input]);
      if (input.Key !== "exists.txt") throw Object.assign(new Error("not found"), { $metadata: { httpStatusCode: 404 } });
      return { ContentLength: "5", LastModified: new Date("2026-01-01T00:00:00Z"), Metadata: { owner: "farmer" } };
    },
    async headBucket(input) { calls.push(["headBucket", input]); return {}; },
    async listObjectsV2(input) {
      calls.push(["listObjectsV2", input]);
      if (!input.ContinuationToken) {
        return { Contents: [{ Key: "b.txt" }, { Key: "a.txt" }], IsTruncated: true, NextContinuationToken: "page-2" };
      }
      return { Contents: [{ Key: "c.txt" }], IsTruncated: false };
    },
  };
  return client;
}

test("S3-compatible provider contract: bucket scoping, pagination, body conversion and not-found mapping", async () => {
  const client = fakeS3Client();
  const provider = new S3CompatibleStorageProvider(client, "test-bucket");
  assert.equal(provider.kind, "s3-compatible");
  const health = await provider.healthCheck();
  assert.deepEqual(health, { ok: true, provider: "s3-compatible" });

  const put = await provider.put("images/a.jpg", Buffer.from("bytes"), { mimeType: "image/jpeg" });
  assert.equal(put.ok, true);
  assert.equal(client.calls[1][1].Bucket, "test-bucket");
  assert.equal(client.calls[1][1].Key, "images/a.jpg");

  const got = await provider.get("images/a.jpg");
  assert.deepEqual([...got.buffer], [1, 2, 3, 4]);
  await assert.rejects(() => provider.get("missing.txt"), (error) => error.code === "STORAGE_NOT_FOUND");

  const exists = await provider.exists("exists.txt");
  assert.equal(exists.exists, true);
  const absent = await provider.exists("absent.txt");
  assert.equal(absent.exists, false);
  const meta = await provider.getMetadata("exists.txt");
  assert.equal(meta.size, 5);
  assert.deepEqual(meta.metadata, { owner: "farmer" });
  await assert.rejects(() => provider.getMetadata("absent.txt"), (error) => error.code === "STORAGE_NOT_FOUND");

  const removed = await provider.delete("images/a.jpg");
  assert.equal(removed.deleted, true);
  const missingDelete = await provider.delete("missing.txt");
  assert.equal(missingDelete.deleted, false);

  const keys = await provider.listKeys();
  assert.deepEqual(keys, ["a.txt", "b.txt", "c.txt"]);
  const listCalls = client.calls.filter(([name]) => name === "listObjectsV2");
  assert.equal(listCalls.length, 2);
  assert.equal(listCalls[0][1].Bucket, "test-bucket");
  assert.equal(listCalls[1][1].ContinuationToken, "page-2");

  await assert.rejects(() => provider.put("../escape.jpg", Buffer.from("x")), (error) => error.code === "STORAGE_INVALID_KEY");
  await assert.rejects(() => provider.get("a//b"), (error) => error.code === "STORAGE_INVALID_KEY");
});

test("S3-compatible provider health check fails closed without leaking driver details", async () => {
  const client = fakeS3Client();
  client.headBucket = async () => { throw Object.assign(new Error("secret endpoint detail"), { code: "AccessDenied" }); };
  const provider = new S3CompatibleStorageProvider(client, "test-bucket");
  const health = await provider.healthCheck();
  assert.deepEqual(health, { ok: false, provider: "s3-compatible", error: "S3-compatible storage is unavailable", code: "STORAGE_UNAVAILABLE" });
  assert.equal(JSON.stringify(health).includes("secret endpoint detail"), false);
  assert.throws(() => new S3CompatibleStorageProvider({}, "test-bucket"), (error) => error.code === "STORAGE_CLIENT_INVALID");
  assert.throws(() => new S3CompatibleStorageProvider(client, "x"), (error) => error.code === "STORAGE_BUCKET_INVALID");
});

test("storage provider selection validates configuration and never falls back to local implicitly", () => {
  const local = createStorageProvider({ STORAGE_PROVIDER: "local", UPLOAD_DIR: path.join(os.tmpdir(), "fs-local-select") });
  assert.equal(local.kind, "local");
  assert.throws(() => createStorageProvider({ STORAGE_PROVIDER: "unknown" }), (error) => error.code === "STORAGE_PROVIDER_UNSUPPORTED");
  assert.throws(
    () => createStorageProvider({ STORAGE_PROVIDER: "local", NODE_ENV: "production", UPLOAD_DIR: "relative/uploads" }),
    (error) => error.code === "STORAGE_LOCAL_ROOT_INVALID"
  );
  assert.throws(
    () => createStorageProvider({ STORAGE_PROVIDER: "s3", STORAGE_S3_ENDPOINT: "https://s3.example.test", STORAGE_S3_ACCESS_KEY_ID: "id", STORAGE_S3_SECRET_ACCESS_KEY: "secret" }),
    (error) => error.code === "STORAGE_BUCKET_REQUIRED"
  );
  assert.throws(
    () => createStorageProvider({ STORAGE_PROVIDER: "s3", STORAGE_BUCKET: "bucket", STORAGE_S3_ENDPOINT: "https://s3.example.test", STORAGE_S3_ACCESS_KEY_ID: "id", STORAGE_S3_SECRET_ACCESS_KEY: "secret", STORAGE_CLIENT: "not-an-object" }),
    (error) => error.code === "STORAGE_CLIENT_INVALID"
  );
  assert.throws(
    () => createStorageProvider({ STORAGE_PROVIDER: "supabase", STORAGE_BUCKET: "bucket", NODE_ENV: "production", STORAGE_S3_ENDPOINT: "http://insecure.example.test", STORAGE_S3_ACCESS_KEY_ID: "id", STORAGE_S3_SECRET_ACCESS_KEY: "secret" }),
    (error) => error.code === "STORAGE_CONFIG_INVALID"
  );

  const injectedClient = fakeS3Client();
  const s3 = createStorageProvider({
    STORAGE_PROVIDER: "supabase",
    STORAGE_BUCKET: "bucket",
    STORAGE_S3_ENDPOINT: "https://s3.example.test",
    STORAGE_S3_ACCESS_KEY_ID: "id",
    STORAGE_S3_SECRET_ACCESS_KEY: "secret",
  }, { client: injectedClient });
  assert.equal(s3.kind, "s3-compatible");
  assert.equal(s3.bucket, "bucket");

  const configured = readS3Configuration({ STORAGE_PROVIDER: "s3", STORAGE_BUCKET: "bucket", STORAGE_S3_ENDPOINT: "https://s3.example.test", STORAGE_S3_REGION: "ap-south-1", NODE_ENV: "production" }, "s3");
  assert.equal(configured.production, true);
  assert.equal(configured.region, "ap-south-1");

  let sdkInstalled = true;
  try { require.resolve("@aws-sdk/client-s3"); } catch { sdkInstalled = false; }
  if (!sdkInstalled) {
    const env = {
      STORAGE_PROVIDER: "s3",
      STORAGE_BUCKET: "bucket",
      STORAGE_S3_ENDPOINT: "https://s3.example.test",
      STORAGE_S3_REGION: "us-east-1",
      STORAGE_S3_ACCESS_KEY_ID: "id",
      STORAGE_S3_SECRET_ACCESS_KEY: "secret",
      NODE_ENV: "production",
    };
    assert.throws(() => createStorageProvider(env), (error) => error.code === "STORAGE_SDK_UNAVAILABLE");
  }
});