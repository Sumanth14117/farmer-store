'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createSharedDatabase } = require('../sharedDatabase');
const { normalizeProductSearchText } = require('../productSearch');
const { getDemoPriceMinor } = require('../demo/demoPricing');
const PS = require('../passwordService');

const ROOT = path.resolve(__dirname, '..');
const M13_PRODUCTS = path.join(ROOT, 'catalogue', 'm13-products.json');
const M13_MANIFEST = path.join(ROOT, 'catalogue', 'm13-image-manifest.json');
const M13_IMAGES = path.join(ROOT, 'catalogue', 'm13', 'images');
const M14_PRODUCTS = path.join(ROOT, 'catalogue', 'm14-products.json');
const M14_MANIFEST = path.join(ROOT, 'catalogue', 'm14-image-manifest.json');
const M14_IMAGES = path.join(ROOT, 'catalogue', 'm14', 'images');

const OFFER_PREFIX = 'demo-offer:';
const FARMERS = [
  { name: 'Anjali Reddy', farm: 'Godavari Greens', city: 'Rajahmundry', district: 'East Godavari', state: 'Andhra Pradesh', pincode: '533101', latitude: 17.0005, longitude: 81.8040, crops: 'Mangoes, bananas, leafy vegetables' },
  { name: 'Ravi Kumar', farm: 'Cauvery Farm Collective', city: 'Mandya', district: 'Mandya', state: 'Karnataka', pincode: '571401', latitude: 12.5218, longitude: 76.8951, crops: 'Rice, millets, sugarcane' },
  { name: 'Meera Patil', farm: 'Sahyadri Orchards', city: 'Nashik', district: 'Nashik', state: 'Maharashtra', pincode: '422001', latitude: 19.9975, longitude: 73.7898, crops: 'Grapes, onions, tomatoes' },
  { name: 'Arjun Singh', farm: 'Doab Harvest Farm', city: 'Ludhiana', district: 'Ludhiana', state: 'Punjab', pincode: '141001', latitude: 30.9010, longitude: 75.8573, crops: 'Wheat, potatoes, mustard' },
  { name: 'Lakshmi Nair', farm: 'Backwater Spice Garden', city: 'Thrissur', district: 'Thrissur', state: 'Kerala', pincode: '680001', latitude: 10.5276, longitude: 76.2144, crops: 'Black pepper, cardamom, coconut' },
  { name: 'Suresh Yadav', farm: 'Yamuna Plain Produce', city: 'Mathura', district: 'Mathura', state: 'Uttar Pradesh', pincode: '281001', latitude: 27.4924, longitude: 77.6737, crops: 'Potatoes, carrots, peas' },
  { name: 'Priya Das', farm: 'Hooghly Fresh Fields', city: 'Hooghly', district: 'Hooghly', state: 'West Bengal', pincode: '712101', latitude: 22.9089, longitude: 88.3968, crops: 'Greens, brinjal, rice' },
  { name: 'Vikram Patel', farm: 'Sabarmati Agro Farm', city: 'Ahmedabad', district: 'Ahmedabad', state: 'Gujarat', pincode: '380001', latitude: 23.0225, longitude: 72.5714, crops: 'Groundnuts, cumin, wheat' },
  { name: 'Kavya Menon', farm: 'Nilgiri Hill Produce', city: 'Ooty', district: 'Nilgiris', state: 'Tamil Nadu', pincode: '643001', latitude: 11.4102, longitude: 76.6950, crops: 'Carrots, beans, tea' },
  { name: 'Imran Khan', farm: 'Aravalli Organics', city: 'Jaipur', district: 'Jaipur', state: 'Rajasthan', pincode: '302001', latitude: 26.9124, longitude: 75.7873, crops: 'Wheat, coriander, pulses' },
  { name: 'Nandini Rao', farm: 'Lalbagh Terrace Farm', city: 'Bengaluru', district: 'Bengaluru Urban', state: 'Karnataka', pincode: '560001', latitude: 12.9716, longitude: 77.5946, crops: 'Millets, greens, tomatoes' },
];

