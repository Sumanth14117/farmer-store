"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const sharp = require("sharp");
const importer = require("../catalogue/import-m13-catalogue");
const databaseInitializer = require("../catalogue/init-m13-demo-database");
const products = require("../catalogue/m13-products.json");
const acquisition = require("../catalogue/m13-image-acquisition");

const repoRoot = path.resolve(__dirname, "..", "..");
const dataRoot = path.join(repoRoot, "backend", "data", "m13-demo");
const testRoot = path.join(dataRoot, `test-${crypto.randomUUID()}`);
const sourceImages = path.join(testRoot, "source-images");
const manifestPath = path.join(testRoot, "test-image-manifest.json");
const cataloguePath = path.join(testRoot, "test-products.json");

function runNode(source, args = []) {
  const result = spawnSync(process.execPath, ["-e", source, ...args], { cwd: repoRoot, encoding: "utf8", timeout: 120000 });
  if (result.error) throw result.error;
  return result;
}

function hamming(left, right) {
  let value = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
  let count = 0;
  while (value) { count += Number(value & 1n); value >>= 1n; }
  return count;
}

function fixtureBits(index) {
  let state = (index + 1) * 0x9e3779b1;
  let value = 0n;
  for (let bit = 0; bit < 64; bit += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    value = BigInt.asUintN(64, (value << 1n) | BigInt(state & 1));
  }
  return value.toString(16).padStart(16, "0");
}

async function createFixtureImages() {
  await fs.mkdir(sourceImages, { recursive: true });
  await fs.writeFile(cataloguePath, `${JSON.stringify(products, null, 2)}\n`, { flag: "wx" });
  const items = [];
  const codes = [];
  for (let index = 0; index < products.length; index += 1) {
    let bits = fixtureBits(index + 1);
    let attempt = index + 1;
    while (codes.some((existing) => hamming(existing, bits) <= 4)) bits = fixtureBits(++attempt + 80);
    codes.push(bits);
    const raw = Buffer.alloc(300 * 200);
    for (let y = 0; y < 200; y += 1) {
      const row = Math.min(7, Math.floor(y * 8 / 200));
      let light = 0;
      for (let x = 0; x < 300; x += 1) {
        const col = Math.min(8, Math.floor(x * 9 / 300));
        if (col > 0) {
          const bitIndex = row * 8 + col - 1;
          if (bits[bitIndex >> 2] !== undefined) {
            const nibble = parseInt(bits[15 - (bitIndex >> 2)], 16);
            const bit = (nibble >> (bitIndex % 4)) & 1;
            if (bit) light = light ? 0 : 255;
          }
        }
        raw[y * 300 + x] = light;
      }
    }
    const encoded = await sharp(raw, { raw: { width: 300, height: 200, channels: 1 } }).webp({ lossless: true }).toBuffer();
    const filename = `${products[index].productKey}.webp`;
    await fs.writeFile(path.join(sourceImages, filename), encoded, { flag: "wx" });
    const perceptualHash = await require("../catalogue/acquire-m13-images").differenceHash(encoded);
    items.push({
      productKey: products[index].productKey,
      provider: "wikimedia-commons",
      providerAssetId: String(100000 + index),
      sourceUrl: `https://commons.wikimedia.org/wiki/File:fixture-${index}.jpg`,
      originalImageUrl: `https://upload.wikimedia.org/wikipedia/commons/fixture-${index}.jpg`,
      title: `Fixture image ${index}`,
      creator: "Test-only fixture creator",
      creatorUrl: "https://commons.wikimedia.org/wiki/User:Fixture",
      license: "by-sa",
      licenseVersion: "4.0",
      licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
      attributionText: `Test fixture creator, fixture ${index}, CC BY-SA 4.0`,
      verifiedSourceLicenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
      originalMetadata: { testFixture: true, index },
      downloadStatus: "downloaded-and-verified",
      localFileName: filename,
      localStorageKey: null,
      fileSize: encoded.length,
      width: 300,
      height: 200,
      sha256: crypto.createHash("sha256").update(encoded).digest("hex"),
      perceptualHash,
      importedAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
    });
  }
  await fs.writeFile(manifestPath, `${JSON.stringify({
    generator: "Farmer Store M13 image acquisition",
    schemaVersion: 1,
    items,
  }, null, 2)}\n`, { flag: "wx" });
}

