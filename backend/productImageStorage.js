const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const sharp = require("sharp");
const { get } = require("./sqlite");
const { createStorageProvider } = require("./storageAdapter");

let storageProviderOverride = null;
let cachedStorageProvider = null;
let cachedStorageFingerprint = null;

function storageFingerprint(env) {
  return JSON.stringify([
    env.STORAGE_PROVIDER || "", env.STORAGE_LOCAL_ROOT || "", env.UPLOAD_DIR || "",
    env.STORAGE_BUCKET || "", env.STORAGE_S3_ENDPOINT || env.S3_ENDPOINT || "",
    env.STORAGE_S3_REGION || env.S3_REGION || "", env.STORAGE_S3_ACCESS_KEY_ID || env.S3_ACCESS_KEY_ID || "",
    env.STORAGE_S3_SECRET_ACCESS_KEY || env.S3_SECRET_ACCESS_KEY || "",
    env.STORAGE_S3_FORCE_PATH_STYLE || env.S3_FORCE_PATH_STYLE || "",
    env.S3_CLIENT ? "injected" : "", env.DEPLOYMENT_ENV || env.NODE_ENV || "",
  ]);
}

function getStorageProvider(env = process.env) {
  if (storageProviderOverride) return storageProviderOverride;
  const fingerprint = storageFingerprint(env);
  if (!cachedStorageProvider || cachedStorageFingerprint !== fingerprint) {
    cachedStorageProvider = createStorageProvider(env);
    cachedStorageFingerprint = fingerprint;
  }
  return cachedStorageProvider;
}

