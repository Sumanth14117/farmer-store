"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { LICENSES, canonicalLicenseUrl } = require("./m13-image-acquisition");

const productsPath = path.join(__dirname, "m13-products.json");
const manifestPath = path.join(__dirname, "m13-image-manifest.json");
const imageDirectory = path.resolve(__dirname, "..", "data", "m13-demo", "acquired");
const dataDirectory = path.resolve(__dirname, "..", "data", "m13-demo");
const reportDirectory = path.resolve(__dirname, "..", "..", "docs");
const COLUMNS = 8;
const TILE_WIDTH = 250;
const TILE_HEIGHT = 230;

function escapeXml(value) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&apos;",
  })[character]);
}

function hash(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function validLicense(item) {
  const license = item.license.toLowerCase();
  const version = item.licenseVersion;
  const label = license === "by" ? `cc by ${version}`
    : license === "by-sa" ? `cc by-sa ${version}`
      : license === "cc0" ? `cc0 ${version}`
        : license === "pdm" ? `public domain mark ${version}`
          : "";
  const normalized = LICENSES.get(label);
  return Boolean(normalized && item.licenseUrl === item.verifiedSourceLicenseUrl
    && canonicalLicenseUrl(item.licenseUrl) === canonicalLicenseUrl(item.originalMetadata?.commons?.imageInfo?.extmetadata?.LicenseUrl?.value)
    && item.creator && item.sourceUrl && item.originalImageUrl && item.attributionText);
}

async function createContactSheet({ partialReview = false } = {}) {
  const [products, manifest] = await Promise.all([
    fs.readFile(productsPath, "utf8").then(JSON.parse),
    fs.readFile(manifestPath, "utf8").then(JSON.parse),
  ]);
  if (products.length !== 80 || (!partialReview && manifest.items.length !== products.length)) {
    throw new Error("Contact sheet requires exactly 80 acquired catalogue images");
  }
  const byKey = new Map(manifest.items.map((item) => [item.productKey, item]));
  const productsToRender = partialReview ? products.filter((product) => byKey.has(product.productKey)) : products;
  if (!productsToRender.length) throw new Error("No acquired images are available for visual review");
  const seenAssets = new Set();
  const seenHashes = new Set();
  const composites = [];

  for (const product of productsToRender) {
    const item = byKey.get(product.productKey);
    if (!item || item.downloadStatus !== "downloaded-and-verified" || !validLicense(item)
      || !/^[a-z0-9-]+\.webp$/.test(item.localFileName)
      || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      throw new Error(`Missing verified image for ${product.productKey}`);
    }
    const asset = `${item.provider}:${item.providerAssetId}`;
    if (seenAssets.has(asset) || seenHashes.has(item.sha256)) {
      throw new Error(`Duplicate image asset found for ${product.productKey}`);
    }
    const filePath = path.join(imageDirectory, item.localFileName);
    const relative = path.relative(imageDirectory, filePath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Unsafe image path in manifest");
    const bytes = await fs.readFile(filePath);
    if (hash(bytes) !== item.sha256) throw new Error(`Image hash mismatch for ${product.productKey}`);
    const image = await sharp(bytes, { failOn: "error" }).metadata();
    if (image.format !== "webp" || image.width < 300 || image.height < 200) {
      throw new Error(`Unsupported or undersized image for ${product.productKey}`);
    }
    seenAssets.add(asset);
    seenHashes.add(item.sha256);
    const imageTile = await sharp(bytes)
      .resize(TILE_WIDTH - 16, 170, { fit: "contain", background: "#ffffff" })
      .png()
      .toBuffer();
    const label = Buffer.from(`<svg width="${TILE_WIDTH}" height="${TILE_HEIGHT}">
      <rect x="0" y="178" width="100%" height="52" fill="#ffffff"/>
      <text x="10" y="194" font-family="Arial, sans-serif" font-size="15" font-weight="600" fill="#202124">${escapeXml(product.name)}</text>
      <text x="10" y="216" font-family="Arial, sans-serif" font-size="11" fill="#5f6368">${escapeXml(product.categoryName)}</text>
    </svg>`);
    const index = seenAssets.size - 1;
    const left = (index % COLUMNS) * TILE_WIDTH;
    const top = Math.floor(index / COLUMNS) * TILE_HEIGHT;
    composites.push({ input: imageTile, left: left + 8, top });
    composites.push({ input: label, left, top });
  }

  const count = productsToRender.length;
  const rows = Math.ceil(count / COLUMNS);
  const outputPath = partialReview
    ? path.join(dataDirectory, `m13-review-${crypto.randomUUID()}.jpg`)
    : path.join(reportDirectory, "M13_CATALOGUE_CONTACT_SHEET.jpg");
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.${crypto.randomUUID()}.tmp.jpg`;
  await sharp({
    create: {
      width: COLUMNS * TILE_WIDTH,
      height: rows * TILE_HEIGHT,
      channels: 3,
      background: "#f4f5f7",
    },
  }).composite(composites).jpeg({ quality: 88, mozjpeg: true }).toFile(temporaryPath);
  try {
    // The contact sheet is a generated report, so refreshing an earlier sheet
    // is expected. Write to a temporary name first and replace atomically.
    await fs.rename(temporaryPath, outputPath);
  } finally {
    await fs.unlink(temporaryPath).catch(() => {});
  }
  return { outputPath, products: count };
}

if (require.main === module) {
  const partialReview = process.argv.includes("--partial-review");
  createContactSheet({ partialReview })
    .then(({ outputPath: file, products }) => console.log(`Created ${file} with ${products} verified product images`))
    .catch((error) => {
      console.error(`Contact sheet creation failed: ${error.message}`);
      process.exitCode = 1;
    });
}

module.exports = { createContactSheet };
