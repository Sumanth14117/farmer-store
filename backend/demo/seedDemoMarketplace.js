"use strict";

// Local-only M14 fixtures. Every identity, address and phone number below is
// explicitly fictional. This module never runs as part of production startup.

const path = require("node:path");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const PS = require("../passwordService");
const { normalizeProductSearchText } = require("../productSearch");
const { getDemoPriceMinor } = require("./demoPricing");
const { encryptDeliveryPayload, decryptDeliveryPayload } = require("../deliveryLocationCrypto");

const DEMO_EMAIL_DOMAIN = "demo.farmer-store.test";
const OFFER_PREFIX = "demo-offer:";
const DATABASE_ROOT = path.resolve(__dirname, "..", "data");

const FARMERS = Object.freeze([
  { name: "Anjali Reddy", farm: "Godavari Greens", city: "Rajahmundry", district: "East Godavari", state: "Andhra Pradesh", pincode: "533101", latitude: 17.0005, longitude: 81.8040, crops: "Mangoes, bananas, leafy vegetables" },
  { name: "Ravi Kumar", farm: "Cauvery Farm Collective", city: "Mandya", district: "Mandya", state: "Karnataka", pincode: "571401", latitude: 12.5218, longitude: 76.8951, crops: "Rice, millets, sugarcane" },
  { name: "Meera Patil", farm: "Sahyadri Orchards", city: "Nashik", district: "Nashik", state: "Maharashtra", pincode: "422001", latitude: 19.9975, longitude: 73.7898, crops: "Grapes, onions, tomatoes" },
  { name: "Arjun Singh", farm: "Doab Harvest Farm", city: "Ludhiana", district: "Ludhiana", state: "Punjab", pincode: "141001", latitude: 30.9010, longitude: 75.8573, crops: "Wheat, potatoes, mustard" },
  { name: "Lakshmi Nair", farm: "Backwater Spice Garden", city: "Thrissur", district: "Thrissur", state: "Kerala", pincode: "680001", latitude: 10.5276, longitude: 76.2144, crops: "Black pepper, cardamom, coconut" },
  { name: "Suresh Yadav", farm: "Yamuna Plain Produce", city: "Mathura", district: "Mathura", state: "Uttar Pradesh", pincode: "281001", latitude: 27.4924, longitude: 77.6737, crops: "Potatoes, carrots, peas" },
  { name: "Priya Das", farm: "Hooghly Fresh Fields", city: "Hooghly", district: "Hooghly", state: "West Bengal", pincode: "712101", latitude: 22.9089, longitude: 88.3968, crops: "Greens, brinjal, rice" },
  { name: "Vikram Patel", farm: "Sabarmati Agro Farm", city: "Ahmedabad", district: "Ahmedabad", state: "Gujarat", pincode: "380001", latitude: 23.0225, longitude: 72.5714, crops: "Groundnuts, cumin, wheat" },
  { name: "Kavya Menon", farm: "Nilgiri Hill Produce", city: "Ooty", district: "Nilgiris", state: "Tamil Nadu", pincode: "643001", latitude: 11.4102, longitude: 76.6950, crops: "Carrots, beans, tea" },
  { name: "Imran Khan", farm: "Aravalli Organics", city: "Jaipur", district: "Jaipur", state: "Rajasthan", pincode: "302001", latitude: 26.9124, longitude: 75.7873, crops: "Wheat, coriander, pulses" },
  { name: "Nandini Rao", farm: "Lalbagh Terrace Farm", city: "Bengaluru", district: "Bengaluru Urban", state: "Karnataka", pincode: "560001", latitude: 12.9716, longitude: 77.5946, crops: "Millets, greens, tomatoes" },
]);

// The ten original farms keep their existing offer distribution. The appended
// Bengaluru farm also offers every popular product so nearby discovery and price
// comparison both have visible data for it.
const CORE_DEMO_FARMER_COUNT = 10;
const BENGALURU_DEMO_FARMER_INDEX = FARMERS.findIndex((farmer) => farmer.city === "Bengaluru" && farmer.pincode === "560001");
if (BENGALURU_DEMO_FARMER_INDEX === -1) throw new Error("The Bengaluru demo farmer is required");