function setStorageProvider(provider) {
  storageProviderOverride = provider || null;
}

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_INPUT_PIXELS = 40 * 1000 * 1000;
const DEFAULT_MIN_FREE_BYTES = 50 * 1024 * 1024;
const IMAGE_TYPES = new Map([["jpeg", "image/jpeg"], ["png", "image/png"], ["webp", "image/webp"]]);
// Fail closed in production: uploads must live on persistent, absolute storage.
const _deploymentEnv = (process.env.DEPLOYMENT_ENV || process.env.NODE_ENV || "development").toLowerCase();
if (_deploymentEnv === "production") {
  const _storageProvider = String(process.env.STORAGE_PROVIDER || "local").trim().toLowerCase();
  if (_storageProvider === "local") {
    const _uploadDir = process.env.STORAGE_LOCAL_ROOT || process.env.UPLOAD_DIR || "";
    if (!_uploadDir || !path.isAbsolute(_uploadDir)) {
      throw new Error("Startup blocked: UPLOAD_DIR must be an absolute path to persistent storage in production.");
    }
  }
}
function storageDirectory() {
  return path.resolve(process.env.UPLOAD_DIR || path.join(os.homedir(), ".farmer-store", "uploads"));
}
function detectImage(buffer) {
  if (buffer.length >= 12 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer.at(-2) === 0xff && buffer.at(-1) === 0xd9) {
    let cursor=2,hasFrame=false,valid=true;
    while(cursor<buffer.length-2){if(buffer[cursor++]!==0xff){valid=false;break;}while(cursor<buffer.length&&buffer[cursor]===0xff)cursor++;const marker=buffer[cursor++];if(marker===0xd9)break;if(marker===0xd8||marker===0x01||(marker>=0xd0&&marker<=0xd7))continue;if(cursor+2>buffer.length){valid=false;break;}const length=buffer.readUInt16BE(cursor);if(length<2||cursor+length>buffer.length){valid=false;break;}if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)){if(length<8||buffer.readUInt16BE(cursor+3)===0||buffer.readUInt16BE(cursor+5)===0){valid=false;break;}hasFrame=true;}if(marker===0xda){if(hasFrame&&buffer.at(-2)===0xff&&buffer.at(-1)===0xd9)return IMAGE_TYPES.get("jpeg");valid=false;break;}cursor+=length;}
    if(valid&&hasFrame)return IMAGE_TYPES.get("jpeg");
  }
  if (buffer.length >= 45 && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
    let cursor=8,seenHeader=false;
    while(cursor+12<=buffer.length){const length=buffer.readUInt32BE(cursor);if(length>buffer.length-cursor-12)return null;const type=buffer.toString("ascii",cursor+4,cursor+8);if(!seenHeader&&(type!=="IHDR"||length!==13))return null;if(type==="IHDR")seenHeader=true;if(type==="IEND")return seenHeader&&length===0&&cursor+12===buffer.length?IMAGE_TYPES.get("png"):null;cursor+=12+length;}
  }
  if (buffer.length >= 20 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP" && buffer.readUInt32LE(4) === buffer.length-8) {
    const chunk=buffer.toString("ascii",12,16),length=buffer.readUInt32LE(16);if(["VP8 ","VP8L","VP8X"].includes(chunk)&&length<=buffer.length-20)return IMAGE_TYPES.get("webp");
  }
  return null;
}
function parseMultipartFile(buffer, contentType) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  const markerText = boundary && (boundary[1] || boundary[2]).trim();
  if (!markerText || markerText.length > 70 || /[^\x20-\x7e]/.test(markerText)) return { error: "Expected a multipart image upload" };
  const marker = Buffer.from(`--${markerText}`);
  const parts = [];
  let rightsConfirmed = false;
  let rightsConfirmationSeen = false;
  let cursor = 0;
  while ((cursor = buffer.indexOf(marker, cursor)) !== -1) {
    cursor += marker.length;
    if (buffer.subarray(cursor, cursor + 2).equals(Buffer.from("--"))) break;
    if (buffer.subarray(cursor, cursor + 2).equals(Buffer.from("\r\n"))) cursor += 2;
    const headerEnd = buffer.indexOf(Buffer.from("\r\n\r\n"), cursor);
    if (headerEnd < 0) return { error: "Malformed image upload" };
    const headers = buffer.toString("latin1", cursor, headerEnd);
    const nextBoundary = buffer.indexOf(Buffer.concat([Buffer.from("\r\n"), marker]), headerEnd + 4);
    if (nextBoundary < 0) return { error: "Malformed image upload" };
    const disposition = /content-disposition:\s*form-data;[^\r\n]*/i.exec(headers);
    if (!disposition) return { error: "Malformed image upload" };
    const fieldName = /\bname="([^"]+)"/i.exec(disposition[0])?.[1];
    if (fieldName === "rights_confirmed" && !/filename=/i.test(disposition[0])) {
      if (rightsConfirmationSeen) return { error: "Duplicate image rights confirmation" };
      rightsConfirmationSeen = true;
      const value = buffer.toString("utf8", headerEnd + 4, nextBoundary);
      if (value !== "true") return { error: "Confirm that you have permission to submit this photograph" };
      rightsConfirmed = true;
    } else if (fieldName === "image") {
      if (/filename\*=/i.test(disposition[0])) return { error: "Unsupported image filename" };
      const body = buffer.subarray(headerEnd + 4, nextBoundary);
      if (body.length > MAX_IMAGE_BYTES) return { error: "Image must be 5 MB or smaller" };
      parts.push({ body, headers, filename: /filename="([^"]*)"/i.exec(disposition[0])?.[1] || "image" });
    } else return { error: "Unsupported image upload field" };
    cursor = nextBoundary + 2;
  }
  if (parts.length !== 1) return { error: "Upload exactly one image file" };
  const detected = detectImage(parts[0].body);
  if (!detected) return { error: "Only JPEG, PNG and WebP images are supported" };
  if (!rightsConfirmed) return { error: "Confirm that you have permission to submit this photograph" };
  return { file: { buffer: parts[0].body, mimeType: detected, originalName: path.basename(parts[0].filename).replace(/[\x00-\x1f\x7f]/g, "").slice(0, 180) || "image" }, rightsConfirmed };
}
function readRequest(req, limit = MAX_IMAGE_BYTES + 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];let size = 0,tooLarge=false;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > limit) { tooLarge=true; chunks.length=0; return; }
      if(!tooLarge)chunks.push(chunk);
    });
    req.on("end", () => tooLarge?reject(Object.assign(new Error("too_large"),{code:"TOO_LARGE"})):resolve(Buffer.concat(chunks, size)));
    req.on("error", reject);
  });
}

