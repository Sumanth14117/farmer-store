"use strict";

// Imports the hand-reviewed Wikimedia Commons photographs selected for the M13
// demo catalogue. Every candidate is re-fetched from the Commons API, its
// licence and creator metadata are verified again, and the normalized local
// WebP is checked for size, dimensions and duplicate content before it is
// appended to the shared image manifest. The script is idempotent: products
// already present in the manifest are skipped unless explicitly replaced.

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const imageStorage = require("../productImageStorage");
const { commonsMetadata, safeFetch, verifyCommonsImageInfo } = require("./m13-image-acquisition");
const { differenceHash, hashDistance } = require("./acquire-m13-images");

const cataloguePath = path.join(__dirname, "m13-products.json");
const picksPath = path.join(__dirname, "m13-image-picks.json");
const manifestPath = path.join(__dirname, "m13-image-manifest.json");
const DATA_ROOT = path.resolve(__dirname, "..", "data", "m13-demo");
const MIN_WIDTH = 300;
const MIN_HEIGHT = 200;
const REQUIRED_COUNT = 80;

function parseArgs(argv) {
  const args = { replace: new Set(), only: null };
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === "--output") {
      if (!argv[index + 1]) throw new Error("--output requires an absolute image directory");
      args.output = argv[++index];
    } else if (name === "--replace") {
      if (!argv[index + 1]) throw new Error("--replace requires a comma-separated product key list");
      for (const key of argv[++index].split(",").map((value) => value.trim()).filter(Boolean)) args.replace.add(key);
    } else if (name === "--only") {
      if (!argv[index + 1]) throw new Error("--only requires a comma-separated product key list");
      args.only = new Set(argv[++index].split(",").map((value) => value.trim()).filter(Boolean));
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

async function importPick(product, pageId, outputDir, manifest, reviewedEntries) {
  const page = await commonsMetadata({ pageId });
  const imageInfo = page?.imageinfo?.[0];
  const verified = verifyCommonsImageInfo({ ...imageInfo, title: page?.title });
  if (!verified) throw new Error(`Commons file ${pageId} does not have complete accepted licence metadata`);
  const assetId = `wikimedia-commons:${page.pageid}`;
  const identity = (entry) => `${entry.provider}:${entry.providerAssetId}`;
  // A rejected candidate may be restored for the same product, but an asset or
  // exact image may never be shared by two different catalogue products.
  if (reviewedEntries.some((entry) => identity(entry) === assetId && entry.productKey !== product.productKey)) {
    throw new Error(`Commons page ${pageId} is already used by another product`);
  }
  let download;
  try {
    download = await safeFetch(verified.downloadUrl);
  } catch (error) {
    // upload.wikimedia.org throttles bursts of anonymous requests even for
    // standard thumbnail sizes. Commons exposes the same licensed thumbnail
    // through its own thumb.php endpoint, which is also allow-listed.
    if (error.status !== 429) throw error;
    const fileName = String(page.title || verified.title).replace(/^File:/, "");
    const fallbackUrl = `https://commons.wikimedia.org/w/thumb.php?f=${encodeURIComponent(fileName)}&w=1280`;
    download = await safeFetch(fallbackUrl);
  }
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
  if (reviewedEntries.some((entry) => entry.sha256 === imageHash && entry.productKey !== product.productKey)) {
    throw new Error("Duplicate image bytes found");
  }
  const perceptualHash = await differenceHash(webp.data);
  if (reviewedEntries.some((entry) => entry.perceptualHash && entry.productKey !== product.productKey
    && hashDistance(entry.perceptualHash, perceptualHash) <= 4)) {
    throw new Error("Near-duplicate image candidate found");
  }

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

  const record = {
    productKey: product.productKey,
    provider: "wikimedia-commons",
    providerAssetId: String(page.pageid),
    sourceUrl: verified.sourceUrl,
    originalImageUrl: verified.originalImageUrl,
    downloadUrl: download.url || verified.downloadUrl,
    title: verified.title,
    creator: verified.creator.creator,
    creatorUrl: verified.creator.creatorUrl,
    license: verified.license.license,
    licenseVersion: verified.license.version,
    licenseUrl: verified.license.url,
    attributionText: verified.attributionText,
    verifiedSourceLicenseUrl: verified.license.url,
    originalMetadata: {
      openverse: null,
      commons: { pageId: String(page.pageid), title: page.title, imageInfo },
    },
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
  reviewedEntries.push(record);
  await writeManifest(manifest);
  return record;
}

async function curateImages({ outputDir, replace, only }) {
  const products = JSON.parse(await fs.readFile(cataloguePath, "utf8"));
  const picks = JSON.parse(await fs.readFile(picksPath, "utf8"));
  if (!Array.isArray(products) || products.length !== REQUIRED_COUNT) throw new Error(`Catalogue must contain exactly ${REQUIRED_COUNT} products`);
  await fs.mkdir(outputDir, { recursive: true });
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  if (manifest.generator !== "Farmer Store M13 image acquisition" || manifest.schemaVersion !== 1) {
    throw new Error("Existing M13 image manifest was not generated by this importer; refusing to overwrite it");
  }
  manifest.rejectedItems = manifest.rejectedItems || [];
  const byKey = new Map(manifest.items.map((item) => [item.productKey, item]));
  const reviewedEntries = [...manifest.items, ...manifest.rejectedItems];

  for (const product of products) {
    if (only && !only.has(product.productKey)) continue;
    if (byKey.has(product.productKey) && !replace.has(product.productKey)) continue;
    if (!picks[product.productKey]) throw new Error(`No curated Commons page ID for ${product.productKey}`);
    if (byKey.has(product.productKey)) {
      const previous = byKey.get(product.productKey);
      manifest.items = manifest.items.filter((item) => item.productKey !== product.productKey);
      manifest.rejectedItems.push({
        ...previous,
        reviewStatus: "rejected",
        reviewReason: "Visual review: photograph did not show the product clearly enough for the storefront; replaced with a curated close-up.",
        reviewedAt: new Date().toISOString(),
      });
      byKey.delete(product.productKey);
      await writeManifest(manifest);
      console.log(`[curate] archived previous ${product.productKey} image for replacement`);
    }
    const record = await importPick(product, picks[product.productKey], outputDir, manifest, reviewedEntries);
    byKey.set(product.productKey, record);
    console.log(`[curate] ${manifest.items.length}/${REQUIRED_COUNT} ${product.name} — commons ${record.providerAssetId} — ${record.license.toUpperCase()} ${record.licenseVersion}`);
  }

  if (manifest.items.length !== REQUIRED_COUNT) {
    const missing = products.filter((product) => !byKey.has(product.productKey)).map((product) => product.productKey);
    throw new Error(`Only ${manifest.items.length}/${REQUIRED_COUNT} images are present. Missing: ${missing.join(", ")}`);
  }
  return manifest;
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    curateImages({ outputDir: args.output, replace: args.replace, only: args.only }).catch((error) => {
      console.error(error.stack || error.message);
      process.exitCode = 1;
    });
  } catch (error) {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  }
}

module.exports = { curateImages, parseArgs };
