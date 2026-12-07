"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const imageStorage = require("../productImageStorage");
const { findLicensedCandidate, safeFetch } = require("./m13-image-acquisition");

const cataloguePath = path.join(__dirname, "m13-products.json");
const manifestPath = path.join(__dirname, "m13-image-manifest.json");
const DATA_ROOT = path.resolve(__dirname, "..", "data", "m13-demo");
const MIN_WIDTH = 300;
const MIN_HEIGHT = 200;
const REQUIRED_COUNT = 80;

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === "--output") {
      if (!argv[index + 1]) throw new Error("--output requires an absolute image directory");
      args.output = argv[++index];
    } else throw new Error(`Unsupported argument: ${name}`);
  }
  if (!args.output || !path.isAbsolute(args.output)) throw new Error("Provide --output with an absolute M13 workspace image directory");
  args.output = path.resolve(args.output);
  const relative = path.relative(DATA_ROOT, args.output);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Image output must be a dedicated directory beneath ${DATA_ROOT}`);
  }
  return args;
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function differenceHash(buffer) {
  const { data } = await sharp(buffer).resize(9, 8, { fit: "fill" }).greyscale().raw().toBuffer({ resolveWithObject: true });
  let value = 0n;
  for (let y = 0; y < 8; y += 1) for (let x = 0; x < 8; x += 1) {
    value = (value << 1n) | (data[y * 9 + x] > data[y * 9 + x + 1] ? 1n : 0n);
  }
  return value.toString(16).padStart(16, "0");
}

function hashDistance(left, right) {
  let value = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
  let count = 0;
  while (value) {
    count += Number(value & 1n);
    value >>= 1n;
  }
  return count;
}

function validateCatalogue(products) {
  if (!Array.isArray(products) || products.length !== REQUIRED_COUNT) {
    throw new Error(`Catalogue must contain exactly ${REQUIRED_COUNT} products`);
  }
  const keys = new Set();
  const names = new Set();
  for (const product of products) {
    if (!product || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(product.productKey)
      || typeof product.name !== "string" || !product.name.trim()
      || typeof product.categoryName !== "string" || typeof product.description !== "string"
      || !Number.isFinite(product.price) || product.price <= 0
      || typeof product.unit !== "string" || !product.unit.trim()
      || !product.attributes || Array.isArray(product.attributes) || typeof product.attributes !== "object"
      || typeof product.imageSearchTerms !== "string" || product.imageSearchTerms.trim().length < 3
      || typeof product.preferredVisualDescription !== "string" || product.preferredVisualDescription.trim().length < 10) {
      throw new Error("Catalogue contains an invalid product record");
    }
    const normalizedName = product.name.normalize("NFKC").trim().toLowerCase();
    if (keys.has(product.productKey) || names.has(normalizedName)) throw new Error("Catalogue product keys and names must be unique");
    keys.add(product.productKey);
    names.add(normalizedName);
  }
}

async function acquireCandidate(product, usedAssetIds, hashes, perceptualHashes) {
  const rejected = new Set(usedAssetIds);
  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let candidate;
    try {
      candidate = await findLicensedCandidate(product, { usedAssetIds: rejected });
      rejected.add(`${candidate.provider}:${candidate.providerAssetId}`);
      const download = await safeFetch(candidate.downloadUrl);
      const declaredType = download.contentType.split(";")[0].trim().toLowerCase();
      const detectedType = imageStorage.detectImage(download.buffer);
      if (!detectedType || (declaredType.startsWith("image/") && detectedType !== declaredType)) {
        throw new Error("Downloaded image signature/type mismatch");
      }
      const normalized = await imageStorage.normaliseImage(download.buffer, detectedType);
      const webp = await sharp(normalized.buffer, { failOn: "error", limitInputPixels: imageStorage.MAX_INPUT_PIXELS })
        .webp({ quality: 82, effort: 4 }).toBuffer({ resolveWithObject: true });
      if (webp.info.width < MIN_WIDTH || webp.info.height < MIN_HEIGHT) throw new Error("Image dimensions below minimum");
      if (webp.data.length > imageStorage.MAX_IMAGE_BYTES) throw new Error("Normalized image exceeds size limit");
      const imageHash = sha256(webp.data);
      if (hashes.has(imageHash)) throw new Error("Duplicate image bytes found");
      const perceptualHash = await differenceHash(webp.data);
      if (perceptualHashes.some((value) => hashDistance(value, perceptualHash) <= 4)) {
        throw new Error("Near-duplicate image candidate found");
      }
      return { candidate, webp, imageHash, perceptualHash };
    } catch (error) {
      lastError = error;
      if (error.code === "NO_VERIFIED_IMAGE" || error instanceof AggregateError
        || error.retryable || error.status === 429 || error.status >= 500) break;
    }
  }
  throw lastError || new Error("No suitable image candidate found");
}

async function writeManifest(manifest) {
  const temporary = `${manifestPath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  try {
    await fs.rename(temporary, manifestPath);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

async function acquireImages({ outputDir }) {
  const products = JSON.parse(await fs.readFile(cataloguePath, "utf8"));
  validateCatalogue(products);
  await fs.mkdir(outputDir, { recursive: true });
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    if (manifest.generator !== "Farmer Store M13 image acquisition" || manifest.schemaVersion !== 1) {
      throw new Error("Existing M13 image manifest was not generated by this importer; refusing to overwrite it");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    manifest = { generator: "Farmer Store M13 image acquisition", schemaVersion: 1, items: [] };
  }
  const activeItems = manifest.items || [];
  const rejectedItems = manifest.rejectedItems || [];
  const byKey = new Map(activeItems.map((item) => [item.productKey, item]));
  const assetIdentity = (item) => `${item.provider}:${item.providerAssetId}`;
  const reviewedItems = [...activeItems, ...rejectedItems];
  const usedAssetIds = new Set(reviewedItems.map(assetIdentity));
  const hashes = new Set(reviewedItems.map((item) => item.sha256).filter(Boolean));
  const perceptualHashes = reviewedItems.map((item) => item.perceptualHash).filter(Boolean);
  const failures = [];

  for (const product of products) {
    if (byKey.has(product.productKey)) {
      const existing = byKey.get(product.productKey);
      const existingPath = path.resolve(outputDir, existing.localFileName || "");
      if (path.dirname(existingPath) !== path.resolve(outputDir)) throw new Error(`Unsafe existing image path for ${product.productKey}`);
      const bytes = await fs.readFile(existingPath);
      if (sha256(bytes) !== existing.sha256) throw new Error(`Existing image hash mismatch for ${product.productKey}`);
      continue;
    }
    let acquired;
    try {
      acquired = await acquireCandidate(product, usedAssetIds, hashes, perceptualHashes);
    } catch (error) {
      const reason = error instanceof AggregateError
        ? error.errors.map((entry) => entry.message).join("; ")
        : error.message;
      failures.push(`${product.productKey}: ${reason}`);
      console.warn(`[images] Unable to source ${product.name}; continuing: ${reason}`);
      continue;
    }
    const { candidate, webp, imageHash, perceptualHash } = acquired;
    const canonicalName = `${product.productKey}.webp`;
    const alternateName = `${product.productKey}-${imageHash.slice(0, 16)}.webp`;
    let localFileName = canonicalName;
    let target = path.join(outputDir, localFileName);
    try {
      await fs.writeFile(target, webp.data, { flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      localFileName = alternateName;
      target = path.join(outputDir, localFileName);
      try {
        await fs.writeFile(target, webp.data, { flag: "wx" });
      } catch (alternateError) {
        if (alternateError.code !== "EEXIST") throw alternateError;
        const existingBytes = await fs.readFile(target);
        if (sha256(existingBytes) !== imageHash) throw new Error(`Refusing to overwrite an unrelated file for ${product.productKey}`);
      }
    }
    const sourceMetadata = {
      openverse: candidate.openverse || null,
      commons: {
        pageId: candidate.commons.pageId,
        title: candidate.commons.title,
        imageInfo: candidate.commons.imageInfo,
      },
    };
    const record = {
      productKey: product.productKey,
      provider: candidate.provider,
      providerAssetId: candidate.providerAssetId,
      sourceUrl: candidate.sourceUrl,
      originalImageUrl: candidate.originalImageUrl,
      downloadUrl: candidate.downloadUrl,
      title: candidate.title,
      creator: candidate.creator.creator,
      creatorUrl: candidate.creator.creatorUrl,
      license: candidate.license.license,
      licenseVersion: candidate.license.version,
      licenseUrl: candidate.license.url,
      attributionText: candidate.attributionText,
      verifiedSourceLicenseUrl: candidate.license.url,
      originalMetadata: sourceMetadata,
      downloadStatus: "downloaded-and-verified",
      localFileName,
      localStorageKey: null,
      fileSize: webp.data.length,
      width: webp.info.width,
      height: webp.info.height,
      sha256: imageHash,
      perceptualHash,
      importedAt: new Date().toISOString(),
    };
    manifest.items.push(record);
    byKey.set(product.productKey, record);
    usedAssetIds.add(assetIdentity(record));
    hashes.add(imageHash);
    perceptualHashes.push(perceptualHash);
    await writeManifest(manifest);
    console.log(`[images] ${manifest.items.length}/${REQUIRED_COUNT} ${product.name} — ${candidate.provider} — ${candidate.license.shortName}`);
  }
  if (manifest.items.length !== REQUIRED_COUNT) {
    const missing = products.filter((product) => !byKey.has(product.productKey)).map((product) => product.productKey);
    const reasons = failures.length ? ` Reasons: ${failures.join(" | ")}` : "";
    throw new Error(`Only ${manifest.items.length}/${REQUIRED_COUNT} verified images are present. Missing: ${missing.join(", ")}.${reasons}`);
  }
  return manifest;
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    acquireImages({ outputDir: args.output }).catch((error) => {
      console.error(error.stack || error.message);
      process.exitCode = 1;
    });
  } catch (error) {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  }
}

module.exports = { acquireImages, differenceHash, hashDistance, parseArgs, validateCatalogue };
