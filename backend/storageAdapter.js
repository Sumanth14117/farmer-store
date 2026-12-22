const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

function storageError(code, message, driverCode) {
  const suffix = driverCode ? ` (${driverCode})` : "";
  const error = new Error(`${message}${suffix}`);
  error.code = code;
  if (driverCode) error.driverCode = driverCode;
  return error;
}

function driverCode(error) {
  const raw = error && (error.code || error.name || (error.$metadata && error.$metadata.httpStatusCode));
  const value = raw === undefined || raw === null ? "" : String(raw);
  return /^[A-Za-z0-9_.-]{1,40}$/.test(value) ? value : undefined;
}

function validateObjectKey(objectKey) {
  if (typeof objectKey !== "string" || !objectKey.length || objectKey.length > 1024) {
    throw storageError("STORAGE_INVALID_KEY", "Object key must be a non-empty string up to 1024 characters.");
  }
  if (objectKey !== objectKey.trim() || objectKey.includes("\\") || objectKey.includes("\0") || objectKey.startsWith("/") || objectKey.endsWith("/")) {
    throw storageError("STORAGE_INVALID_KEY", "Object key contains unsupported path characters.");
  }
  const segments = objectKey.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || !/^[A-Za-z0-9._-]+$/.test(segment)) {
      throw storageError("STORAGE_INVALID_KEY", "Object key contains an unsafe path segment.");
    }
  }
  return objectKey;
}

function isS3Client(value) {
  return Boolean(value && typeof value === "object"
    && typeof value.putObject === "function"
    && typeof value.getObject === "function"
    && typeof value.deleteObject === "function"
    && typeof value.headObject === "function");
}

function isNotFoundError(error) {
  const name = String(error?.name || error?.Code || error?.code || "");
  const status = Number(error?.$metadata?.httpStatusCode || error?.statusCode || error?.status || 0);
  return status === 404 || name === "NotFound" || name === "NoSuchKey" || name === "NoSuchBucket" || name === "404";
}

async function bodyToBuffer(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === "string") return Buffer.from(body);
  if (typeof body.transformToByteArray === "function") return Buffer.from(await body.transformToByteArray());
  if (typeof body.arrayBuffer === "function") return Buffer.from(await body.arrayBuffer());
  if (typeof body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
  throw storageError("STORAGE_BODY_UNSUPPORTED", "Storage provider returned an unsupported response body.");
}

class LocalStorageProvider {
  constructor(rootDirectory) {
    if (!rootDirectory || typeof rootDirectory !== "string") {
      throw storageError("STORAGE_LOCAL_ROOT_REQUIRED", "A local storage root directory is required.");
    }
    this.rootDirectory = path.resolve(rootDirectory);
    this.kind = "local";
  }

  _resolve(objectKey) {
    validateObjectKey(objectKey);
    const target = path.resolve(this.rootDirectory, objectKey);
    if (!target.startsWith(this.rootDirectory + path.sep)) {
      throw storageError("STORAGE_INVALID_KEY", "Object key escapes the storage root.");
    }
    return target;
  }

  localPath(objectKey) {
    try { return this._resolve(objectKey); } catch { return null; }
  }

  async healthCheck() {
    try {
      await fs.mkdir(this.rootDirectory, { recursive: true, mode: 0o750 });
      await fs.access(this.rootDirectory, fs.constants.R_OK | fs.constants.W_OK);
      return { ok: true, provider: "local" };
    } catch (error) {
      return { ok: false, provider: "local", error: "Local storage is unavailable", code: "STORAGE_UNAVAILABLE" };
    }
  }