// Re-encodes the image so EXIF/GPS/IPTC/XMP and other embedded metadata are removed,
// applies the EXIF orientation to the pixels, and bounds decoding work so malformed
// files, decompression bombs and oversized dimensions cannot exhaust the process.
async function normaliseImage(buffer, mimeType) {
  const format = mimeType === "image/jpeg" ? "jpeg" : mimeType === "image/png" ? "png" : "webp";
  try {
    if (detectImage(buffer) !== mimeType) throw Object.assign(new Error("signature"), { code: "INVALID_IMAGE" });
    let pipeline = sharp(buffer, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS, sequentialRead: true }).rotate();
    pipeline = format === "jpeg" ? pipeline.jpeg({ quality: 82, progressive: true })
      : format === "png" ? pipeline.png({ compressionLevel: 9 })
      : pipeline.webp({ quality: 82, effort: 4 });
    const result = await pipeline.toBuffer({ resolveWithObject: true });
    if (result.info.format !== format) throw Object.assign(new Error("format"), { code: "INVALID_IMAGE" });
    if (result.data.length > MAX_IMAGE_BYTES) throw Object.assign(new Error("size"), { code: "TOO_LARGE" });
    if (detectImage(result.data) !== mimeType) throw Object.assign(new Error("output_signature"), { code: "INVALID_IMAGE" });
    return { buffer: result.data, mimeType, size: result.data.length, width: result.info.width, height: result.info.height };
  } catch (error) {
    if (error.code === "TOO_LARGE" || error.code === "INVALID_IMAGE") throw error;
    throw Object.assign(new Error("invalid_image"), { code: "INVALID_IMAGE" });
  }
}

async function ensureFreeSpace(directory, requiredBytes, minFreeBytes = DEFAULT_MIN_FREE_BYTES) {
  let stats;
  try {
    stats = await fs.statfs(directory);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const available = Number(stats.bavail) * Number(stats.bsize);
  if (!Number.isFinite(available)) return;
  if (available - requiredBytes < minFreeBytes) throw Object.assign(new Error("disk_full"), { code: "DISK_FULL" });
}

async function aggregateBytes(db, userId) {
  const row = await get(db,
    "SELECT COALESCE(SUM(im.file_size),0) AS bytes FROM product_images im JOIN products p ON p.id=im.product_id WHERE p.owner_user_id=?",
    [userId]
  );
  return Number(row?.bytes || 0);
}

const MANAGED_IMAGE_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i;

async function writeImage(file, { minFreeBytes = DEFAULT_MIN_FREE_BYTES } = {}) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length < 1 || file.buffer.length > MAX_IMAGE_BYTES) {
    throw Object.assign(new Error("invalid_size"), { code: "TOO_LARGE" });
  }
  const type = detectImage(file.buffer);
  if (!type || type !== file.mimeType) throw Object.assign(new Error("unsupported"), { code: "INVALID_IMAGE" });
  const normalised = await normaliseImage(file.buffer, type);
  const ext = type === "image/jpeg" ? ".jpg" : type === "image/png" ? ".png" : ".webp";
  const key = `${crypto.randomUUID()}${ext}`;
  const provider = getStorageProvider();
  let localPath = null;
  if (provider.kind === "local") {
    const directory = provider.rootDirectory || storageDirectory();
    await fs.mkdir(directory, { recursive: true, mode: 0o750 });
    await ensureFreeSpace(directory, normalised.size, minFreeBytes);
    localPath = path.join(directory, key);
  }
  const stored = await provider.put(key, normalised.buffer, { mimeType: type });
  if (stored && stored.ok === false) {
    throw Object.assign(new Error("storage_unavailable"), { code: "STORAGE_UNAVAILABLE" });
  }
  return { key, path: localPath, mimeType: type, size: normalised.size, width: normalised.width, height: normalised.height };
}

async function removeImage(key) {
  if (typeof key !== "string" || !MANAGED_IMAGE_KEY_PATTERN.test(key)) return false;
  const result = await getStorageProvider().delete(key);
  return result.deleted !== false;
}