function parseArgs(argv) {
  const args = { apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === "--apply") args.apply = true;
    else if (option === "--database" || option === "--uploads") {
      const value = argv[++index];
      if (!value || !path.isAbsolute(value)) throw new Error(`${option} requires an absolute path`);
      args[option.slice(2)] = path.resolve(value);
    } else {
      throw new Error(`Unsupported argument: ${option}`);
    }
  }
  args.database = args.database || path.resolve(process.env.DB_FILE || "");
  args.uploads = args.uploads || path.resolve(process.env.UPLOAD_DIR || "");
  if (!args.database || !path.isAbsolute(args.database) || !args.uploads || !path.isAbsolute(args.uploads)) {
    throw new Error("Provide isolated --database and --uploads paths (or DB_FILE and UPLOAD_DIR)");
  }
  const relativeDatabase = path.relative(DATABASE_ROOT, args.database);
  if (!relativeDatabase || relativeDatabase.startsWith("..") || path.isAbsolute(relativeDatabase)) {
    throw new Error(`The demo database must live under ${DATABASE_ROOT}`);
  }
  const relativeUploads = path.relative(DATABASE_ROOT, args.uploads);
  if (!relativeUploads || relativeUploads.startsWith("..") || path.isAbsolute(relativeUploads)) {
    throw new Error(`The demo upload directory must live under ${DATABASE_ROOT}`);
  }
  return args;
}

function offerPriceMinor(basePriceMinor, farmerIndex, productIndex) {
  const factor = 0.88 + (farmerIndex % 5) * 0.045 + (productIndex % 3) * 0.018;
  return Math.max(100, Math.round(basePriceMinor * factor / 100) * 100 + 100);
}

function offerAssignments(products) {
  const popular = products.slice(0, 10);
  const remaining = products.slice(10);
  const assignments = [];
  for (const product of popular) {
    for (const farmerIndex of [0, 3, 6, 9]) assignments.push({ product, farmerIndex });
  }
  // Keep the original ten farmers' catalogue distribution and price factors stable
  // across re-seeds. New assignments are appended, never inserted.
  remaining.forEach((product, index) => assignments.push({ product, farmerIndex: index % CORE_DEMO_FARMER_COUNT }));
  // The Bengaluru farm offers every popular product so nearby discovery and price
  // comparison both have visible data for it, without changing existing allocations.
  for (const product of popular) assignments.push({ product, farmerIndex: BENGALURU_DEMO_FARMER_INDEX });
  return assignments;
}