  async put(objectKey, buffer, metadata = {}) {
    if (!Buffer.isBuffer(buffer)) throw storageError("STORAGE_INVALID_BODY", "Storage put requires a Buffer body.");
    const target = this._resolve(objectKey);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o750 });
    const temporary = `${target}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    try {
      await fs.writeFile(temporary, buffer, { flag: "wx", mode: 0o640 });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      throw storageError("STORAGE_PUT_FAILED", "Unable to write storage object", driverCode(error));
    }
    return { ok: true, key: objectKey, size: buffer.length, metadata };
  }

  async get(objectKey) {
    const target = this._resolve(objectKey);
    try {
      const buffer = await fs.readFile(target);
      return { ok: true, key: objectKey, buffer };
    } catch (error) {
      if (error && error.code === "ENOENT") throw storageError("STORAGE_NOT_FOUND", "Storage object was not found.");
      throw storageError("STORAGE_GET_FAILED", "Unable to read storage object", driverCode(error));
    }
  }

  async delete(objectKey) {
    const target = this._resolve(objectKey);
    try {
      await fs.unlink(target);
      return { ok: true, key: objectKey, deleted: true };
    } catch (error) {
      if (error && error.code === "ENOENT") return { ok: true, key: objectKey, deleted: false };
      throw storageError("STORAGE_DELETE_FAILED", "Unable to delete storage object", driverCode(error));
    }
  }

  async exists(objectKey) {
    const target = this._resolve(objectKey);
    try {
      await fs.access(target, fs.constants.F_OK);
      return { ok: true, key: objectKey, exists: true };
    } catch (error) {
      if (error && error.code === "ENOENT") return { ok: true, key: objectKey, exists: false };
      throw storageError("STORAGE_EXISTS_FAILED", "Unable to inspect storage object", driverCode(error));
    }
  }

  async getMetadata(objectKey) {
    const target = this._resolve(objectKey);
    try {
      const stat = await fs.stat(target);
      if (!stat.isFile()) throw storageError("STORAGE_NOT_FOUND", "Storage object was not found.");
      return { ok: true, key: objectKey, size: stat.size, modifiedAt: stat.mtime };
    } catch (error) {
      if (error && error.code === "ENOENT") throw storageError("STORAGE_NOT_FOUND", "Storage object was not found.");
      if (error && error.code && error.code.startsWith("STORAGE_")) throw error;
      throw storageError("STORAGE_METADATA_FAILED", "Unable to read storage metadata", driverCode(error));
    }
  }

  async listKeys() {
    const keys = [];
    async function walk(directory, prefix) {
      let entries;
      try { entries = await fs.readdir(directory, { withFileTypes: true }); }
      catch (error) {
        if (error && error.code === "ENOENT") return;
        throw storageError("STORAGE_LIST_FAILED", "Unable to list storage objects", driverCode(error));
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) await walk(path.join(directory, entry.name), `${prefix}${entry.name}/`);
        else if (entry.isFile()) keys.push(`${prefix}${entry.name}`);
      }
    }
    await walk(this.rootDirectory, "");
    return keys.sort();
  }
}

class S3CompatibleStorageProvider {
  constructor(client, bucket) {
    if (!isS3Client(client)) {
      throw storageError("STORAGE_CLIENT_INVALID", "S3-compatible storage requires a client object with putObject, getObject, deleteObject and headObject methods.");
    }
    if (typeof bucket !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,61}[A-Za-z0-9]$/.test(bucket)) {
      throw storageError("STORAGE_BUCKET_INVALID", "STORAGE_BUCKET must be a valid bucket name (3-63 characters).");
    }
    this.client = client;
    this.bucket = bucket;
    this.kind = "s3-compatible";
  }

  async healthCheck() {
    try {
      if (typeof this.client.headBucket === "function") {
        await this.client.headBucket({ Bucket: this.bucket });
      } else if (typeof this.client.listObjectsV2 === "function") {
        await this.client.listObjectsV2({ Bucket: this.bucket, MaxKeys: 1 });
      } else {
        return {
          ok: false,
          provider: "s3-compatible",
          error: "S3-compatible client cannot verify connectivity",
          code: "STORAGE_HEALTH_UNSUPPORTED",
        };
      }
      return { ok: true, provider: "s3-compatible" };
    } catch (error) {
      return { ok: false, provider: "s3-compatible", error: "S3-compatible storage is unavailable", code: "STORAGE_UNAVAILABLE" };
    }
  }

  async put(objectKey, buffer, metadata = {}) {
    validateObjectKey(objectKey);
    if (!Buffer.isBuffer(buffer)) throw storageError("STORAGE_INVALID_BODY", "Storage put requires a Buffer body.");
    try {
      await this.client.putObject({ Bucket: this.bucket, Key: objectKey, Body: buffer, Metadata: metadata });
      return { ok: true, key: objectKey, size: buffer.length, metadata };
    } catch (error) {
      throw storageError("STORAGE_PUT_FAILED", "Unable to write storage object", driverCode(error));
    }
  }

  async get(objectKey) {
    validateObjectKey(objectKey);
    try {
      const response = await this.client.getObject({ Bucket: this.bucket, Key: objectKey });
      const buffer = await bodyToBuffer(response && response.Body);
      return { ok: true, key: objectKey, buffer };
    } catch (error) {
      if (isNotFoundError(error)) throw storageError("STORAGE_NOT_FOUND", "Storage object was not found.");
      if (error && error.code && error.code.startsWith("STORAGE_")) throw error;
      throw storageError("STORAGE_GET_FAILED", "Unable to read storage object", driverCode(error));
    }
  }

  async delete(objectKey) {
    validateObjectKey(objectKey);
    try {
      await this.client.deleteObject({ Bucket: this.bucket, Key: objectKey });
      return { ok: true, key: objectKey, deleted: true };
    } catch (error) {
      if (isNotFoundError(error)) return { ok: true, key: objectKey, deleted: false };
      throw storageError("STORAGE_DELETE_FAILED", "Unable to delete storage object", driverCode(error));
    }
  }

  async exists(objectKey) {
    validateObjectKey(objectKey);
    try {
      await this.client.headObject({ Bucket: this.bucket, Key: objectKey });
      return { ok: true, key: objectKey, exists: true };
    } catch (error) {
      if (isNotFoundError(error)) return { ok: true, key: objectKey, exists: false };
      throw storageError("STORAGE_EXISTS_FAILED", "Unable to inspect storage object", driverCode(error));
    }
  }

  async getMetadata(objectKey) {
    validateObjectKey(objectKey);
    try {
      const response = await this.client.headObject({ Bucket: this.bucket, Key: objectKey });
      return {
        ok: true,
        key: objectKey,
        size: Number(response && response.ContentLength) || 0,
        modifiedAt: response && response.LastModified,
        metadata: (response && response.Metadata) || {},
      };
    } catch (error) {
      if (isNotFoundError(error)) throw storageError("STORAGE_NOT_FOUND", "Storage object was not found.");
      throw storageError("STORAGE_METADATA_FAILED", "Unable to read storage metadata", driverCode(error));
    }
  }

  async listKeys() {
    if (typeof this.client.listObjectsV2 !== "function") {
      throw storageError("STORAGE_LIST_UNSUPPORTED", "The configured S3-compatible client does not support listObjectsV2.");
    }
    const keys = [];
    let continuationToken;
    try {
      for (let page = 0; page < 1000; page += 1) {
        const response = await this.client.listObjectsV2({
          Bucket: this.bucket,
          MaxKeys: 1000,
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        });
        for (const entry of (response && response.Contents) || []) {
          if (entry && typeof entry.Key === "string") keys.push(entry.Key);
        }
        if (!response || !response.IsTruncated || !response.NextContinuationToken) break;
        continuationToken = response.NextContinuationToken;
      }
    } catch (error) {
      if (error && error.code && String(error.code).startsWith("STORAGE_")) throw error;
      throw storageError("STORAGE_LIST_FAILED", "Unable to list storage objects", driverCode(error));
    }
    return keys.sort();
  }
}

function readS3Configuration(env = process.env, provider = "s3") {
  const bucket = String(env.STORAGE_BUCKET || "").trim();
  if (!bucket) throw storageError("STORAGE_BUCKET_REQUIRED", "STORAGE_BUCKET is required for S3-compatible storage.");
  const endpoint = String(env.STORAGE_S3_ENDPOINT || env.S3_ENDPOINT || "").trim();
  const region = String(env.STORAGE_S3_REGION || env.S3_REGION || "us-east-1").trim();
  const accessKeyId = String(env.STORAGE_S3_ACCESS_KEY_ID || env.S3_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(env.STORAGE_S3_SECRET_ACCESS_KEY || env.S3_SECRET_ACCESS_KEY || "").trim();
  const forcePathStyle = String(env.STORAGE_S3_FORCE_PATH_STYLE || env.S3_FORCE_PATH_STYLE || "true").toLowerCase() !== "false";
  const production = String(env.DEPLOYMENT_ENV || env.NODE_ENV || "development").toLowerCase() === "production";
  return { provider, bucket, endpoint, region, accessKeyId, secretAccessKey, forcePathStyle, production };
}

function createS3ClientFromSdk(config) {
  if (!config.endpoint || !config.accessKeyId || !config.secretAccessKey) {
    throw storageError(
      "STORAGE_CONFIG_INVALID",
      "S3-compatible storage requires STORAGE_S3_ENDPOINT, STORAGE_S3_ACCESS_KEY_ID and STORAGE_S3_SECRET_ACCESS_KEY."
    );
  }
  let endpointUrl;
  try { endpointUrl = new URL(config.endpoint); } catch {
    throw storageError("STORAGE_CONFIG_INVALID", "STORAGE_S3_ENDPOINT must be a valid URL.");
  }
  if (!["https:", "http:"].includes(endpointUrl.protocol)) {
    throw storageError("STORAGE_CONFIG_INVALID", "STORAGE_S3_ENDPOINT must use https (or http only outside production).");
  }
  if (config.production && endpointUrl.protocol !== "https:") {
    throw storageError("STORAGE_CONFIG_INVALID", "STORAGE_S3_ENDPOINT must use HTTPS in production.");
  }
  let sdk;
  try {
    sdk = require("@aws-sdk/client-s3");
  } catch (error) {
    throw storageError(
      "STORAGE_SDK_UNAVAILABLE",
      "S3-compatible storage requires @aws-sdk/client-s3, which is not installed. Install it only with explicit approval."
    );
  }
  const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand, HeadBucketCommand, ListObjectsV2Command } = sdk;
  if (typeof S3Client !== "function") throw storageError("STORAGE_SDK_INVALID", "The installed S3 SDK does not export S3Client.");
  const sdkClient = new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: config.forcePathStyle,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
  });
  return {
    putObject: (input) => sdkClient.send(new PutObjectCommand(input)),
    getObject: (input) => sdkClient.send(new GetObjectCommand(input)),
    deleteObject: (input) => sdkClient.send(new DeleteObjectCommand(input)),
    headObject: (input) => sdkClient.send(new HeadObjectCommand(input)),
    headBucket: (input) => sdkClient.send(new HeadBucketCommand(input)),
    listObjectsV2: (input) => sdkClient.send(new ListObjectsV2Command(input)),
  };
}

function createStorageProvider(env = process.env, options = {}) {
  const deploymentEnv = String(env.DEPLOYMENT_ENV || env.NODE_ENV || "development").toLowerCase();
  const isProduction = deploymentEnv === "production";
  const provider = String(env.STORAGE_PROVIDER || "local").trim().toLowerCase();
  if (!provider) throw storageError("STORAGE_PROVIDER_REQUIRED", "STORAGE_PROVIDER must be local, s3 or supabase.");
  if (provider === "local") {
    const root = String(
      env.STORAGE_LOCAL_ROOT ||
      env.UPLOAD_DIR ||
      (isProduction ? "" : path.join(os.homedir(), ".farmer-store", "uploads"))
    ).trim();
    if (!root) throw storageError("STORAGE_LOCAL_ROOT_REQUIRED", "STORAGE_LOCAL_ROOT or UPLOAD_DIR is required for local storage.");
    if (isProduction && !path.isAbsolute(root)) {
      throw storageError("STORAGE_LOCAL_ROOT_INVALID", "STORAGE_LOCAL_ROOT must be an absolute path in production.");
    }
    return new LocalStorageProvider(root);
  }
  if (provider === "s3" || provider === "supabase") {
    const bucket = String(env.STORAGE_BUCKET || "").trim();
    if (!bucket) throw storageError("STORAGE_BUCKET_REQUIRED", "STORAGE_BUCKET is required for S3-compatible storage.");
    let client = options.client;
    if (!client && env.STORAGE_CLIENT && typeof env.STORAGE_CLIENT === "object") client = env.STORAGE_CLIENT;
    if (!client && env.STORAGE_CLIENT !== undefined && env.STORAGE_CLIENT !== "" && typeof env.STORAGE_CLIENT === "string") {
      throw storageError("STORAGE_CLIENT_INVALID", "STORAGE_CLIENT must not be a string; configure S3-compatible credentials and endpoint instead.");
    }
    if (!client && typeof options.clientFactory === "function") {
      client = options.clientFactory(readS3Configuration(env, provider));
    }
    if (!client) {
      const config = readS3Configuration(env, provider);
      client = createS3ClientFromSdk(config);
    }
    return new S3CompatibleStorageProvider(client, bucket);
  }
  throw storageError("STORAGE_PROVIDER_UNSUPPORTED", `Unsupported storage provider: ${provider}`);
}

module.exports = {
  LocalStorageProvider,
  S3CompatibleStorageProvider,
  createStorageProvider,
  readS3Configuration,
  validateObjectKey,
  storageError,
};