function initializeDatabase(database, setup = "") {
  const result = runNode(`
    process.env.DB_FILE = process.argv[1];
    process.env.JWT_SECRET = "test-only-secret-that-is-never-used-outside-tests";
    const db = require("./backend/db");
    const sql = require("./backend/sqlite");
    db.ready.then(async () => { ${setup} await db.closeAsync(); })
      .catch(async (error) => { console.error(error.stack || error.message); await db.closeAsync(); process.exitCode = 1; });
  `, [database]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function invokeImport({ database, uploads, apply }) {
  const result = runNode(`
    const { importCatalogue } = require("./backend/catalogue/import-m13-catalogue");
    const args = { database: process.argv[1], images: process.argv[2], uploads: process.argv[3] };
    importCatalogue({ args, apply: process.argv[4] === "true", cataloguePath: process.argv[5], manifestPath: process.argv[6] })
      .then((value) => console.log(JSON.stringify(value)))
      .catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
  `, [database, sourceImages, uploads, String(apply), cataloguePath, manifestPath]);
  return result;
}

test("M13 catalogue has the required count and exact category distribution", () => {
  assert.deepEqual(importer.validateCatalogue(products), {
    fruits: 15, vegetables: 20, grains: 10, pulses: 8, spices: 8, dairy: 7, other: 12,
  });
  const duplicateName = [...products];
  duplicateName[1] = { ...duplicateName[1], productKey: "different-product-key", name: products[0].name };
  assert.throws(() => importer.validateCatalogue(duplicateName), /distinct/);
});

test("M13 importer requires explicit database, image and upload paths and rejects protected locations", () => {
  assert.throws(() => importer.parseArgs([]), /--database/);
  assert.throws(() => importer.parseArgs(["--database", "relative.sqlite"]), /absolute/);
  const args = importer.parseArgs([
    "--database", path.join(dataRoot, "catalogue.sqlite"),
    "--images", path.join(dataRoot, "images"),
    "--uploads", path.join(dataRoot, "uploads"),
  ]);
  assert.throws(() => importer.validatePaths({ ...args, database: path.join(repoRoot, "backend", "db.sqlite") }), /dedicated file/);
  assert.throws(() => importer.validatePaths({ ...args, database: path.join(repoRoot, "..", "farmer-store-m12", "backend", "db.sqlite") }), /dedicated file/);
  assert.throws(() => importer.parseArgs([
    "--database", args.database, "--images", args.images, "--uploads", args.uploads, "--apply", "--dry-run",
  ]), /both/);
  assert.throws(() => databaseInitializer.parseArgs(["--database", "relative.sqlite", "--apply"]), /absolute path/);
});

test("M13 demo database creation requires explicit apply and refuses to overwrite", async (t) => {
  await fs.mkdir(testRoot, { recursive: true });
  t.after(async () => fs.rm(testRoot, { recursive: true, force: true }));
  const database = path.join(testRoot, "bootstrap", "demo.sqlite");
  const script = path.join(repoRoot, "backend", "catalogue", "init-m13-demo-database.js");
  const noApply = spawnSync(process.execPath, [script, "--database", database], { cwd: repoRoot, encoding: "utf8", timeout: 120000 });
  assert.notEqual(noApply.status, 0);
  await assert.rejects(fs.access(database), { code: "ENOENT" });

  const applied = spawnSync(process.execPath, [script, "--database", database, "--apply"], { cwd: repoRoot, encoding: "utf8", timeout: 120000 });
  assert.equal(applied.status, 0, applied.stderr);
  // M23 adds migrations 42-45; a freshly initialized demo database must report the
  // current schema version. Update this value when a migration is added to backend/db.js.
  assert.match(applied.stdout, /"migrationVersion": 45/);
  const overwrite = spawnSync(process.execPath, [script, "--database", database, "--apply"], { cwd: repoRoot, encoding: "utf8", timeout: 120000 });
  assert.notEqual(overwrite.status, 0);
  assert.match(overwrite.stderr, /Refusing to overwrite an existing M13 database/);
});

test("M13 curated image picks reference existing products with unique Commons assets", () => {
  const picks = require("../catalogue/m13-image-picks.json");
  const keys = new Set(products.map((product) => product.productKey));
  const assets = new Set();
  for (const [productKey, pageId] of Object.entries(picks)) {
    assert.ok(keys.has(productKey), `unknown product key ${productKey}`);
    assert.ok(Number.isSafeInteger(Number(pageId)) && Number(pageId) > 0, `invalid Commons page ID for ${productKey}`);
    assert.equal(assets.has(String(pageId)), false, `Commons page ${pageId} is selected twice`);
    assets.add(String(pageId));
  }
  assert.ok(Object.keys(picks).length >= 56);
});

test("licence verification normalizes Commons http and deed URLs without accepting other licences", () => {
  assert.equal(
    acquisition.canonicalLicenseUrl("http://creativecommons.org/publicdomain/zero/1.0/deed.en"),
    "https://creativecommons.org/publicdomain/zero/1.0/",
  );
  assert.equal(
    acquisition.canonicalLicenseUrl("http://creativecommons.org/licenses/by-sa/3.0/"),
    "https://creativecommons.org/licenses/by-sa/3.0/",
  );
  assert.equal(acquisition.canonicalLicenseUrl("https://example.com/licence"), "");
});

test("image acquisition rejects unlicensed and unsafe source metadata", async () => {
  const tomato = products.find((product) => product.productKey === "tomato");
  assert.equal(acquisition.candidateMatchesProduct({ title: "Fresh whole tomatoes" }, null, tomato), true);
  assert.equal(acquisition.candidateMatchesProduct({ title: "Tomato omelette breakfast" }, null, tomato), false);
  assert.equal(acquisition.candidateMatchesProduct({ title: "Tomato market stall" }, null, tomato), false);
  const sonaMasoori = products.find((product) => product.productKey === "sona-masoori-rice");
  assert.equal(acquisition.candidateMatchesProduct({ title: "Rice grains" }, null, sonaMasoori), false);
  assert.equal(acquisition.candidateMatchesProduct({ title: "Sona Masoori rice grains" }, null, sonaMasoori), true);
  assert.equal(acquisition.normalizeVerifiedLicense({
    LicenseShortName: { value: "CC BY-NC 4.0" },
    LicenseUrl: { value: "https://creativecommons.org/licenses/by-nc/4.0/" },
  }), null);
  assert.equal(acquisition.normalizeVerifiedLicense({
    LicenseShortName: { value: "CC BY-SA 4.0" },
    LicenseUrl: { value: "https://creativecommons.org/licenses/by-sa/4.0/" },
  }).version, "4.0");
  await assert.rejects(acquisition.validateSourceUrl("http://upload.wikimedia.org/x.jpg"), /allow-listed/);
  await assert.rejects(acquisition.validateSourceUrl("https://127.0.0.1/x.jpg"), /allow-listed/);
  await assert.rejects(acquisition.validateSourceUrl("https://upload.wikimedia.org/x.jpg", async () => [
    { address: "10.0.0.8", family: 4 },
  ]), /non-public/);
});

test("safe image fetch validates redirects and rejects oversized content", async () => {
  let calls = 0;
  await assert.rejects(acquisition.safeFetch("https://upload.wikimedia.org/start", {
    lookup: async () => [{ address: "203.0.113.1", family: 4 }],
    fetchImpl: async () => { calls += 1; return new Response(null, { status: 302, headers: { location: "https://example.com/image.jpg" } }); },
  }), /allow-listed/);
  assert.equal(calls, 1, "an unsafe redirect destination is rejected before fetching it");
  await assert.rejects(acquisition.safeFetch("https://upload.wikimedia.org/large", {
    lookup: async () => [{ address: "203.0.113.1", family: 4 }],
    maximumBytes: 10,
    fetchImpl: async () => new Response(new Uint8Array(11), { status: 200 }),
  }), /size limit/);
});

test("image normalization rejects malformed data and strips metadata", async () => {
  const source = await sharp({ create: { width: 40, height: 20, channels: 3, background: "#2b6b32" } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const normalized = await require("../productImageStorage").normaliseImage(source, "image/jpeg");
  const metadata = await sharp(normalized.buffer).metadata();
  assert.equal(metadata.width, 20);
  assert.equal(metadata.height, 40);
  assert.equal(metadata.exif, undefined);
  await assert.rejects(require("../productImageStorage").normaliseImage(Buffer.from("not-an-image"), "image/jpeg"), { code: "INVALID_IMAGE" });
});

test("M13 dry-run performs no database writes", { timeout: 120000 }, async (t) => {
  await fs.mkdir(testRoot, { recursive: true });
  t.after(async () => fs.rm(testRoot, { recursive: true, force: true }));
  await createFixtureImages();
  const database = path.join(testRoot, "dry-run.sqlite");
  const uploads = path.join(testRoot, "dry-run-uploads");
  initializeDatabase(database, `
    await sql.run(db, "INSERT INTO users(name,email,password) VALUES('Test customer','m13-test@example.invalid','unused')");
    const user = await sql.get(db, "SELECT id FROM users WHERE email='m13-test@example.invalid'");
    await sql.run(db, "INSERT INTO orders(user_id,items,total) VALUES(?,?,?)", [user.id, "[]", 0]);
  `);
  const before = crypto.createHash("sha256").update(await fs.readFile(database)).digest("hex");
  const result = invokeImport({ database, uploads, apply: false });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).plannedProductInserts, 80);
  const after = crypto.createHash("sha256").update(await fs.readFile(database)).digest("hex");
  assert.equal(after, before);
  assert.equal(await fs.stat(uploads).then(() => true).catch(() => false), false);
});

test("M13 apply is idempotent and preserves existing customer and order rows", { timeout: 120000 }, async (t) => {
  await fs.mkdir(testRoot, { recursive: true });
  t.after(async () => fs.rm(testRoot, { recursive: true, force: true }));
  await createFixtureImages();
  const database = path.join(testRoot, "apply.sqlite");
  const uploads = path.join(testRoot, "apply-uploads");
  initializeDatabase(database, `
    await sql.run(db, "INSERT INTO users(name,email,password) VALUES('Test customer','m13-test@example.invalid','unused')");
    const user = await sql.get(db, "SELECT id FROM users WHERE email='m13-test@example.invalid'");
    await sql.run(db, "INSERT INTO orders(user_id,items,total) VALUES(?,?,?)", [user.id, "[]", 0]);
  `);
  const first = invokeImport({ database, uploads, apply: true });
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const firstResult = JSON.parse(first.stdout.trim().split(/\r?\n/).pop());
  assert.equal(firstResult.productCount, 80);
  assert.equal(firstResult.imageCount, 80);
  assert.equal(firstResult.newlyImportedImageCount, 80);
  assert.ok(firstResult.backupPath);

  const second = invokeImport({ database, uploads, apply: true });
  assert.equal(second.status, 0, second.stderr || second.stdout);
  const secondResult = JSON.parse(second.stdout.trim().split(/\r?\n/).pop());
  assert.equal(secondResult.newlyImportedImageCount, 0);

  const checks = runNode(`
    process.env.DB_FILE = process.argv[1];
    const db = require("./backend/db");
    const sql = require("./backend/sqlite");
    db.ready.then(async () => {
      const counts = {};
      for (const table of ["products","product_images","demo_image_attributions"]) counts[table] = (await sql.get(db, "SELECT COUNT(*) AS n FROM " + table)).n;
      counts.pendingOwnerless = (await sql.get(db, "SELECT COUNT(*) AS n FROM products WHERE catalogue_seed_key IS NOT NULL AND owner_user_id IS NULL AND approval_status='pending' AND available=0 AND quantity=0")).n;
      counts.users = (await sql.get(db, "SELECT COUNT(*) AS n FROM users WHERE email='m13-test@example.invalid'")).n;
      counts.orders = (await sql.get(db, "SELECT COUNT(*) AS n FROM orders")).n;
      const rights = require("./backend/imageRights");
      const visibility = require("./backend/productVisibility");
      const publicSql = "SELECT (" + visibility.PUBLIC_PRODUCT_PREDICATE + ") AS product_public,("
        + rights.publicProductImagePredicate("im") + ") AS image_public FROM products p "
        + "LEFT JOIN users u ON u.id=p.owner_user_id LEFT JOIN farmer_applications a ON a.user_id=u.id "
        + "JOIN product_images im ON im.product_id=p.id WHERE p.catalogue_seed_key='m13:alphonso-mango'";
      counts.pendingVisibility = await sql.get(db, publicSql);
      await sql.run(db, "UPDATE products SET approval_status='approved',available=1,quantity=1 WHERE catalogue_seed_key='m13:alphonso-mango'");
      counts.approvedVisibility = await sql.get(db, publicSql);
      const publicCategories = await require("./backend/adminCategoryRoutes").getPublicCategories(db);
      const categoryCount = (name) => publicCategories.find((category) => category.name === name)?.product_count;
      counts.approvedCategoryCounts = { fruits: categoryCount("Fruits"), tropicalFruits: categoryCount("Tropical Fruits") };
      await sql.run(db, "DELETE FROM demo_image_attributions WHERE product_id=(SELECT id FROM products WHERE catalogue_seed_key='m13:alphonso-mango')");
      counts.withoutAttribution = await sql.get(db, publicSql);
      console.log(JSON.stringify(counts));
      await db.closeAsync();
    }).catch(async (error) => { console.error(error.stack || error.message); await db.closeAsync(); process.exitCode = 1; });
  `, [database]);
  assert.equal(checks.status, 0, checks.stderr || checks.stdout);
  const counts = JSON.parse(checks.stdout.trim().split(/\r?\n/).pop());
  assert.deepEqual(counts, {
    products: 80, product_images: 80, demo_image_attributions: 80, pendingOwnerless: 80, users: 1, orders: 1,
    pendingVisibility: { product_public: 0, image_public: 1 },
    approvedVisibility: { product_public: 1, image_public: 1 },
    approvedCategoryCounts: { fruits: 1, tropicalFruits: 1 },
    withoutAttribution: { product_public: 1, image_public: 0 },
  });
});

test("failed M13 transaction rolls back database rows and removes only its newly stored images", { timeout: 120000 }, async (t) => {
  await fs.mkdir(testRoot, { recursive: true });
  t.after(async () => fs.rm(testRoot, { recursive: true, force: true }));
  await createFixtureImages();
  const database = path.join(testRoot, "rollback.sqlite");
  const uploads = path.join(testRoot, "rollback-uploads");
  initializeDatabase(database, `
    await sql.run(db, "CREATE TRIGGER fail_m13_image BEFORE INSERT ON product_images WHEN NEW.original_name='M13 catalogue import banana' BEGIN SELECT RAISE(ABORT,'forced M13 rollback'); END");
  `);
  const result = invokeImport({ database, uploads, apply: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /forced M13 rollback/);
  const checks = runNode(`
    process.env.DB_FILE = process.argv[1];
    const db = require("./backend/db");
    const sql = require("./backend/sqlite");
    db.ready.then(async () => {
      const products = (await sql.get(db, "SELECT COUNT(*) AS n FROM products WHERE catalogue_seed_key IS NOT NULL")).n;
      const images = (await sql.get(db, "SELECT COUNT(*) AS n FROM product_images")).n;
      const attrs = (await sql.get(db, "SELECT COUNT(*) AS n FROM demo_image_attributions")).n;
      console.log(JSON.stringify({ products, images, attrs }));
      await db.closeAsync();
    }).catch(async (error) => { console.error(error.stack || error.message); await db.closeAsync(); process.exitCode = 1; });
  `, [database]);
  assert.equal(checks.status, 0, checks.stderr || checks.stdout);
  assert.deepEqual(JSON.parse(checks.stdout.trim().split(/\r?\n/).pop()), { products: 0, images: 0, attrs: 0 });
  assert.deepEqual(await fs.readdir(uploads), []);
});