async function seedDemoMarketplace({ database, uploads, apply = false, env = process.env } = {}) {
  if (!path.isAbsolute(database) || !path.isAbsolute(uploads)) throw new Error("Absolute database and upload paths are required");
  process.env.DB_FILE = database;
  process.env.UPLOAD_DIR = uploads;
  if (!/^[0-9a-fA-F]{64}$/.test(env.DELIVERY_LOCATION_ENCRYPTION_KEY || "")) {
    throw new Error("DELIVERY_LOCATION_ENCRYPTION_KEY must be a 64-character hex key to seed delivery profiles");
  }

  const db = require("../db");
  const { all, get, run, transaction } = require("../sqlite");
  const imageStorage = require("../productImageStorage");
  const canonical = await (async () => {
    await db.ready;
    return all(db, `SELECT p.id,p.name,p.description,p.price_minor,p.unit,p.category_id,p.attributes_json,p.catalogue_seed_key,
      p.primary_image_id,im.storage_key,im.original_name,im.mime_type,im.file_size,im.source_type,im.rights_status
      FROM products p LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id
      WHERE p.owner_user_id IS NULL AND p.catalogue_seed_key IS NOT NULL
        AND p.available=1 AND p.approval_status='approved' ORDER BY p.id`);
  })();
  if (canonical.length !== 80) {
    await db.closeAsync();
    throw new Error(`Expected exactly 80 imported canonical catalogue products, found ${canonical.length}. Import the catalogue first.`);
  }
  const m14Anchors = await (async () => {
    return all(db, `SELECT p.id,p.name,p.description,p.price_minor,p.unit,p.category_id,p.attributes_json,p.catalogue_seed_key,
      p.primary_image_id,im.storage_key,im.original_name,im.mime_type,im.file_size,im.source_type,im.rights_status
      FROM products p LEFT JOIN product_images im ON im.id=p.primary_image_id AND im.product_id=p.id
      WHERE p.owner_user_id IS NULL AND p.catalogue_seed_key LIKE 'm14:%' AND p.archived_at IS NULL
        AND p.available=0 AND p.approval_status='pending' AND p.quantity=0 ORDER BY p.id`);
  })();
  const m14Assignments = m14Anchors.map((product, index) => ({
    product,
    farmerIndex: index % FARMERS.length,
  }));
  const assignments = [...offerAssignments(canonical), ...m14Assignments];
  if (!apply) {
    await db.closeAsync();
    return { applied: false, farmers: FARMERS.length, offers: assignments.length, database, uploads };
  }

  const createdStorageKeys = [];
  const password = await PS.hashPassword(crypto.randomBytes(32).toString("base64url"));
  let usersCreated = 0;
  let offersCreated = 0;
  let offersUpdated = 0;
  try {
    await transaction(db, async () => {
      for (let index = 0; index < FARMERS.length; index += 1) {
        const farmer = FARMERS[index];
        const email = `farmer${index + 1}@${DEMO_EMAIL_DOMAIN}`;
        let user = await get(db, "SELECT id FROM users WHERE email=? COLLATE NOCASE", [email]);
        if (!user) {
          const inserted = await run(db, `INSERT INTO users
            (name,email,password,password_hash,is_admin,role,status,email_verified,email_verified_at,is_demo)
            VALUES(?,?,?,?,0,'farmer','active',1,CURRENT_TIMESTAMP,1)`,
          [farmer.name, email, password, password, ]);
          user = { id: inserted.lastID };
          usersCreated += 1;
        } else {
          await run(db, "UPDATE users SET is_demo=1,role='farmer',status='active',email_verified=1 WHERE id=?", [user.id]);
        }
        let application = await get(db, "SELECT id FROM farmer_applications WHERE user_id=?", [user.id]);
        const applicationValues = [farmer.farm, farmer.name, "9000000000", email, `${farmer.farm} is a fictional demo farm.`,
          `${index + 1} Demo Farm Road`, farmer.state, farmer.district, farmer.city, farmer.pincode,
          farmer.latitude, farmer.longitude, "individual_farmer", farmer.crops, 5, "acre"];
        if (!application) {
          const inserted = await run(db, `INSERT INTO farmer_applications
            (user_id,revision,farm_name,full_name,contact_phone,contact_email,farm_description,farm_address,state,district,city_village,pincode,
             latitude,longitude,farming_type,primary_crops,farm_size,farm_size_unit,status,directory_consent,submitted_at,reviewed_at,updated_at)
            VALUES(?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'approved',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
          [user.id, ...applicationValues]);
          application = { id: inserted.lastID };
        } else {
          await run(db, `UPDATE farmer_applications SET farm_name=?,full_name=?,contact_email=?,state=?,district=?,city_village=?,pincode=?,
            status='approved',directory_consent=1,reviewed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?`,
          [farmer.farm, farmer.name, email, farmer.state, farmer.district, farmer.city, farmer.pincode, application.id]);
        }

        const pickupAddress = typeof farmer.pickupAddress === "string" ? farmer.pickupAddress.trim() : "";
        const pickupInstructions = typeof farmer.pickupInstructions === "string" ? farmer.pickupInstructions.trim() : "";
        // Demo pickup is enabled only when the fixture explicitly defines both
        // private pickup fields. Generic farm coordinates/address do not establish
        // a customer-facing collection point or instructions.
        const fixturePickupEnabled = Boolean(farmer.pickupEnabled && pickupAddress && pickupInstructions);
        const existingProfile = await get(db, `SELECT pickup_enabled,location_payload_ciphertext,location_payload_nonce,
          location_payload_tag,key_version FROM farmer_delivery_profiles WHERE farmer_user_id=?`, [user.id]);
        let pickupEnabled = fixturePickupEnabled;
        let preservedPickup = null;
        let keepEncryptedPayload = false;
        if (!fixturePickupEnabled && existingProfile) {
          // A demo re-seed must not downgrade a farmer-approved pickup configuration.
          // Keep the stored flag and retain the existing private pickup details.
          pickupEnabled = Number(existingProfile.pickup_enabled) === 1;
          if (existingProfile.location_payload_ciphertext) {
            try {
              const prior = decryptDeliveryPayload({
                keyVersion: existingProfile.key_version,
                nonce: existingProfile.location_payload_nonce,
                ciphertext: existingProfile.location_payload_ciphertext,
                authenticationTag: existingProfile.location_payload_tag,
              }, { env, purpose: "farmer-profile" });
              const priorAddress = typeof prior.pickupAddress === "string" ? prior.pickupAddress.trim() : "";
              const priorInstructions = typeof prior.pickupInstructions === "string" ? prior.pickupInstructions.trim() : "";
              if (priorAddress && priorInstructions) preservedPickup = { pickupAddress: priorAddress, pickupInstructions: priorInstructions };
            } catch {
              // The existing payload cannot be read with the current key. Leave the
              // encrypted payload untouched instead of discarding possibly valid details.
              keepEncryptedPayload = true;
            }
          }
        }
        const pickupPayload = fixturePickupEnabled
          ? { pickupAddress, pickupInstructions }
          : (preservedPickup || {});
        if (keepEncryptedPayload) {
          // Update only non-private demo fields; the encrypted profile and pickup flag
          // stay exactly as the farmer configured them.
          await run(db, `UPDATE farmer_delivery_profiles SET configured=1,delivery_enabled=1,coverage_mode='pincode',
            preparation_min_minutes=?,preparation_max_minutes=?,delivery_location_consent=1,updated_at=CURRENT_TIMESTAMP
            WHERE farmer_user_id=?`, [20 + index * 5, 75 + index * 8, user.id]);
        } else {
          const encrypted = encryptDeliveryPayload({
            latitude: farmer.latitude,
            longitude: farmer.longitude,
            address: `${index + 1} Demo Farm Road, ${farmer.city}, ${farmer.state} ${farmer.pincode}`,
            ...pickupPayload,
          }, { env: { ...env, DELIVERY_LOCATION_ENCRYPTION_KEY: env.DELIVERY_LOCATION_ENCRYPTION_KEY }, purpose: "farmer-profile" });
          await run(db, `INSERT INTO farmer_delivery_profiles
            (farmer_user_id,configured,delivery_enabled,pickup_enabled,coverage_mode,service_radius_meters,
             preparation_min_minutes,preparation_max_minutes,location_payload_ciphertext,location_payload_nonce,location_payload_tag,key_version,
             delivery_location_consent,updated_at)
            VALUES(?,1,1,?,'pincode',NULL,?,?,?,?,?,1,1,CURRENT_TIMESTAMP)
            ON CONFLICT(farmer_user_id) DO UPDATE SET configured=1,delivery_enabled=1,pickup_enabled=excluded.pickup_enabled,coverage_mode='pincode',
              preparation_min_minutes=excluded.preparation_min_minutes,preparation_max_minutes=excluded.preparation_max_minutes,
              location_payload_ciphertext=excluded.location_payload_ciphertext,location_payload_nonce=excluded.location_payload_nonce,
              location_payload_tag=excluded.location_payload_tag,key_version=1,delivery_location_consent=1,updated_at=CURRENT_TIMESTAMP`,
          [user.id, pickupEnabled ? 1 : 0, 20 + index * 5, 75 + index * 8, encrypted.ciphertext, encrypted.nonce, encrypted.authenticationTag]);
        }
        for (const pin of [farmer.pincode, "500001", "560001", "110001", "400001"]) {
          await run(db, "INSERT OR IGNORE INTO farmer_delivery_pincodes(farmer_user_id,pin_code) VALUES(?,?)", [user.id, pin]);
        }
      }

      for (let index = 0; index < assignments.length; index += 1) {
        const { product, farmerIndex } = assignments[index];
        const farmer = FARMERS[farmerIndex];
        const email = `farmer${farmerIndex + 1}@${DEMO_EMAIL_DOMAIN}`;
        const user = await get(db, "SELECT id FROM users WHERE email=? COLLATE NOCASE", [email]);
        const seedKey = `${OFFER_PREFIX}${farmerIndex + 1}:${product.catalogue_seed_key}`;
        const basePriceMinor = String(product.catalogue_seed_key || '').startsWith('m14:')
          ? getDemoPriceMinor({ catalogueSeedKey: product.catalogue_seed_key, unit: product.unit })
          : Number(product.price_minor);
        const priceMinor = offerPriceMinor(basePriceMinor, farmerIndex, index);
        const quantity = 8 + (index * 7 + farmerIndex * 3) % 73;
        let offer = await get(db, "SELECT id,primary_image_id FROM products WHERE offer_seed_key=?", [seedKey]);
        if (!offer) {
          const inserted = await run(db, `INSERT INTO products
            (name,description,price,image,location,owner_user_id,category_id,price_minor,unit,quantity,available,
             approval_status,attributes_json,normalized_name,normalized_unit,catalogue_product_id,offer_seed_key,updated_at)
            VALUES(?,?,?,NULL,?,?,?,?,?,?,1,'approved',?,?,?,?,?,CURRENT_TIMESTAMP)`,
          [product.name, `${product.description} Demo offer from the fictional ${farmer.farm}.`, priceMinor / 100,
            `${farmer.city}, ${farmer.state}`, user.id, product.category_id, priceMinor, product.unit, quantity,
            product.attributes_json, normalizeProductSearchText(product.name), normalizeProductSearchText(product.unit),
            product.id, seedKey]);
          offer = { id: inserted.lastID, primary_image_id: null };
          offersCreated += 1;
        } else {
          await run(db, "UPDATE products SET price=?,price_minor=?,quantity=?,available=1,approval_status='approved',updated_at=CURRENT_TIMESTAMP WHERE id=?",
            [priceMinor / 100, priceMinor, quantity, offer.id]);
          offersUpdated += 1;
        }
        if (product.storage_key) {
          const imageName = `Demo offer image ${seedKey}`;
          let image = await get(db, "SELECT id FROM product_images WHERE product_id=? AND original_name=?", [offer.id, imageName]);
          if (!image) {
            const sourcePath = await imageStorage.imagePath(product.storage_key);
            if (!sourcePath) throw new Error(`Canonical catalogue image is missing for ${product.catalogue_seed_key}`);
            const stored = await imageStorage.writeImage({
              buffer: await fs.readFile(sourcePath), mimeType: product.mime_type, originalName: imageName,
            });
            createdStorageKeys.push(stored.key);
            const inserted = await run(db, `INSERT INTO product_images
              (product_id,storage_key,original_name,mime_type,file_size,sort_order,source_type,rights_status)
              VALUES(?,?,?,?,?,0,?,'legacy_unverified')`,
            [offer.id, stored.key, imageName, product.mime_type, stored.size, product.source_type || "legacy"]);
            image = { id: inserted.lastID };
            const attribution = await get(db, "SELECT * FROM demo_image_attributions WHERE product_id=? AND product_image_id=?",
              [product.id, product.primary_image_id]);
            if (attribution) {
              await run(db, `INSERT INTO demo_image_attributions
                (product_id,product_image_id,provider,provider_asset_id,original_image_url,source_url,title,creator,creator_url,
                 license,license_version,license_url,attribution_text,verified_source_license_url,original_metadata_json,imported_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              [offer.id, image.id, attribution.provider, attribution.provider_asset_id, attribution.original_image_url,
                attribution.source_url, attribution.title, attribution.creator, attribution.creator_url, attribution.license,
                attribution.license_version, attribution.license_url, attribution.attribution_text,
                attribution.verified_source_license_url, attribution.original_metadata_json, attribution.imported_at]);
            }
          }
          if (!offer.primary_image_id) await run(db, "UPDATE products SET primary_image_id=? WHERE id=?", [image.id, offer.id]);
        }
      }
    });
  } catch (error) {
    for (const key of createdStorageKeys) await imageStorage.removeImage(key).catch(() => {});
    await db.closeAsync().catch(() => {});
    throw error;
  }

  const summary = await get(db, `SELECT COUNT(*) AS offers, COUNT(DISTINCT owner_user_id) AS farmers,
    SUM(CASE WHEN available=1 THEN 1 ELSE 0 END) AS available_offers FROM products WHERE offer_seed_key LIKE ?`, [`${OFFER_PREFIX}%`]);
  const popularCoverage = await get(db, `SELECT COUNT(*) AS products, MIN(offer_count) AS minimum_offers FROM (
    SELECT catalogue_product_id,COUNT(*) AS offer_count FROM products WHERE offer_seed_key LIKE ? GROUP BY catalogue_product_id
  )`, [`${OFFER_PREFIX}%`]);
  await db.closeAsync();
  return { applied: true, usersCreated, offersCreated, offersUpdated, offers: Number(summary.offers || 0),
    farmers: Number(summary.farmers || 0), availableOffers: Number(summary.available_offers || 0),
    catalogueProductsWithOffers: Number(popularCoverage.products || 0), minimumOffersPerProduct: Number(popularCoverage.minimum_offers || 0) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await seedDemoMarketplace({ database: args.database, uploads: args.uploads, apply: args.apply });
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { FARMERS, DEMO_EMAIL_DOMAIN, OFFER_PREFIX, offerAssignments, parseArgs, seedDemoMarketplace };