function parseArgs(argv) {
  const args = { dryRun: false, apply: false, verify: false, confirmProductionImport: false };
  for (const arg of argv) {
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--apply') args.apply = true;
    else if (arg === '--verify') args.verify = true;
    else if (arg === '--confirm-production-import') args.confirmProductionImport = true;
    else throw new Error(`Unsupported argument: ${arg}`);
  }
  if ((args.dryRun ? 1 : 0) + (args.apply ? 1 : 0) + (args.verify ? 1 : 0) !== 1) {
    throw new Error('Use exactly one of --dry-run, --apply, or --verify.');
  }
  if (args.apply && !args.confirmProductionImport) {
    throw new Error('Production import requires --confirm-production-import in addition to --apply.');
  }
  return args;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function buildEntries() {
  const m13Products = readJson(M13_PRODUCTS);
  const m13Manifest = readJson(M13_MANIFEST);
  const m14Products = readJson(M14_PRODUCTS);
  const m14Manifest = readJson(M14_MANIFEST);

  const m13BySlug = new Map(m13Manifest.items.map((item) => [item.productKey, item]));
  const m14BySlug = new Map(m14Manifest.items.map((item) => [item.productKey, item]));

  const entries = [];
  for (const product of m13Products) {
    const item = m13BySlug.get(product.productKey) || null;
    entries.push({ source: 'm13', product: { ...product, slug: `m13-${product.productKey}`, categoryName: product.categoryName, priceMajor: product.price, attributes: product.attributes || {} }, image: item, imageDir: M13_IMAGES });
  }
  for (const product of m14Products) {
    const item = m14BySlug.get(product.slug) || null;
    entries.push({ source: 'm14', product: {
      ...product,
      slug: product.slug,
      categoryName: product.category,
      priceMajor: getDemoPriceMinor({ slug: product.slug, category: product.category, unit: product.unit }) / 100,
      unit: product.unit,
      attributes: {
        varieties: product.varieties,
        quality_grading: product.quality_grading,
        storage_handling: product.storage_handling,
        uses: product.uses,
        keywords: product.keywords,
      },
    }, image: item, imageDir: M14_IMAGES });
  }

  const keys = entries.map((entry) => `${entry.source}:${entry.product.slug}`);
  if (new Set(keys).size !== keys.length) throw new Error('Duplicate catalogue identifiers.');
  if (entries.length !== 200) throw new Error(`Expected 200 catalogue entries, got ${entries.length}.`);

  for (const entry of entries) {
    const item = entry.image;
    if (item) {
      const file = path.join(entry.imageDir, item.localFileName);
      if (!fs.existsSync(file)) throw new Error(`Missing image file: ${file}`);
      if (sha256File(file) !== item.sha256) throw new Error(`Image hash mismatch: ${entry.product.productKey || entry.product.slug}`);
      if (!item.attributionText || !item.licenseUrl || !item.sourceUrl || !item.creator) {
        throw new Error(`Incomplete attribution: ${entry.product.productKey || entry.product.slug}`);
      }
    }
    if (!Number.isFinite(entry.product.priceMajor) || entry.product.priceMajor <= 0) throw new Error('Invalid price: ' + entry.product.slug);
  }
  return entries;
}

function offerPriceMinor(basePriceMinor, farmerIndex, productIndex) {
  const factor = 0.88 + (farmerIndex % 5) * 0.045 + (productIndex % 3) * 0.018;
  return Math.max(100, Math.round(basePriceMinor * factor / 100) * 100 + 100);
}

function describeDatabase(db) {
  if (!db || db.client !== 'postgres') return String(db && db.client);
  const cfg = db.config;
  let host = '(unknown)';
  let port = '';
  let database = '(unknown)';
  try {
    const url = new URL(cfg.postgres.connectionString);
    host = url.hostname || host;
    port = url.port ? ':' + url.port : '';
    database = (url.pathname || '').replace(/^\//, '') || database;
  } catch {
    // Keep the non-secret identity generic if the URL cannot be parsed.
  }
  const ssl = cfg.postgres.ssl === false ? 'disabled' : 'enabled';
  return `postgres://${host}${port}/${database} (ssl ${ssl})`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const entries = buildEntries();
  const envName = String(process.env.DEPLOYMENT_ENV || process.env.NODE_ENV || '').toLowerCase();
  const allowedEnvs = new Set(['production', 'staging', 'test', 'development']);
  if (!allowedEnvs.has(envName)) {
    throw new Error(`Refusing to run: unexpected environment "${envName || '(unset)'}".`);
  }
  const db = createSharedDatabase({ env: process.env });
  if (db.client !== 'postgres') {
    await db.close().catch(() => {});
    throw new Error('Refusing to run against a non-PostgreSQL database.');
  }
  console.log('Target database:', describeDatabase(db));
  const passwordHash = await PS.hashPassword('DemoFarmerStore!2026');

  if (args.dryRun) {
    const canonical = await db.queryOne('SELECT COUNT(*)::int AS c FROM products WHERE catalogue_seed_key IS NOT NULL');
    const offers = await db.queryOne('SELECT COUNT(*)::int AS c FROM products WHERE offer_seed_key IS NOT NULL');
    const images = await db.queryOne('SELECT COUNT(*)::int AS c FROM product_images WHERE source_type=$1', ['legacy']);
    console.log(JSON.stringify({
      mode: 'dry-run',
      catalogueEntries: entries.length,
      existingCanonicalProducts: canonical.c,
      plannedCanonicalInserts: Math.max(0, entries.length - canonical.c),
      existingDemoOffers: offers.c,
      plannedDemoOfferInserts: Math.max(0, entries.length - offers.c),
      existingCatalogueImages: images.c,
      plannedImageInserts: Math.max(0, entries.length - images.c),
    }, null, 2));
    await db.close();
    return;
  }

  if (args.verify) {
    const canonical = await db.queryOne('SELECT COUNT(*)::int AS c FROM products WHERE catalogue_seed_key IS NOT NULL');
    const offers = await db.queryOne('SELECT COUNT(*)::int AS c FROM products WHERE offer_seed_key IS NOT NULL');
    const missingImages = await db.queryOne(`
      SELECT COUNT(*)::int AS c
      FROM products p
      LEFT JOIN product_images pi ON pi.product_id=p.id
      WHERE p.catalogue_seed_key IS NOT NULL AND pi.id IS NULL
    `);
    const missingLinks = await db.queryOne(`
      SELECT COUNT(*)::int AS c
      FROM products o
      LEFT JOIN products c ON c.id=o.catalogue_product_id
      WHERE o.offer_seed_key IS NOT NULL AND c.id IS NULL
    `);
    const badPrice = await db.queryOne('SELECT COUNT(*)::int AS c FROM products WHERE offer_seed_key IS NOT NULL AND (price <= 0 OR quantity <= 0)');
    console.log(JSON.stringify({
      mode: 'verify',
      canonicalProducts: canonical.c,
      demoOffers: offers.c,
      canonicalWithoutImage: missingImages.c,
      offersWithoutCatalogueLink: missingLinks.c,
      offersWithNonPositivePriceOrStock: badPrice.c,
    }, null, 2));
    await db.close();
    return;
  }

  await db.transaction(async (tx) => {
    // Recheck current counts immediately before writing.
    const preflightCanonical = await tx.queryOne('SELECT COUNT(*)::int AS c FROM products WHERE catalogue_seed_key IS NOT NULL');
    const preflightOffers = await tx.queryOne('SELECT COUNT(*)::int AS c FROM products WHERE offer_seed_key IS NOT NULL');
    console.log(JSON.stringify({ mode: 'apply-preflight', existingCanonicalProducts: preflightCanonical.c, existingDemoOffers: preflightOffers.c }));
    // Create demo farmers.
    const farmerIds = [];
    for (let index = 0; index < FARMERS.length; index += 1) {
      const farmer = FARMERS[index];
      const email = `farmer${index + 1}@demo.farmer-store.test`;
      const user = await tx.queryOne('SELECT id,is_demo,role,status FROM users WHERE email=$1', [email]);
      let userId;
      if (!user) {
        const result = await tx.run(`
          INSERT INTO users (name,email,password,password_hash,role,status,is_demo,created_at)
          VALUES ($1,$2,$3,$4,'farmer','active',TRUE,CURRENT_TIMESTAMP)
          RETURNING id
        `, [farmer.name, email, '', passwordHash]);
        userId = result.lastId;
      } else {
        const verified = user.is_demo === true && user.role === 'farmer' && user.status === 'active';
        if (!verified) {
          throw new Error(`Conflicting demo email: ${email} exists but is not a verified importer-owned demo account.`);
        }
        // Never change role, password, or status for an existing account.
        userId = user.id;
      }
      farmerIds.push(userId);

      const application = await tx.queryOne('SELECT id FROM farmer_applications WHERE user_id=$1', [userId]);
      if (!application) {
        await tx.run(`
          INSERT INTO farmer_applications
          (user_id,revision,farm_name,full_name,contact_email,status,submitted_at,updated_at,reviewed_at)
          VALUES ($1,1,$2,$3,$4,'approved',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        `, [userId, farmer.farm, farmer.name, email]);
      }
    }

    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const seedKey = `${entry.source}:${entry.product.slug}`;
      const categoryRow = await tx.queryOne('SELECT id FROM product_categories WHERE normalized_name=$1', [String(entry.product.categoryName || '').trim().toLowerCase()]);
      // fallback: try name
      const categoryId = categoryRow ? categoryRow.id : null;
      if (!categoryId) throw new Error(`Unknown category: ${entry.product.categoryName}`);

      // Canonical catalogue product.
      let canonical = await tx.queryOne('SELECT id, primary_image_id FROM products WHERE catalogue_seed_key=$1', [seedKey]);
      if (!canonical) {
        const result = await tx.run(`
          INSERT INTO products
          (name,description,price,image,location,owner_user_id,category_id,price_minor,unit,quantity,available,
           approval_status,attributes_json,normalized_name,normalized_unit,catalogue_seed_key,is_demo,updated_at)
          VALUES ($1,$2,0.01,NULL,'',NULL,$3,1,$4,0,FALSE,'pending',$5,$6,$7,$8,FALSE,CURRENT_TIMESTAMP)
          RETURNING id
        `, [
          entry.product.name,
          entry.product.description,
          categoryId,
          entry.product.unit,
          JSON.stringify(entry.product.attributes || {}),
          normalizeProductSearchText(entry.product.name),
          normalizeProductSearchText(entry.product.unit),
          seedKey,
        ]);
        canonical = { id: result.lastId, primary_image_id: null };
      }

      // Attach image if missing and a verified manifest image exists.
      if (entry.image && !canonical.primary_image_id) {
        const imageResult = await tx.run(`
          INSERT INTO product_images
          (product_id,storage_key,original_name,mime_type,file_size,source_type,rights_status,
           rights_source_url,rights_license_name,rights_license_url,rights_attribution_text,rights_attribution_url)
          VALUES ($1,$2,$3,$4,$5,'legacy','admin_verified',$6,$7,$8,$9,$10)
          RETURNING id
        `, [
          canonical.id,
          `${entry.source}-${entry.image.localFileName}`,
          entry.image.localFileName,
          'image/webp',
          entry.image.fileSize,
          entry.image.sourceUrl,
          entry.image.license === 'by' ? 'CC BY 2.0' : entry.image.license,
          entry.image.licenseUrl,
          entry.image.attributionText,
          entry.image.sourceUrl,
        ]);
        const imageId = imageResult.lastId;
        await tx.run('UPDATE products SET primary_image_id=$2, primary_external_image_id=NULL WHERE id=$1', [canonical.id, imageId]);
        await tx.run(`
          INSERT INTO demo_image_attributions
          (product_id,product_image_id,provider,provider_asset_id,original_image_url,source_url,title,creator,creator_url,
           license,license_version,license_url,attribution_text,verified_source_license_url,original_metadata_json,imported_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,CURRENT_TIMESTAMP)
          ON CONFLICT (product_image_id) DO NOTHING
        `, [
          canonical.id,
          imageId,
          entry.image.provider,
          entry.image.providerAssetId,
          entry.image.originalImageUrl,
          entry.image.sourceUrl,
          entry.image.title,
          entry.image.creator,
          entry.image.creatorUrl || null,
          entry.image.license,
          entry.image.licenseVersion,
          entry.image.licenseUrl,
          entry.image.attributionText,
          entry.image.verifiedSourceLicenseUrl,
          JSON.stringify(entry.image.originalMetadata || {}),
        ]);
      }

      // Create one approved demo offer per catalogue product.
      const farmerIndex = index % FARMERS.length;
      const farmerId = farmerIds[farmerIndex];
      const offerSeedKey = `${OFFER_PREFIX}${farmerIndex + 1}:${seedKey}`;
      const existingOffer = await tx.queryOne('SELECT id FROM products WHERE offer_seed_key=$1', [offerSeedKey]);
      if (!existingOffer) {
        const basePriceMinor = Math.round(Number(entry.product.priceMajor) * 100);
        const priceMinor = offerPriceMinor(basePriceMinor, farmerIndex, index);
        const quantity = 8 + (index * 7 + farmerIndex * 3) % 73;
        await tx.run(`
          INSERT INTO products
          (name,description,price,image,location,owner_user_id,category_id,price_minor,unit,quantity,available,
           approval_status,attributes_json,normalized_name,normalized_unit,catalogue_product_id,offer_seed_key,is_demo,updated_at)
          VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,TRUE,'approved',$10,$11,$12,$13,$14,TRUE,CURRENT_TIMESTAMP)
        `, [
          entry.product.name,
          `${entry.product.description} Demo offer from the fictional ${FARMERS[farmerIndex].farm}.`,
          priceMinor / 100,
          `${FARMERS[farmerIndex].city}, ${FARMERS[farmerIndex].state}`,
          farmerId,
          categoryId,
          priceMinor,
          entry.product.unit,
          quantity,
          JSON.stringify(entry.product.attributes || {}),
          normalizeProductSearchText(entry.product.name),
          normalizeProductSearchText(entry.product.unit),
          canonical.id,
          offerSeedKey,
        ]);
      }
    }
  });

  console.log(JSON.stringify({ mode: 'apply', catalogueEntries: entries.length, demoFarmers: FARMERS.length }, null, 2));
  await db.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