async function readImage(key) {
  if (typeof key !== "string" || !MANAGED_IMAGE_KEY_PATTERN.test(key)) return null;
  const mimeType = key.toLowerCase().endsWith(".jpg") ? "image/jpeg" : key.toLowerCase().endsWith(".png") ? "image/png" : "image/webp";
  try {
    const result = await getStorageProvider().get(key);
    if (!result || !Buffer.isBuffer(result.buffer)) return null;
    return { buffer: result.buffer, mimeType };
  } catch (error) {
    if (error && error.code === "STORAGE_NOT_FOUND") return null;
    throw error;
  }
}

async function imagePath(key) {
  if (typeof key !== "string" || !/^[0-9a-f-]{36}\.(jpg|png|webp)$/.test(key)) return null;
  const provider = getStorageProvider();
  if (provider.kind !== "local") return null;
  const directory = provider.rootDirectory || storageDirectory();
  const candidate = path.resolve(directory, key);
  if (path.dirname(candidate) !== path.resolve(directory)) return null;
  try { return (await fs.lstat(candidate)).isFile() ? candidate : null; } catch { return null; }
}

async function keyIsReferenced(db, key) {
  if (typeof key !== "string" || !key) return false;
  const row = await get(db, "SELECT 1 AS found FROM product_images WHERE storage_key=? LIMIT 1", [key]);
  return Boolean(row && row.found);
}

async function removeImageIfUnreferenced(db, key) {
  if (typeof key !== "string" || !MANAGED_IMAGE_KEY_PATTERN.test(key)) return false;
  if (await keyIsReferenced(db, key)) return false;
  return removeImage(key);
}

async function recordStorageCleanupFailure(storageKey, reason, action = "cleanup") {
  const journalPath = String(process.env.STORAGE_RECONCILE_JOURNAL || "").trim();
  if (!journalPath) return false;
  const entry = { timestamp: new Date().toISOString(), storageKey: String(storageKey || ""), action: String(action || "cleanup"), reason: String(reason || "cleanup_failed").slice(0, 120) };
  await fs.appendFile(journalPath, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
  return true;
}

function protectedImageKeys() {
  const manifestPath = path.join(__dirname, "catalogue", "m13-image-manifest.json");
  let raw;
  try { raw = require("node:fs").readFileSync(manifestPath, "utf8"); }
  catch (error) {
    // The production runtime image intentionally excludes catalogue evidence.
    if (error && error.code === "ENOENT") return new Set();
    throw error;
  }
  let manifest;
  try { manifest = JSON.parse(raw); } catch { throw new Error("Protected image manifest is unreadable; refusing orphan cleanup."); }
  const keys = new Set();
  for (const item of [...(manifest.items || []), ...(manifest.rejectedItems || [])]) {
    for (const field of ["localFileName", "storageKey", "localStorageKey"]) {
      if (item && typeof item[field] === "string" && item[field].trim()) keys.add(item[field].trim());
    }
  }
  return keys;
}

async function cleanupOrphanedImages(db) {
  const provider = getStorageProvider();
  if (typeof provider.listKeys !== "function") return 0;
  let keys;
  try { keys = await provider.listKeys(); }
  catch (error) {
    if (error && (error.code === "STORAGE_LIST_UNSUPPORTED" || error.code === "ENOENT")) return 0;
    throw error;
  }
  const protectedKeys = protectedImageKeys();
  let removed = 0;
  for (const key of keys) {
    if (typeof key !== "string" || !MANAGED_IMAGE_KEY_PATTERN.test(key)) continue;
    if (protectedKeys.has(key)) continue;
    if (await keyIsReferenced(db, key)) continue;
    await provider.delete(key);
    removed += 1;
  }
  return removed;
}
module.exports = { MAX_IMAGE_BYTES, MAX_INPUT_PIXELS, MANAGED_IMAGE_KEY_PATTERN, storageDirectory, detectImage, parseMultipartFile, readRequest, normaliseImage, ensureFreeSpace, aggregateBytes, writeImage, removeImage, readImage, imagePath, keyIsReferenced, removeImageIfUnreferenced, cleanupOrphanedImages, recordStorageCleanupFailure, protectedImageKeys, getStorageProvider, setStorageProvider };
