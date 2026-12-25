const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const sqlite3 = require("sqlite3").verbose();
const { normalizeProductSearchText } = require("./productSearch");
const { DISCOVERY_INDEX_STATEMENTS } = require("./productDiscoveryQuery");
const {
  CATEGORY_ATTRIBUTE_SCHEMAS,
  CATEGORY_SEEDS,
  normalizeCategoryName,
  slugifyCategory
} = require("./catalogueSchema");

function run(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (error) {
      if (error) reject(error);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}
function all(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows)));
}
function get(db, sql, params = []) {
  return new Promise((resolve, reject) => db.get(sql, params, (error, row) => error ? reject(error) : resolve(row)));
}

async function migrateDatabase(db) {
  await run(db, "PRAGMA foreign_keys = ON");
  // Defence in depth for append-only tables: REPLACE conflict handling can delete
  // a conflicting row without firing DELETE triggers unless recursive triggers are
  // enabled. Foreign-key guards (see migration 21) are the primary protection; this
  // keeps trigger enforcement active even for REPLACE on connections that opt in.
  await run(db, "PRAGMA recursive_triggers = ON");
  await run(db, "PRAGMA busy_timeout = 5000");
  await run(db, "BEGIN IMMEDIATE");
  try {
    await run(db, `CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    const applied = await all(db, "SELECT version FROM schema_migrations");
    const versions = new Set(applied.map((row) => Number(row.version)));

    if (!versions.has(1)) {
      await run(db, `CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL UNIQUE, password TEXT NOT NULL,
        is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        price REAL NOT NULL CHECK (price > 0), image TEXT, location TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), items TEXT NOT NULL,
        total REAL NOT NULL CHECK (total >= 0), status TEXT NOT NULL DEFAULT 'Placed', address TEXT NOT NULL DEFAULT '{}',
        idempotency_key TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TABLE IF NOT EXISTS reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id),
        product_id INTEGER REFERENCES products(id), product_name TEXT NOT NULL DEFAULT '',
        rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5), review TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      const userColumns = new Set((await all(db, "PRAGMA table_info(users)")).map((row) => row.name));
      if (!userColumns.has("is_admin")) await run(db, "ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1))");
      const orderColumns = new Set((await all(db, "PRAGMA table_info(orders)")).map((row) => row.name));
      if (!orderColumns.has("address")) await run(db, "ALTER TABLE orders ADD COLUMN address TEXT NOT NULL DEFAULT '{}'");
      if (!orderColumns.has("idempotency_key")) await run(db, "ALTER TABLE orders ADD COLUMN idempotency_key TEXT");
      const reviewColumns = new Set((await all(db, "PRAGMA table_info(reviews)")).map((row) => row.name));
      if (!reviewColumns.has("product_id")) await run(db, "ALTER TABLE reviews ADD COLUMN product_id INTEGER");
      await run(db, `UPDATE reviews SET product_id = (
        SELECT p.id FROM products p WHERE lower(trim(p.name)) = lower(trim(reviews.product_name)) ORDER BY p.id LIMIT 1
      ) WHERE product_id IS NULL`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(user_id, created_at DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_products_name ON products(name)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_reviews_product_created ON reviews(product_id, created_at DESC)");
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency_key ON orders(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL");
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_nocase ON users(email COLLATE NOCASE)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(1, 'reconcile-marketplace-baseline')");
    }

    if (!versions.has(2)) {
      const userColumns = new Set((await all(db, "PRAGMA table_info(users)")).map((row) => row.name));
      const additions = [
        ["password_hash", "TEXT"],
        ["role", "TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer','farmer','admin','delivery_partner'))"],
        ["status", "TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended'))"],
        ["google_sub", "TEXT"],
        ["phone", "TEXT"],
        ["profile_image_url", "TEXT"],
      ];
      for (const [name, definition] of additions) {
        if (!userColumns.has(name)) await run(db, `ALTER TABLE users ADD COLUMN ${name} ${definition}`);
      }
      await run(db, "UPDATE users SET password_hash = password WHERE password_hash IS NULL AND password IS NOT NULL");
      await run(db, "UPDATE users SET role = CASE WHEN is_admin = 1 THEN 'admin' ELSE 'customer' END");
      await run(db, "UPDATE users SET status = 'active' WHERE status IS NULL OR status = ''");
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role, status)");
      await run(db, `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        refresh_token_hash TEXT NOT NULL UNIQUE,
        csrf_token TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        user_agent TEXT
      )`);
      await run(db, `CREATE TABLE IF NOT EXISTS session_refresh_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_sessions_user_revoked ON sessions(user_id, revoked_at)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_refresh_tokens_session ON session_refresh_tokens(session_id, used_at)");
      await run(db, `CREATE TABLE IF NOT EXISTS oauth_flows (
        state_hash TEXT PRIMARY KEY,
        nonce_hash TEXT NOT NULL,
        code_verifier_ciphertext TEXT NOT NULL,
        intent TEXT NOT NULL CHECK (intent IN ('login','link')),
        user_id INTEGER REFERENCES users(id),
        session_id TEXT REFERENCES sessions(id),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_oauth_flows_expiry ON oauth_flows(expires_at)");
      await run(db, `CREATE TABLE IF NOT EXISTS admin_audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_user_id INTEGER NOT NULL REFERENCES users(id),
        target_user_id INTEGER NOT NULL REFERENCES users(id),
        action TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_logs(created_at DESC)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(2, 'roles-profiles-google-and-server-sessions')");
    }

    if (!versions.has(3)) {
      await run(db, `CREATE TABLE IF NOT EXISTS farmer_applications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        farm_name TEXT NOT NULL DEFAULT '',
        full_name TEXT NOT NULL DEFAULT '',
        contact_phone TEXT NOT NULL DEFAULT '',
        contact_email TEXT,
        farm_description TEXT NOT NULL DEFAULT '',
        farm_address TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT '',
        district TEXT NOT NULL DEFAULT '',
        city_village TEXT NOT NULL DEFAULT '',
        pincode TEXT NOT NULL DEFAULT '',
        latitude REAL CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
        longitude REAL CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180),
        farming_type TEXT CHECK (farming_type IS NULL OR farming_type IN ('individual_farmer','family_owned_farm','farmer_group','agricultural_business')),
        primary_crops TEXT NOT NULL DEFAULT '',
        additional_crop_info TEXT NOT NULL DEFAULT '',
        farm_size REAL CHECK (farm_size IS NULL OR farm_size > 0),
        farm_size_unit TEXT CHECK (farm_size_unit IS NULL OR farm_size_unit IN ('acre','hectare')),
        years_experience INTEGER CHECK (years_experience IS NULL OR years_experience BETWEEN 0 AND 100),
        farming_practices TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending','needs_changes','approved','rejected')),
        submitted_at TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        reviewed_at TEXT,
        reviewer_admin_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
        admin_feedback TEXT,
        rejection_reason TEXT,
        CHECK ((latitude IS NULL AND longitude IS NULL) OR (latitude IS NOT NULL AND longitude IS NOT NULL)),
        CHECK (farm_size IS NULL OR farm_size_unit IS NOT NULL)
      )`);
      await run(db, `CREATE TABLE IF NOT EXISTS farmer_application_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        application_id INTEGER NOT NULL REFERENCES farmer_applications(id) ON DELETE RESTRICT,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        from_status TEXT CHECK (from_status IS NULL OR from_status IN ('draft','pending','needs_changes','approved','rejected')),
        to_status TEXT NOT NULL CHECK (to_status IN ('draft','pending','needs_changes','approved','rejected')),
        event_type TEXT NOT NULL CHECK (event_type IN ('created','saved','submitted','reopened','approved','changes_requested','rejected')),
        actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        actor_role TEXT NOT NULL CHECK (actor_role IN ('customer','farmer','admin','delivery_partner')),
        comments TEXT,
        application_snapshot_json TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_farmer_applications_status_updated ON farmer_applications(status, updated_at DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_farmer_applications_location ON farmer_applications(state, district, city_village)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_farmer_application_events_app_created ON farmer_application_events(application_id, created_at DESC, id DESC)");
      await run(db, `CREATE TRIGGER IF NOT EXISTS farmer_application_events_no_update
        BEFORE UPDATE ON farmer_application_events BEGIN
          SELECT RAISE(ABORT, 'farmer application history is immutable');
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS farmer_application_events_no_delete
        BEFORE DELETE ON farmer_application_events BEGIN
          SELECT RAISE(ABORT, 'farmer application history is immutable');
        END`);
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(3, 'farmer-onboarding-and-verification')");
    }

    if (!versions.has(4)) {
      const columns = new Set((await all(db, "PRAGMA table_info(products)")).map((row) => row.name));
      await run(db, `CREATE TABLE IF NOT EXISTS product_categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        normalized_name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      const additions = [
        ["owner_user_id", "INTEGER REFERENCES users(id) ON DELETE RESTRICT"],
        ["category_id", "INTEGER REFERENCES product_categories(id) ON DELETE SET NULL"],
        ["price_minor", "INTEGER"], ["unit", "TEXT NOT NULL DEFAULT 'kg'"],
        ["quantity", "INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0)"],
        ["harvest_date", "TEXT"], ["available", "INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0,1))"],
        ["approval_status", "TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending','approved','rejected'))"],
        ["primary_image_id", "INTEGER REFERENCES product_images(id) ON DELETE SET NULL"], ["moderation_reason", "TEXT"],
        ["reviewed_by", "INTEGER REFERENCES users(id) ON DELETE RESTRICT"], ["reviewed_at", "TEXT"],
        ["updated_at", "TEXT NOT NULL DEFAULT ''"]
      ];
      for (const [name, definition] of additions) if (!columns.has(name)) await run(db, `ALTER TABLE products ADD COLUMN ${name} ${definition}`);
      await run(db, "UPDATE products SET updated_at=created_at WHERE updated_at='' OR updated_at IS NULL");
      await run(db, "UPDATE products SET price_minor=CAST(ROUND(price*100) AS INTEGER) WHERE price_minor IS NULL");
      await run(db, `CREATE TABLE IF NOT EXISTS product_images (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        storage_key TEXT NOT NULL UNIQUE,
        original_name TEXT NOT NULL DEFAULT '',
        mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp')),
        file_size INTEGER NOT NULL CHECK (file_size BETWEEN 1 AND 5242880),
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TABLE IF NOT EXISTS product_moderation_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        admin_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        previous_status TEXT CHECK (previous_status IS NULL OR previous_status IN ('pending','approved','rejected')),
        new_status TEXT NOT NULL CHECK (new_status IN ('pending','approved','rejected')),
        reason TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE TRIGGER IF NOT EXISTS product_moderation_no_update BEFORE UPDATE ON product_moderation_history BEGIN SELECT RAISE(ABORT, 'moderation history is immutable'); END");
      await run(db, "CREATE TRIGGER IF NOT EXISTS product_moderation_no_delete BEFORE DELETE ON product_moderation_history BEGIN SELECT RAISE(ABORT, 'moderation history is immutable'); END");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_products_public ON products(approval_status,available,category_id,id DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_products_owner ON products(owner_user_id,updated_at DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_product_images_product ON product_images(product_id,sort_order,id)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_product_moderation_product ON product_moderation_history(product_id,created_at DESC,id DESC)");
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_normalized ON product_categories(normalized_name)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(4, 'product-management-and-moderation')");
    }

    if (!versions.has(5)) {
      await run(db, `CREATE TABLE IF NOT EXISTS product_submission_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        event_type TEXT NOT NULL CHECK (event_type IN ('resubmitted')),
        previous_status TEXT NOT NULL CHECK (previous_status IN ('pending','approved','rejected')),
        new_status TEXT NOT NULL CHECK (new_status IN ('pending','approved','rejected')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE TRIGGER IF NOT EXISTS product_submission_events_no_update\n        BEFORE UPDATE ON product_submission_events BEGIN\n          SELECT RAISE(ABORT, 'product submission history is immutable');\n        END");
      await run(db, "CREATE TRIGGER IF NOT EXISTS product_submission_events_no_delete\n        BEFORE DELETE ON product_submission_events BEGIN\n          SELECT RAISE(ABORT, 'product submission history is immutable');\n        END");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_product_submissions_product ON product_submission_events(product_id, created_at DESC, id DESC)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(5, 'farmer-product-resubmission-history')");
    }

    if (!versions.has(6)) {
      const columns = await all(db, "PRAGMA table_info(products)");
      if (!columns.some((column) => column.name === "archived_at")) {
        await run(db, "ALTER TABLE products ADD COLUMN archived_at TEXT");
      }
      await run(db, "CREATE INDEX IF NOT EXISTS idx_products_archived ON products(archived_at)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(6, 'product-archival-for-audited-listings')");
    }

    if (!versions.has(7)) {
      // Additive audit snapshots for farmer-submitted changes to approved listings.
      // Existing product and order rows are left untouched.
      await run(db, `CREATE TABLE IF NOT EXISTS product_content_submissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        change_type TEXT NOT NULL CHECK (change_type IN ('content_edit','image_added','image_removed','primary_image_changed','resubmitted')),
        previous_status TEXT CHECK (previous_status IS NULL OR previous_status IN ('pending','approved','rejected')),
        new_status TEXT NOT NULL CHECK (new_status IN ('pending','approved','rejected')),
        content_snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_product_content_submissions_product ON product_content_submissions(product_id,created_at DESC,id DESC)");
      await run(db, "CREATE TRIGGER IF NOT EXISTS product_content_submissions_no_update BEFORE UPDATE ON product_content_submissions BEGIN SELECT RAISE(ABORT, 'product content submissions are immutable'); END");
      await run(db, "CREATE TRIGGER IF NOT EXISTS product_content_submissions_no_delete BEFORE DELETE ON product_content_submissions BEGIN SELECT RAISE(ABORT, 'product content submissions are immutable'); END");
      await run(db, `CREATE TABLE IF NOT EXISTS legacy_inventory_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        admin_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        previous_quantity INTEGER NOT NULL CHECK (previous_quantity >= 0),
        new_quantity INTEGER NOT NULL CHECK (new_quantity >= 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_legacy_inventory_events_product ON legacy_inventory_events(product_id,created_at DESC,id DESC)");
      await run(db, "CREATE TRIGGER IF NOT EXISTS legacy_inventory_events_no_update BEFORE UPDATE ON legacy_inventory_events BEGIN SELECT RAISE(ABORT, 'legacy inventory history is immutable'); END");
      await run(db, "CREATE TRIGGER IF NOT EXISTS legacy_inventory_events_no_delete BEFORE DELETE ON legacy_inventory_events BEGIN SELECT RAISE(ABORT, 'legacy inventory history is immutable'); END");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(7, 'product-content-submission-snapshots')");
    }

    if (!versions.has(8)) {
      // One review per customer per product is guaranteed by the database, not only by the
      // application-level check inside the review transaction. Historical duplicates are
      // reported instead of being deleted, so an operator can resolve them deliberately.
      const duplicates = await all(db, "SELECT product_id, user_id, COUNT(*) AS count FROM reviews WHERE product_id IS NOT NULL GROUP BY product_id, user_id HAVING count > 1 LIMIT 5");
      if (duplicates.length > 0) {
        const pairs = duplicates.map((row) => `product ${row.product_id}/user ${row.user_id} (${row.count} reviews)`).join(", ");
        throw new Error(`Migration 8 blocked: duplicate reviews already exist (${pairs}). Resolve them manually; no review was deleted.`);
      }
      // product_id is nullable for legacy review rows, so the uniqueness guarantee is a
      // partial index over rows that can actually be linked to a product.
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_product_user ON reviews(product_id, user_id) WHERE product_id IS NOT NULL");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(8, 'review-eligibility-and-uniqueness')");
    }

    if (!versions.has(9)) {
      // Additive lookup indexes only. No table, column or row is rewritten: M5 discovery and
      // price comparison reads approved farmer directory locations and product rows.
      await run(db, "CREATE INDEX IF NOT EXISTS idx_farmer_applications_discovery ON farmer_applications(status, city_village, district, state)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_farmer_applications_coordinates ON farmer_applications(status, latitude, longitude)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_products_comparison ON products(approval_status, available, category_id, unit, price_minor)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(9, 'nearby-farmer-discovery-and-price-comparison-indexes')");
    }

    if (!versions.has(10)) {
      // M5.1 directory consent. Existing farmer rows must default to private: DEFAULT 0 is
      // applied to every existing row and no UPDATE publishes existing applications.
      const columns = new Set((await all(db, "PRAGMA table_info(farmer_applications)")).map((row) => row.name));
      if (!columns.has("directory_consent")) {
        await run(db, "ALTER TABLE farmer_applications ADD COLUMN directory_consent INTEGER NOT NULL DEFAULT 0 CHECK (directory_consent IN (0,1))");
      }
      if (!columns.has("directory_consent_updated_at")) {
        await run(db, "ALTER TABLE farmer_applications ADD COLUMN directory_consent_updated_at TEXT");
      }
      await run(db, "CREATE INDEX IF NOT EXISTS idx_farmer_applications_directory ON farmer_applications(directory_consent, status)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(10, 'farmer-directory-consent')");
    }

    if (!versions.has(11)) {
      const columns = new Set((await all(db, "PRAGMA table_info(products)")).map((row) => row.name));
      if (!columns.has("normalized_name")) await run(db, "ALTER TABLE products ADD COLUMN normalized_name TEXT NOT NULL DEFAULT ''");
      if (!columns.has("normalized_unit")) await run(db, "ALTER TABLE products ADD COLUMN normalized_unit TEXT NOT NULL DEFAULT ''");

      let lastId = 0;
      while (true) {
        const rows = await all(db, "SELECT id,name,unit FROM products WHERE id>? ORDER BY id LIMIT 500", [lastId]);
        if (rows.length === 0) break;
        for (const row of rows) {
          await run(db, "UPDATE products SET normalized_name=?,normalized_unit=? WHERE id=?", [
            normalizeProductSearchText(row.name),
            normalizeProductSearchText(row.unit || "kg"),
            row.id,
          ]);
        }
        lastId = rows[rows.length - 1].id;
      }

      await run(db, "CREATE INDEX IF NOT EXISTS idx_products_normalized_comparison ON products(normalized_name,category_id,normalized_unit,approval_status,available,price_minor)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(11, 'unicode-normalized-product-comparison-keys')");
    }

    if (!versions.has(12)) {
      const categoryColumns = new Set((await all(db, "PRAGMA table_info(product_categories)")).map((row) => row.name));
      const categoryAdditions = [
        ["slug", "TEXT NOT NULL DEFAULT ''"],
        ["parent_id", "INTEGER REFERENCES product_categories(id) ON DELETE RESTRICT"],
        ["display_order", "INTEGER NOT NULL DEFAULT 0 CHECK (display_order >= 0)"],
        ["attribute_schema_json", "TEXT NOT NULL DEFAULT '[]'"],
        ["updated_at", "TEXT NOT NULL DEFAULT ''"]
      ];
      for (const [name, definition] of categoryAdditions) {
        if (!categoryColumns.has(name)) await run(db, `ALTER TABLE product_categories ADD COLUMN ${name} ${definition}`);
      }
      await run(db, "UPDATE product_categories SET updated_at=created_at WHERE updated_at='' OR updated_at IS NULL");

      const productsColumns = new Set((await all(db, "PRAGMA table_info(products)")).map((row) => row.name));
      if (!productsColumns.has("attributes_json")) await run(db, "ALTER TABLE products ADD COLUMN attributes_json TEXT NOT NULL DEFAULT '{}'");
      if (!productsColumns.has("primary_external_image_id")) await run(db, "ALTER TABLE products ADD COLUMN primary_external_image_id INTEGER REFERENCES provider_images(id) ON DELETE SET NULL");

      const imageColumns = new Set((await all(db, "PRAGMA table_info(product_images)")).map((row) => row.name));
      const imageAdditions = [
        ["source_type", "TEXT NOT NULL DEFAULT 'legacy' CHECK (source_type IN ('legacy','farmer_upload'))"],
        ["rights_status", "TEXT NOT NULL DEFAULT 'legacy_unverified' CHECK (rights_status IN ('legacy_unverified','farmer_attested','admin_verified','rejected'))"],
        ["rights_asserted_by", "INTEGER REFERENCES users(id) ON DELETE RESTRICT"],
        ["rights_asserted_at", "TEXT"],
        ["rights_reviewed_by", "INTEGER REFERENCES users(id) ON DELETE RESTRICT"],
        ["rights_reviewed_at", "TEXT"],
        ["rights_source_url", "TEXT"],
        ["rights_license_name", "TEXT"],
        ["rights_license_url", "TEXT"],
        ["rights_attribution_text", "TEXT"],
        ["rights_attribution_url", "TEXT"]
      ];
      for (const [name, definition] of imageAdditions) {
        if (!imageColumns.has(name)) await run(db, `ALTER TABLE product_images ADD COLUMN ${name} ${definition}`);
      }

      const existingCategories = await all(db, "SELECT id,name,slug FROM product_categories ORDER BY id");
      const usedSlugs = new Set();
      for (const category of existingCategories) {
        const base = slugifyCategory(category.name);
        let slug = base;
        if (usedSlugs.has(slug)) slug = `${base.slice(0, 70)}-${category.id}`;
        while (usedSlugs.has(slug)) slug = `${base.slice(0, 65)}-${category.id}-${usedSlugs.size}`;
        usedSlugs.add(slug);
        if (category.slug !== slug) await run(db, "UPDATE product_categories SET slug=? WHERE id=?", [slug, category.id]);
      }
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_product_categories_slug ON product_categories(slug)");

      await run(db, `CREATE TABLE IF NOT EXISTS provider_images (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
        category_id INTEGER REFERENCES product_categories(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK (provider IN ('pexels')),
        provider_asset_id TEXT NOT NULL,
        image_url TEXT NOT NULL,
        source_url TEXT NOT NULL,
        creator TEXT NOT NULL,
        attribution_text TEXT NOT NULL,
        attribution_url TEXT NOT NULL,
        license_name TEXT NOT NULL,
        license_url TEXT NOT NULL,
        retrieved_at TEXT NOT NULL,
        imported_by INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK ((product_id IS NOT NULL AND category_id IS NULL) OR (product_id IS NULL AND category_id IS NOT NULL))
      )`);
      const updatedCategoryColumns = new Set((await all(db, "PRAGMA table_info(product_categories)")).map((row) => row.name));
      if (!updatedCategoryColumns.has("image_external_id")) {
        await run(db, "ALTER TABLE product_categories ADD COLUMN image_external_id INTEGER REFERENCES provider_images(id) ON DELETE SET NULL");
      }
      await run(db, "CREATE INDEX IF NOT EXISTS idx_provider_images_product ON provider_images(product_id,sort_order,id)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_provider_images_category ON provider_images(category_id,id)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_products_external_image ON products(primary_external_image_id)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_product_categories_parent_order ON product_categories(parent_id,active,display_order,id)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_products_attributes_category ON products(category_id,approval_status,available,id DESC)");

      await run(db, `CREATE TABLE IF NOT EXISTS category_admin_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category_id INTEGER NOT NULL,
        admin_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        action TEXT NOT NULL CHECK (action IN ('created','updated','deleted','image_selected','image_removed')),
        before_json TEXT,
        after_json TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS category_admin_events_no_update
        BEFORE UPDATE ON category_admin_events BEGIN SELECT RAISE(ABORT, 'category history is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS category_admin_events_no_delete
        BEFORE DELETE ON category_admin_events BEGIN SELECT RAISE(ABORT, 'category history is immutable'); END`);
      await run(db, `CREATE TABLE IF NOT EXISTS image_rights_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_image_id INTEGER,
        actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        action TEXT NOT NULL CHECK (action IN ('farmer_attested','admin_reviewed')),
        before_json TEXT,
        after_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS image_rights_events_no_update
        BEFORE UPDATE ON image_rights_events BEGIN SELECT RAISE(ABORT, 'image rights history is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS image_rights_events_no_delete
        BEFORE DELETE ON image_rights_events BEGIN SELECT RAISE(ABORT, 'image rights history is immutable'); END`);
      await run(db, `CREATE TABLE IF NOT EXISTS product_image_order_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL,
        actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        before_json TEXT NOT NULL,
        after_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS product_image_order_events_no_update
        BEFORE UPDATE ON product_image_order_events BEGIN SELECT RAISE(ABORT, 'image ordering history is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS product_image_order_events_no_delete
        BEFORE DELETE ON product_image_order_events BEGIN SELECT RAISE(ABORT, 'image ordering history is immutable'); END`);

      const categoryIds = new Map((await all(db, "SELECT id,name,normalized_name FROM product_categories")).map((row) => [row.normalized_name, row.id]));
      for (const seed of CATEGORY_SEEDS) {
        const normalized = normalizeCategoryName(seed.name);
        let id = categoryIds.get(normalized);
        if (!id) {
          let slug = seed.slug;
          let suffix = 1;
          while ((await all(db, "SELECT id FROM product_categories WHERE slug=?", [slug])).length > 0) {
            slug = `${seed.slug.slice(0, 72)}-${suffix++}`;
          }
          const schema = CATEGORY_ATTRIBUTE_SCHEMAS[seed.slug] || [];
          const parentId = seed.parent ? categoryIds.get(normalizeCategoryName(seed.parent)) : null;
          const inserted = await run(db, `INSERT INTO product_categories
            (name,normalized_name,description,active,slug,parent_id,display_order,attribute_schema_json,updated_at)
            VALUES(?,?,'',1,?,?,?,?,CURRENT_TIMESTAMP)`,
          [seed.name, normalized, slug, parentId, seed.order, JSON.stringify(schema)]);
          id = inserted.lastID;
          categoryIds.set(normalized, id);
        }
      }
      const fallbackCategory = categoryIds.get(normalizeCategoryName("Other Farm Products"));
      await run(db, "UPDATE products SET category_id=? WHERE category_id IS NULL", [fallbackCategory]);
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(12, 'dynamic-categories-attributes-and-image-sources')");
    }

    if (!versions.has(13)) {
      await run(db, `CREATE TABLE IF NOT EXISTS customer_wishlist (
        customer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(customer_id, product_id)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_wishlist_product ON customer_wishlist(product_id, customer_id)");
      await run(db, `CREATE TABLE IF NOT EXISTS customer_recent_views (
        customer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        viewed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(customer_id, product_id)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_recent_views_customer_time ON customer_recent_views(customer_id,viewed_at DESC,product_id DESC)");
      await run(db, `CREATE TABLE IF NOT EXISTS product_view_activity (
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        customer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        viewed_day TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(product_id,customer_id,viewed_day)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_product_view_activity_window ON product_view_activity(viewed_day,product_id,customer_id)");
      await run(db, `CREATE TABLE IF NOT EXISTS featured_products (
        product_id INTEGER PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
        featured_by INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        sort_order INTEGER NOT NULL CHECK(sort_order BETWEEN 0 AND 11),
        featured_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(sort_order)
      )`);
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(13, 'customer-discovery-wishlist-and-featured-products')");
    }

    if (!versions.has(14)) {
      // Server-issued, short-lived capabilities for product-view recording. Only a
      // digest is stored; raw tokens exist solely in the issuing response and the
      // product-detail client. The additive table is safe for existing databases.
      await run(db, `CREATE TABLE IF NOT EXISTS product_view_tokens (
        token_hash TEXT PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_product_view_tokens_customer_expiry ON product_view_tokens(customer_id,expires_at)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(14, 'single-use-product-view-tokens')");
    }

    if (!versions.has(15)) {
      // M9 farmer analytics aggregates orders by creation time before attributing lines
      // to product owners. Orders previously had no created_at-leading index: the only
      // order index is (user_id, created_at), which cannot serve a date-range scan for a
      // farmer. This additive index removes that full-table scan; no row is rewritten.
      await run(db, "CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at, id)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(15, 'farmer-analytics-order-date-index')");
    }

    if (!versions.has(16)) {
      // Openverse-imported demo images are stored through the existing private image
      // storage and authorization path. Keep the provider's complete source/licence
      // record alongside the local image without rewriting product_images or provider_images.
      await run(db, `CREATE TABLE IF NOT EXISTS demo_image_attributions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        product_image_id INTEGER NOT NULL UNIQUE REFERENCES product_images(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK(provider IN ('openverse','wikimedia-commons')),
        provider_asset_id TEXT NOT NULL,
        original_image_url TEXT NOT NULL,
        source_url TEXT NOT NULL,
        title TEXT NOT NULL,
        creator TEXT NOT NULL,
        creator_url TEXT,
        license TEXT NOT NULL CHECK(license IN ('cc0','pdm','by','by-sa','public-domain')),
        license_version TEXT NOT NULL,
        license_url TEXT NOT NULL,
        attribution_text TEXT NOT NULL,
        verified_source_license_url TEXT NOT NULL,
        original_metadata_json TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        UNIQUE(product_id,provider_asset_id)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_demo_image_attributions_product ON demo_image_attributions(product_id,product_image_id)");
      await run(db, `CREATE TRIGGER IF NOT EXISTS demo_image_attributions_product_match
        BEFORE INSERT ON demo_image_attributions
        WHEN NOT EXISTS (SELECT 1 FROM product_images WHERE id=NEW.product_image_id AND product_id=NEW.product_id)
        BEGIN SELECT RAISE(ABORT, 'demo image attribution must match its product image'); END`);
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(16, 'openverse-demo-image-attribution-records')");
    }

    if (!versions.has(17)) {
      // Expand the additive demo attribution record to retain Commons provider and
      // share-alike/public-domain licence identities for databases created earlier.
      await run(db, "DROP TRIGGER IF EXISTS demo_image_attributions_product_match");
      await run(db, `CREATE TABLE demo_image_attributions_v17 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        product_image_id INTEGER NOT NULL UNIQUE REFERENCES product_images(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK(provider IN ('openverse','wikimedia-commons')),
        provider_asset_id TEXT NOT NULL,
        original_image_url TEXT NOT NULL,
        source_url TEXT NOT NULL,
        title TEXT NOT NULL,
        creator TEXT NOT NULL,
        creator_url TEXT,
        license TEXT NOT NULL CHECK(license IN ('cc0','pdm','by','by-sa','public-domain')),
        license_version TEXT NOT NULL,
        license_url TEXT NOT NULL,
        attribution_text TEXT NOT NULL,
        verified_source_license_url TEXT NOT NULL,
        original_metadata_json TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        UNIQUE(product_id,provider_asset_id)
      )`);
      await run(db, `INSERT INTO demo_image_attributions_v17
        SELECT id,product_id,product_image_id,provider,provider_asset_id,original_image_url,source_url,title,creator,creator_url,
        license,license_version,license_url,attribution_text,verified_source_license_url,original_metadata_json,imported_at
        FROM demo_image_attributions`);
      await run(db, "DROP TABLE demo_image_attributions");
      await run(db, "ALTER TABLE demo_image_attributions_v17 RENAME TO demo_image_attributions");
      await run(db, "CREATE INDEX idx_demo_image_attributions_product ON demo_image_attributions(product_id,product_image_id)");
      await run(db, `CREATE TRIGGER demo_image_attributions_product_match
        BEFORE INSERT ON demo_image_attributions
        WHEN NOT EXISTS (SELECT 1 FROM product_images WHERE id=NEW.product_image_id AND product_id=NEW.product_id)
        BEGIN SELECT RAISE(ABORT, 'demo image attribution must match its product image'); END`);
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(17, 'commons-demo-image-attribution-records')");
    }

    if (!versions.has(18)) {
      // Opaque public farmer identifiers. The internal ids (users.id, farmer_applications.id)
      // stay internal; this column is a public lookup key only and grants no ownership,
      // authorization or account access. Existing applications receive a stable v4 UUID, and
      // the guarded backfill can never change an identifier that already exists.
      const applicationColumns = new Set((await all(db, "PRAGMA table_info(farmer_applications)")).map((row) => row.name));
      if (!applicationColumns.has("public_id")) {
        await run(db, "ALTER TABLE farmer_applications ADD COLUMN public_id TEXT");
      }

      // Chunked like migration 11 so memory stays bounded regardless of table size.
      let lastApplicationId = 0;
      while (true) {
        const rows = await all(db,
          "SELECT id FROM farmer_applications WHERE id>? AND (public_id IS NULL OR public_id='') ORDER BY id LIMIT 500",
          [lastApplicationId]);
        if (rows.length === 0) break;
        for (const row of rows) {
          await run(db,
            "UPDATE farmer_applications SET public_id=? WHERE id=? AND (public_id IS NULL OR public_id='')",
            [crypto.randomUUID(), row.id]);
        }
        lastApplicationId = rows[rows.length - 1].id;
      }

      // SQLite UNIQUE indexes treat NULLs as distinct, so this allows rows created out of band
      // to remain without a public id (fail closed: no public URL) while guaranteeing that no
      // two farms can ever share one.
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_farmer_applications_public_id ON farmer_applications(public_id)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(18, 'opaque-public-farmer-identifiers')");
    }

    if (!versions.has(19)) {
      // M1.1.3 Milestone 1: order lifecycle, payment status and inventory
      // reservations. Additive columns only: the orders table is not rebuilt, so
      // ids, foreign keys, JSON line items, address snapshots and totals are all
      // preserved. Existing orders become `legacy = 1` below and are never
      // expired, restocked, counted as revenue or used to authorise a review.
      const orderColumns = new Set((await all(db, "PRAGMA table_info(orders)")).map((row) => row.name));
      const additions = [
        ["payment_status", "TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending','paid','failed','refunded'))"],
        ["payment_provider", "TEXT"],
        ["payment_reference", "TEXT"],
        ["paid_at", "TEXT"],
        ["reservation_expires_at", "TEXT"],
        ["inventory_reserved", "INTEGER NOT NULL DEFAULT 0 CHECK (inventory_reserved IN (0,1))"],
        ["stock_restored_at", "TEXT"],
        ["cancelled_at", "TEXT"],
        ["expired_at", "TEXT"],
        ["legacy", "INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0,1))"],
      ];
      for (const [name, definition] of additions) {
        if (!orderColumns.has(name)) await run(db, `ALTER TABLE orders ADD COLUMN ${name} ${definition}`);
      }

      // No inference is attempted for historical orders: their payment and
      // reservation history is unknown, so they are explicitly classified as
      // legacy rather than guessed into a lifecycle state.
      await run(db, "UPDATE orders SET legacy = 1 WHERE legacy = 0");

      // The expiry worker scans only live reservations, so a partial index keeps
      // that sweep cheap regardless of order volume.
      await run(db, "CREATE INDEX IF NOT EXISTS idx_orders_reservation_expiry ON orders(reservation_expires_at, id) WHERE inventory_reserved = 1");

      // Idempotent payment-event ledger for the future gateway webhook. Nothing
      // writes to it in this milestone except the internal payment seam; no card
      // or bank data is stored, only the provider reference and amount.
      await run(db, `CREATE TABLE IF NOT EXISTS payment_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        provider TEXT NOT NULL,
        provider_event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payment_status TEXT NOT NULL CHECK (payment_status IN ('pending','paid','failed','refunded')),
        amount_minor INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(provider, provider_event_id)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_events_order ON payment_events(order_id)");
      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(19, 'order-lifecycle-reservations-and-payment-status')");
    }

    if (!versions.has(20)) {
      // M1.1.3 audit remediation: explicit inventory reservations, automatic
      // sold-out tracking, currency and a complete append-only payment ledger.
      //
      // `products.quantity` remains the purchasable (available, unreserved)
      // quantity. `reserved_quantity` is the committed quantity of live unpaid
      // reservations. The two add up to physical/on-hand stock. Existing rows
      // keep their current quantity and receive reserved_quantity = 0 unless an
      // active reservation can be derived from an order; no stock is restored,
      // re-reserved or otherwise invented.
      const productColumns = new Set((await all(db, "PRAGMA table_info(products)")).map((row) => row.name));
      if (!productColumns.has("reserved_quantity")) {
        await run(db, "ALTER TABLE products ADD COLUMN reserved_quantity INTEGER NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0)");
      }
      if (!productColumns.has("auto_sold_out")) {
        await run(db, "ALTER TABLE products ADD COLUMN auto_sold_out INTEGER NOT NULL DEFAULT 0 CHECK (auto_sold_out IN (0,1))");
      }

      // A historical zero quantity/zero availability pair cannot reliably be
      // classified as automatic or intentional, so auto_sold_out is deliberately
      // not inferred. New checkouts set it; releases can therefore only clear a
      // marker this migration can trust.
      const reservationRows = await all(db, `
        SELECT COALESCE(json_extract(item.value,'$.productId'), json_extract(item.value,'$.id')) AS product_id,
               COALESCE(json_extract(item.value,'$.qty'), json_extract(item.value,'$.quantity')) AS qty
          FROM orders o
          JOIN json_each(CASE WHEN json_valid(o.items) THEN
            CASE WHEN json_type(o.items)='object' THEN COALESCE(json_extract(o.items,'$.items'),'[]') ELSE o.items END
            ELSE '[]' END) item
         WHERE o.inventory_reserved = 1
           AND o.status = 'pending_payment'
           AND o.payment_status = 'pending'
           AND o.legacy = 0
           AND o.reservation_expires_at IS NOT NULL`);
      const reservedByProduct = new Map();
      for (const row of reservationRows) {
        const productId = Number(row.product_id);
        const qty = Number(row.qty);
        if (!Number.isSafeInteger(productId) || productId < 1) continue;
        if (!Number.isSafeInteger(qty) || qty < 1) continue;
        reservedByProduct.set(productId, (reservedByProduct.get(productId) || 0) + qty);
      }
      for (const [productId, reserved] of reservedByProduct) {
        if (!Number.isSafeInteger(reserved) || reserved < 0) {
          throw new Error(`Unable to backfill reserved quantity for product ${productId}`);
        }
        await run(db, "UPDATE products SET reserved_quantity = ? WHERE id = ?", [reserved, productId]);
      }

      // Orders carry the currency their integer minor-unit total is expressed in.
      // Existing orders were created in INR; the default preserves that meaning
      // without fabricating a payment. The provider payment-intent/order id is
      // separate from the provider event id and from the provider payment
      // reference so the three identities cannot be conflated.
      const orderColumns = new Set((await all(db, "PRAGMA table_info(orders)")).map((row) => row.name));
      if (!orderColumns.has("currency")) {
        await run(db, "ALTER TABLE orders ADD COLUMN currency TEXT NOT NULL DEFAULT 'INR' CHECK (length(currency) = 3 AND currency = upper(currency))");
      }
      if (!orderColumns.has("payment_intent_id")) {
        await run(db, "ALTER TABLE orders ADD COLUMN payment_intent_id TEXT");
      }

      // Expand the existing ledger in place so every historical payment event is
      // preserved. Migration 19 inserted a row only after a successful order
      // transition, so those rows are classified as applied; their verification
      // time, intent id and provider payment reference remain unknown (NULL)
      // rather than being invented.
      const paymentColumns = new Set((await all(db, "PRAGMA table_info(payment_events)")).map((row) => row.name));
      const paymentAdditions = [
        ["currency", "TEXT NOT NULL DEFAULT 'INR' CHECK (length(currency) = 3 AND currency = upper(currency))"],
        ["provider_payment_reference", "TEXT"],
        ["provider_payment_intent_id", "TEXT"],
        ["verified_at", "TEXT"],
        ["received_at", "TEXT"],
        ["order_status_at_receipt", "TEXT"],
        ["payment_status_at_receipt", "TEXT"],
        ["processing_outcome", "TEXT NOT NULL DEFAULT 'applied' CHECK (processing_outcome IN ('applied','duplicate','needs_reconciliation','rejected'))"],
        ["reconciliation_required", "INTEGER NOT NULL DEFAULT 0 CHECK (reconciliation_required IN (0,1))"],
        ["conflict_reason", "TEXT"],
        ["applied_at", "TEXT"],
      ];
      for (const [name, definition] of paymentAdditions) {
        if (!paymentColumns.has(name)) await run(db, `ALTER TABLE payment_events ADD COLUMN ${name} ${definition}`);
      }
      await run(db, "UPDATE payment_events SET received_at = created_at WHERE received_at IS NULL");
      await run(db, "UPDATE payment_events SET applied_at = created_at WHERE processing_outcome = 'applied' AND applied_at IS NULL");

      await run(db, "CREATE INDEX IF NOT EXISTS idx_orders_payment_intent ON orders(payment_intent_id) WHERE payment_intent_id IS NOT NULL");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_events_provider_reference ON payment_events(provider, provider_payment_reference) WHERE provider_payment_reference IS NOT NULL");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_events_provider_intent ON payment_events(provider, provider_payment_intent_id) WHERE provider_payment_intent_id IS NOT NULL");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_events_outcome ON payment_events(processing_outcome, created_at DESC, id DESC)");

      // Append-only enforcement. The ledger is evidence, not mutable state:
      // every delivery/outcome is a separate immutable row, and processing
      // metadata is written once at insert time.
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_events_no_update
        BEFORE UPDATE ON payment_events BEGIN
          SELECT RAISE(ABORT, 'payment events are append-only: UPDATE is not allowed');
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_events_no_delete
        BEFORE DELETE ON payment_events BEGIN
          SELECT RAISE(ABORT, 'payment events are append-only: DELETE is not allowed');
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_events_validate_insert
        BEFORE INSERT ON payment_events
        WHEN NEW.amount_minor IS NULL
          OR typeof(NEW.amount_minor) <> 'integer'
          OR NEW.amount_minor < 0
          OR NEW.amount_minor > 9007199254740991
          OR NEW.currency IS NULL
          OR NEW.currency NOT GLOB '[A-Z][A-Z][A-Z]'
          OR NEW.provider_payment_intent_id IS NULL
          OR trim(NEW.provider_payment_intent_id) = ''
          OR NEW.provider_payment_reference IS NULL
          OR trim(NEW.provider_payment_reference) = ''
        BEGIN
          SELECT RAISE(ABORT, 'payment events require a safe integer amount, currency and provider payment identities');
        END`);

      // A verified event whose internal order id is unknown still must not be
      // discarded. It is preserved in a companion append-only ledger for manual
      // reconciliation; no order is fabricated and no stock is touched.
      await run(db, `CREATE TABLE IF NOT EXISTS unmatched_payment_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        provider_event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payment_status TEXT NOT NULL CHECK (payment_status IN ('pending','paid','failed','refunded')),
        amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0 AND amount_minor <= 9007199254740991),
        currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency = upper(currency)),
        provider_payment_intent_id TEXT NOT NULL,
        provider_payment_reference TEXT NOT NULL,
        verified_at TEXT,
        received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        processing_outcome TEXT NOT NULL DEFAULT 'needs_reconciliation' CHECK (processing_outcome IN ('applied','duplicate','needs_reconciliation','rejected')),
        reconciliation_required INTEGER NOT NULL DEFAULT 1 CHECK (reconciliation_required IN (0,1)),
        conflict_reason TEXT NOT NULL,
        applied_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(provider, provider_event_id)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_unmatched_payment_events_intent ON unmatched_payment_events(provider, provider_payment_intent_id)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_unmatched_payment_events_outcome ON unmatched_payment_events(processing_outcome, created_at DESC, id DESC)");
      await run(db, `CREATE TRIGGER IF NOT EXISTS unmatched_payment_events_no_update
        BEFORE UPDATE ON unmatched_payment_events BEGIN
          SELECT RAISE(ABORT, 'unmatched payment events are append-only: UPDATE is not allowed');
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS unmatched_payment_events_no_delete
        BEFORE DELETE ON unmatched_payment_events BEGIN
          SELECT RAISE(ABORT, 'unmatched payment events are append-only: DELETE is not allowed');
        END`);

      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(20, 'payment-ledger-and-explicit-reservations')");
    }

    if (!versions.has(21)) {
      // M1.2 audit remediation. This migration is additive: no existing order, item
      // JSON, payment-evidence row or reservation is rewritten by inference.
      //
      // It introduces:
      //   * a canonical provider registry (unknown providers cannot enter the seam),
      //   * immutable provider-event ingestion evidence committed before application,
      //   * append-only processing outcomes, reconciliation and refund records,
      //   * provider payment-intent/order bindings with database uniqueness,
      //   * a central foreign-key evidence guard that makes REPLACE unable to delete
      //     financial evidence even when recursive triggers are disabled,
      //   * strict reservation backfill that accepts only real JSON integers.

      // 1. Canonical provider registry. Historical providers are preserved as
      // inactive identities so old evidence stays valid without making an unknown
      // provider usable by the live seam.
      await run(db, `CREATE TABLE IF NOT EXISTS payment_providers (
        provider TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (provider = lower(trim(provider)) AND provider <> '')
      )`);
      await run(db, "INSERT OR IGNORE INTO payment_providers(provider, display_name, active) VALUES('razorpay','Razorpay',1)");
      await run(db, "INSERT OR IGNORE INTO payment_providers(provider, display_name, active) VALUES('stripe','Stripe',1)");
      await run(db, `INSERT OR IGNORE INTO payment_providers(provider, display_name, active)
        SELECT p, p, 0 FROM (
          SELECT lower(trim(provider)) AS p FROM payment_events WHERE trim(COALESCE(provider,'')) <> ''
          UNION SELECT lower(trim(provider)) AS p FROM unmatched_payment_events WHERE trim(COALESCE(provider,'')) <> ''
          UNION SELECT lower(trim(payment_provider)) AS p FROM orders WHERE trim(COALESCE(payment_provider,'')) <> ''
        ) WHERE p <> ''`);

      // 2. Canonical immutable ingestion evidence. A verified provider event is
      // committed here before any order or inventory transaction begins. Historical
      // rows are copied verbatim (or null where the old row had no safe value) as
      // legacy evidence; no verification timestamp, intent or reference is invented.
      await run(db, `CREATE TABLE IF NOT EXISTS payment_event_ingestions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        provider_event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        amount_minor INTEGER,
        currency TEXT,
        provider_payment_intent_id TEXT,
        provider_payment_reference TEXT,
        order_id INTEGER,
        verified_at TEXT,
        received_at TEXT NOT NULL,
        legacy_evidence INTEGER NOT NULL DEFAULT 0 CHECK (legacy_evidence IN (0,1)),
        source TEXT NOT NULL DEFAULT 'payment_seam',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (provider = lower(trim(provider)) AND provider <> ''),
        CHECK (trim(provider_event_id) <> '' AND length(provider_event_id) <= 200),
        CHECK (legacy_evidence = 1 OR (
          typeof(amount_minor) = 'integer' AND amount_minor BETWEEN 1 AND 9007199254740991
          AND currency IS NOT NULL AND length(currency) = 3 AND currency = upper(currency)
          AND provider_payment_intent_id IS NOT NULL AND trim(provider_payment_intent_id) <> ''
          AND provider_payment_reference IS NOT NULL AND trim(provider_payment_reference) <> ''
          AND verified_at IS NOT NULL
        )),
        UNIQUE(provider, provider_event_id)
      )`);
      await run(db, `INSERT OR IGNORE INTO payment_event_ingestions(
        provider, provider_event_id, event_type, amount_minor, currency,
        provider_payment_intent_id, provider_payment_reference, order_id,
        verified_at, received_at, legacy_evidence, source, created_at
      )
      SELECT lower(trim(provider)), provider_event_id, event_type,
        CASE WHEN typeof(amount_minor) = 'integer' AND amount_minor BETWEEN 1 AND 9007199254740991 THEN amount_minor ELSE NULL END,
        CASE WHEN typeof(currency) = 'text' AND length(currency) = 3 AND currency = upper(currency) THEN currency ELSE NULL END,
        provider_payment_intent_id, provider_payment_reference, order_id,
        verified_at, COALESCE(received_at, created_at, CURRENT_TIMESTAMP),
        1, 'legacy_payment_events', COALESCE(created_at, CURRENT_TIMESTAMP)
      FROM payment_events
      WHERE trim(COALESCE(provider,'')) <> '' AND trim(COALESCE(provider_event_id,'')) <> ''`);
      await run(db, `INSERT OR IGNORE INTO payment_event_ingestions(
        provider, provider_event_id, event_type, amount_minor, currency,
        provider_payment_intent_id, provider_payment_reference, order_id,
        verified_at, received_at, legacy_evidence, source, created_at
      )
      SELECT lower(trim(provider)), provider_event_id, event_type,
        CASE WHEN typeof(amount_minor) = 'integer' AND amount_minor BETWEEN 1 AND 9007199254740991 THEN amount_minor ELSE NULL END,
        CASE WHEN typeof(currency) = 'text' AND length(currency) = 3 AND currency = upper(currency) THEN currency ELSE NULL END,
        provider_payment_intent_id, provider_payment_reference, NULL,
        verified_at, COALESCE(received_at, created_at, CURRENT_TIMESTAMP),
        1, 'legacy_unmatched_payment_events', COALESCE(created_at, CURRENT_TIMESTAMP)
      FROM unmatched_payment_events
      WHERE trim(COALESCE(provider,'')) <> '' AND trim(COALESCE(provider_event_id,'')) <> ''`);

      // 3. Link columns. Existing financial evidence is never updated in place; the
      // new columns stay NULL for historical rows, which remains valid evidence.
      const paymentEventColumns = new Set((await all(db, "PRAGMA table_info(payment_events)")).map((row) => row.name));
      if (!paymentEventColumns.has("ingestion_id")) {
        await run(db, "ALTER TABLE payment_events ADD COLUMN ingestion_id INTEGER REFERENCES payment_event_ingestions(id) ON DELETE RESTRICT");
      }
      const unmatchedColumns = new Set((await all(db, "PRAGMA table_info(unmatched_payment_events)")).map((row) => row.name));
      if (!unmatchedColumns.has("ingestion_id")) {
        await run(db, "ALTER TABLE unmatched_payment_events ADD COLUMN ingestion_id INTEGER REFERENCES payment_event_ingestions(id) ON DELETE RESTRICT");
      }
      const orderColumns21 = new Set((await all(db, "PRAGMA table_info(orders)")).map((row) => row.name));
      if (!orderColumns21.has("refunded_at")) {
        await run(db, "ALTER TABLE orders ADD COLUMN refunded_at TEXT");
      }

      // 4. Append-only outcome, intent-binding, refund and reconciliation records.
      await run(db, `CREATE TABLE IF NOT EXISTS payment_event_processing_outcomes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ingestion_id INTEGER NOT NULL REFERENCES payment_event_ingestions(id) ON DELETE RESTRICT,
        order_id INTEGER REFERENCES orders(id) ON DELETE RESTRICT,
        outcome TEXT NOT NULL CHECK (outcome IN ('applied','duplicate','needs_reconciliation','rejected','failed','recorded')),
        reason TEXT,
        ledger TEXT NOT NULL DEFAULT 'none' CHECK (ledger IN ('matched','unmatched','none')),
        matched_event_id INTEGER REFERENCES payment_events(id) ON DELETE RESTRICT,
        unmatched_event_id INTEGER REFERENCES unmatched_payment_events(id) ON DELETE RESTRICT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (
          (ledger = 'matched' AND matched_event_id IS NOT NULL AND unmatched_event_id IS NULL)
          OR (ledger = 'unmatched' AND unmatched_event_id IS NOT NULL AND matched_event_id IS NULL)
          OR (ledger = 'none' AND matched_event_id IS NULL AND unmatched_event_id IS NULL)
        )
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_outcomes_ingestion ON payment_event_processing_outcomes(ingestion_id, created_at DESC, id DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_outcomes_reconciliation ON payment_event_processing_outcomes(outcome, created_at DESC, id DESC)");

      await run(db, `CREATE TABLE IF NOT EXISTS payment_provider_intents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        provider_payment_intent_id TEXT NOT NULL,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        provider_payment_reference TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (provider = lower(trim(provider)) AND provider <> ''),
        CHECK (trim(provider_payment_intent_id) <> ''),
        UNIQUE(provider, provider_payment_intent_id)
      )`);
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_intents_reference ON payment_provider_intents(provider, provider_payment_reference) WHERE provider_payment_reference IS NOT NULL");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_intents_order ON payment_provider_intents(order_id, created_at DESC)");

      await run(db, `CREATE TABLE IF NOT EXISTS payment_refund_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ingestion_id INTEGER NOT NULL UNIQUE REFERENCES payment_event_ingestions(id) ON DELETE RESTRICT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        provider TEXT NOT NULL,
        amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor BETWEEN 1 AND 9007199254740991),
        currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency = upper(currency)),
        provider_payment_intent_id TEXT,
        provider_payment_reference TEXT,
        verified_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (provider = lower(trim(provider)) AND provider <> '')
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_refunds_order ON payment_refund_events(order_id, created_at DESC, id DESC)");

      await run(db, `CREATE TABLE IF NOT EXISTS payment_reconciliations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ingestion_id INTEGER NOT NULL REFERENCES payment_event_ingestions(id) ON DELETE RESTRICT,
        order_id INTEGER REFERENCES orders(id) ON DELETE RESTRICT,
        decision TEXT NOT NULL CHECK (decision IN ('linked','dismissed','rejected','validated','application_failed')),
        reason TEXT NOT NULL,
        actor_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_reconciliations_ingestion ON payment_reconciliations(ingestion_id, created_at DESC, id DESC)");

      await run(db, `CREATE TABLE IF NOT EXISTS inventory_reconciliation_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        product_id INTEGER REFERENCES products(id) ON DELETE RESTRICT,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_inventory_reconciliation_order ON inventory_reconciliation_events(order_id, created_at DESC, id DESC)");

      // 5. Central immutable-evidence guard. Every append-only financial row gets a
      // guard row with a RESTRICT foreign key. REPLACE would have to delete the
      // original row first, which the foreign key rejects regardless of the
      // recursive-trigger setting. Nullable columns keep one compact table.
      await run(db, `CREATE TABLE IF NOT EXISTS payment_evidence_guard (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payment_event_id INTEGER UNIQUE REFERENCES payment_events(id) ON DELETE RESTRICT,
        unmatched_event_id INTEGER UNIQUE REFERENCES unmatched_payment_events(id) ON DELETE RESTRICT,
        ingestion_id INTEGER UNIQUE REFERENCES payment_event_ingestions(id) ON DELETE RESTRICT,
        outcome_id INTEGER UNIQUE REFERENCES payment_event_processing_outcomes(id) ON DELETE RESTRICT,
        intent_id INTEGER UNIQUE REFERENCES payment_provider_intents(id) ON DELETE RESTRICT,
        refund_id INTEGER UNIQUE REFERENCES payment_refund_events(id) ON DELETE RESTRICT,
        reconciliation_id INTEGER UNIQUE REFERENCES payment_reconciliations(id) ON DELETE RESTRICT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (
          (payment_event_id IS NOT NULL) + (unmatched_event_id IS NOT NULL) +
          (ingestion_id IS NOT NULL) + (outcome_id IS NOT NULL) +
          (intent_id IS NOT NULL) + (refund_id IS NOT NULL) +
          (reconciliation_id IS NOT NULL) = 1
        )
      )`);
      await run(db, "INSERT OR IGNORE INTO payment_evidence_guard(payment_event_id, created_at) SELECT id, COALESCE(created_at, CURRENT_TIMESTAMP) FROM payment_events");
      await run(db, "INSERT OR IGNORE INTO payment_evidence_guard(unmatched_event_id, created_at) SELECT id, COALESCE(created_at, CURRENT_TIMESTAMP) FROM unmatched_payment_events");

      // 6. Indexes for the new identity and reconciliation paths.
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_events_ingestion ON payment_events(ingestion_id) WHERE ingestion_id IS NOT NULL");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_unmatched_payment_events_ingestion ON unmatched_payment_events(ingestion_id) WHERE ingestion_id IS NOT NULL");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_ingestions_order ON payment_event_ingestions(order_id, received_at DESC, id DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_ingestions_received ON payment_event_ingestions(received_at DESC, id DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_ingestions_reconciliation ON payment_event_ingestions(legacy_evidence, received_at DESC, id DESC)");

      // 7. Immutable registry/ledger protections.
      await run(db, "DROP TRIGGER IF EXISTS payment_events_validate_insert");
      await run(db, `CREATE TRIGGER payment_events_validate_insert
        BEFORE INSERT ON payment_events
        WHEN NEW.amount_minor IS NULL
          OR typeof(NEW.amount_minor) <> 'integer'
          OR NEW.amount_minor < 1
          OR NEW.amount_minor > 9007199254740991
          OR NEW.currency IS NULL
          OR NEW.currency NOT GLOB '[A-Z][A-Z][A-Z]'
          OR NEW.provider_payment_intent_id IS NULL
          OR trim(NEW.provider_payment_intent_id) = ''
          OR NEW.provider_payment_reference IS NULL
          OR trim(NEW.provider_payment_reference) = ''
        BEGIN
          SELECT RAISE(ABORT, 'payment events require a safe integer amount, currency and provider payment identities');
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_events_identity_guard
        BEFORE INSERT ON payment_events
        WHEN NOT EXISTS (
          SELECT 1 FROM payment_event_ingestions i
          WHERE i.provider = lower(trim(NEW.provider)) AND i.provider_event_id = NEW.provider_event_id
        )
        OR EXISTS (
          SELECT 1 FROM payment_events p
          WHERE lower(trim(p.provider)) = lower(trim(NEW.provider)) AND p.provider_event_id = NEW.provider_event_id
        )
        OR EXISTS (
          SELECT 1 FROM unmatched_payment_events u
          WHERE lower(trim(u.provider)) = lower(trim(NEW.provider)) AND u.provider_event_id = NEW.provider_event_id
        )
        BEGIN
          SELECT RAISE(ABORT, 'payment event identity was not ingested or is already recorded');
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_events_evidence_guard
        AFTER INSERT ON payment_events
        BEGIN INSERT INTO payment_evidence_guard(payment_event_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END`);

      await run(db, `CREATE TRIGGER IF NOT EXISTS unmatched_payment_events_validate_insert
        BEFORE INSERT ON unmatched_payment_events
        WHEN NEW.amount_minor IS NULL
          OR typeof(NEW.amount_minor) <> 'integer'
          OR NEW.amount_minor < 1
          OR NEW.amount_minor > 9007199254740991
          OR NEW.currency IS NULL
          OR NEW.currency NOT GLOB '[A-Z][A-Z][A-Z]'
          OR NEW.provider_payment_intent_id IS NULL
          OR trim(NEW.provider_payment_intent_id) = ''
          OR NEW.provider_payment_reference IS NULL
          OR trim(NEW.provider_payment_reference) = ''
        BEGIN
          SELECT RAISE(ABORT, 'unmatched payment events require a safe integer amount, currency and provider payment identities');
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS unmatched_payment_events_identity_guard
        BEFORE INSERT ON unmatched_payment_events
        WHEN NOT EXISTS (
          SELECT 1 FROM payment_event_ingestions i
          WHERE i.provider = lower(trim(NEW.provider)) AND i.provider_event_id = NEW.provider_event_id
        )
        OR EXISTS (
          SELECT 1 FROM payment_events p
          WHERE lower(trim(p.provider)) = lower(trim(NEW.provider)) AND p.provider_event_id = NEW.provider_event_id
        )
        OR EXISTS (
          SELECT 1 FROM unmatched_payment_events u
          WHERE lower(trim(u.provider)) = lower(trim(NEW.provider)) AND u.provider_event_id = NEW.provider_event_id
        )
        BEGIN
          SELECT RAISE(ABORT, 'payment event identity was not ingested or is already recorded');
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS unmatched_payment_events_evidence_guard
        AFTER INSERT ON unmatched_payment_events
        BEGIN INSERT INTO payment_evidence_guard(unmatched_event_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END`);

      const appendOnly = async (table, label) => {
        await run(db, `CREATE TRIGGER IF NOT EXISTS ${table}_no_update
          BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, '${label} is append-only: UPDATE is not allowed'); END`);
        await run(db, `CREATE TRIGGER IF NOT EXISTS ${table}_no_delete
          BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${label} is append-only: DELETE is not allowed'); END`);
      };
      await appendOnly("payment_event_ingestions", "payment event ingestion evidence");
      await appendOnly("payment_event_processing_outcomes", "payment processing outcomes");
      await appendOnly("payment_provider_intents", "provider payment-intent bindings");
      await appendOnly("payment_refund_events", "payment refund history");
      await appendOnly("payment_reconciliations", "payment reconciliation history");
      await appendOnly("inventory_reconciliation_events", "inventory reconciliation history");
      await appendOnly("payment_evidence_guard", "payment evidence guard");

      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_event_ingestions_evidence_guard
        AFTER INSERT ON payment_event_ingestions
        BEGIN INSERT INTO payment_evidence_guard(ingestion_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_event_processing_outcomes_evidence_guard
        AFTER INSERT ON payment_event_processing_outcomes
        BEGIN INSERT INTO payment_evidence_guard(outcome_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_provider_intents_evidence_guard
        AFTER INSERT ON payment_provider_intents
        BEGIN INSERT INTO payment_evidence_guard(intent_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_refund_events_evidence_guard
        AFTER INSERT ON payment_refund_events
        BEGIN INSERT INTO payment_evidence_guard(refund_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_reconciliations_evidence_guard
        AFTER INSERT ON payment_reconciliations
        BEGIN INSERT INTO payment_evidence_guard(reconciliation_id, created_at)
          VALUES(NEW.id, COALESCE(NEW.created_at, CURRENT_TIMESTAMP)); END`);

      // 8. Strict reservation backfill. Migration 20 used Number() coercion, which
      // accepted JSON booleans and numeric strings. Recompute only downward from
      // real JSON integers: a malformed value can no longer inflate reserved stock,
      // and available stock is never changed or fabricated.
      const strictReservationRows = await all(db, `
        WITH active_items AS (
          SELECT
            CASE
              WHEN json_type(item.value,'$.productId') = 'integer' THEN json_extract(item.value,'$.productId')
              WHEN json_type(item.value,'$.id') = 'integer' THEN json_extract(item.value,'$.id')
              ELSE NULL
            END AS product_id,
            CASE
              WHEN json_type(item.value,'$.qty') = 'integer' THEN json_extract(item.value,'$.qty')
              WHEN json_type(item.value,'$.quantity') = 'integer' THEN json_extract(item.value,'$.quantity')
              ELSE NULL
            END AS qty
          FROM orders o
          JOIN json_each(CASE WHEN json_valid(o.items) THEN
            CASE WHEN json_type(o.items)='object' THEN COALESCE(json_extract(o.items,'$.items'),'[]') ELSE o.items END
            ELSE '[]' END) item
          WHERE o.inventory_reserved = 1
            AND o.status = 'pending_payment'
            AND o.payment_status = 'pending'
            AND o.legacy = 0
            AND o.reservation_expires_at IS NOT NULL
        )
        SELECT product_id, SUM(qty) AS qty
        FROM active_items
        WHERE product_id IS NOT NULL
          AND typeof(product_id) = 'integer'
          AND product_id BETWEEN 1 AND 9007199254740991
          AND typeof(qty) = 'integer'
          AND qty BETWEEN 1 AND 9007199254740991
        GROUP BY product_id
      `);
      for (const row of strictReservationRows) {
        const productId = Number(row.product_id);
        const reserved = Number(row.qty);
        if (!Number.isSafeInteger(productId) || productId < 1) continue;
        if (!Number.isSafeInteger(reserved) || reserved < 0) {
          throw new Error(`Unable to strictly backfill reserved quantity for product ${productId}`);
        }
        await run(db, "UPDATE products SET reserved_quantity = ? WHERE id = ? AND reserved_quantity > ?", [reserved, productId, reserved]);
      }

      // 9. Hard-delete protection for products carrying live reservations. The
      // application also checks this before deleting; the trigger is the backstop.
      await run(db, `CREATE TRIGGER IF NOT EXISTS products_no_delete_with_active_reservation
        BEFORE DELETE ON products
        WHEN OLD.reserved_quantity > 0
          OR EXISTS (
            SELECT 1 FROM orders o
            WHERE o.inventory_reserved = 1
              AND o.status = 'pending_payment'
              AND o.payment_status = 'pending'
              AND o.legacy = 0
              AND EXISTS (
                SELECT 1
                FROM json_each(CASE WHEN json_valid(o.items) THEN
                  CASE WHEN json_type(o.items)='object' THEN COALESCE(json_extract(o.items,'$.items'),'[]') ELSE o.items END
                  ELSE '[]' END) item
                WHERE (json_type(item.value,'$.productId') = 'integer' AND json_extract(item.value,'$.productId') = OLD.id)
                   OR (json_type(item.value,'$.id') = 'integer' AND json_extract(item.value,'$.id') = OLD.id)
              )
          )
        BEGIN
          SELECT RAISE(ABORT, 'product has an active reservation and cannot be deleted');
        END`);

      await run(db, "INSERT INTO schema_migrations(version, name) VALUES(21, 'durable-payment-ingestion-and-financial-identity')");
    }

    if (!versions.has(22)) {
      // Provider references are not present on every event. Rebuild only the
      // ingestion registry so verified intent-bound captures can retain a NULL
      // reference; preserve all historical rows and their IDs. Child evidence
      // foreign keys are deferred until the replacement parent has its original
      // name and keys again.
      await run(db, "PRAGMA defer_foreign_keys=ON");
      await run(db, "DROP TRIGGER IF EXISTS payment_event_ingestions_no_update");
      await run(db, "DROP TRIGGER IF EXISTS payment_event_ingestions_no_delete");
      await run(db, "DROP TRIGGER IF EXISTS payment_event_ingestions_evidence_guard");
      await run(db, "DROP TRIGGER IF EXISTS payment_events_identity_guard");
      await run(db, "DROP TRIGGER IF EXISTS unmatched_payment_events_identity_guard");
      await run(db, `CREATE TABLE payment_event_ingestions_m12 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        provider_event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        amount_minor INTEGER,
        currency TEXT,
        provider_payment_intent_id TEXT,
        provider_payment_reference TEXT,
        order_id INTEGER,
        verified_at TEXT,
        received_at TEXT NOT NULL,
        legacy_evidence INTEGER NOT NULL DEFAULT 0 CHECK (legacy_evidence IN (0,1)),
        source TEXT NOT NULL DEFAULT 'payment_seam',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (provider=lower(trim(provider)) AND provider<>''),
        CHECK (trim(provider_event_id)<>'' AND length(provider_event_id)<=200),
        CHECK (legacy_evidence=1 OR (
          typeof(amount_minor)='integer' AND amount_minor BETWEEN 1 AND 9007199254740991
          AND currency IS NOT NULL AND length(currency)=3 AND currency=upper(currency)
          AND provider_payment_intent_id IS NOT NULL AND trim(provider_payment_intent_id)<>''
          AND (provider_payment_reference IS NULL OR trim(provider_payment_reference)<>'')
          AND verified_at IS NOT NULL
        )),
        UNIQUE(provider,provider_event_id)
      )`);
      await run(db, `INSERT INTO payment_event_ingestions_m12(id,provider,provider_event_id,event_type,amount_minor,currency,provider_payment_intent_id,provider_payment_reference,order_id,verified_at,received_at,legacy_evidence,source,created_at)
        SELECT id,provider,provider_event_id,event_type,amount_minor,currency,provider_payment_intent_id,provider_payment_reference,order_id,verified_at,received_at,legacy_evidence,source,created_at FROM payment_event_ingestions`);
      await run(db, "DROP TABLE payment_event_ingestions");
      await run(db, "ALTER TABLE payment_event_ingestions_m12 RENAME TO payment_event_ingestions");
      await run(db, "CREATE INDEX idx_payment_ingestions_order ON payment_event_ingestions(order_id,received_at DESC,id DESC)");
      await run(db, "CREATE INDEX idx_payment_ingestions_received ON payment_event_ingestions(received_at DESC,id DESC)");
      await run(db, "CREATE INDEX idx_payment_ingestions_reconciliation ON payment_event_ingestions(legacy_evidence,received_at DESC,id DESC)");
      await run(db, `CREATE TRIGGER payment_event_ingestions_no_update BEFORE UPDATE ON payment_event_ingestions
        BEGIN SELECT RAISE(ABORT,'payment event ingestion evidence is append-only: UPDATE is not allowed'); END`);
      await run(db, `CREATE TRIGGER payment_event_ingestions_no_delete BEFORE DELETE ON payment_event_ingestions
        BEGIN SELECT RAISE(ABORT,'payment event ingestion evidence is append-only: DELETE is not allowed'); END`);
      await run(db, `CREATE TRIGGER payment_event_ingestions_evidence_guard AFTER INSERT ON payment_event_ingestions
        BEGIN INSERT INTO payment_evidence_guard(ingestion_id,created_at) VALUES(NEW.id,COALESCE(NEW.created_at,CURRENT_TIMESTAMP)); END`);
      await run(db, `CREATE TRIGGER payment_events_identity_guard BEFORE INSERT ON payment_events
        WHEN NOT EXISTS(SELECT 1 FROM payment_event_ingestions i WHERE i.provider=lower(trim(NEW.provider)) AND i.provider_event_id=NEW.provider_event_id)
          OR EXISTS(SELECT 1 FROM payment_events p WHERE lower(trim(p.provider))=lower(trim(NEW.provider)) AND p.provider_event_id=NEW.provider_event_id)
          OR EXISTS(SELECT 1 FROM unmatched_payment_events u WHERE lower(trim(u.provider))=lower(trim(NEW.provider)) AND u.provider_event_id=NEW.provider_event_id)
        BEGIN SELECT RAISE(ABORT,'payment event identity was not ingested or is already recorded'); END`);
      await run(db, `CREATE TRIGGER unmatched_payment_events_identity_guard BEFORE INSERT ON unmatched_payment_events
        WHEN NOT EXISTS(SELECT 1 FROM payment_event_ingestions i WHERE i.provider=lower(trim(NEW.provider)) AND i.provider_event_id=NEW.provider_event_id)
          OR EXISTS(SELECT 1 FROM payment_events p WHERE lower(trim(p.provider))=lower(trim(NEW.provider)) AND p.provider_event_id=NEW.provider_event_id)
          OR EXISTS(SELECT 1 FROM unmatched_payment_events u WHERE lower(trim(u.provider))=lower(trim(NEW.provider)) AND u.provider_event_id=NEW.provider_event_id)
        BEGIN SELECT RAISE(ABORT,'payment event identity was not ingested or is already recorded'); END`);
      // The unmatched mirror uses an empty string for an unavailable reference
      // because its legacy v20 column is NOT NULL. The authoritative ingestion
      // record retains NULL, so original evidence remains unambiguous.
      await run(db, "DROP TRIGGER IF EXISTS payment_events_validate_insert");
      await run(db, `CREATE TRIGGER payment_events_validate_insert BEFORE INSERT ON payment_events
        WHEN NEW.amount_minor IS NULL OR typeof(NEW.amount_minor)<>'integer' OR NEW.amount_minor<1 OR NEW.amount_minor>9007199254740991
          OR NEW.currency IS NULL OR NEW.currency NOT GLOB '[A-Z][A-Z][A-Z]'
          OR NEW.provider_payment_intent_id IS NULL OR trim(NEW.provider_payment_intent_id)=''
          OR (NEW.provider_payment_reference IS NOT NULL AND trim(NEW.provider_payment_reference)='')
        BEGIN SELECT RAISE(ABORT,'payment events require a safe integer amount, currency and provider payment intent'); END`);
      await run(db, "DROP TRIGGER IF EXISTS unmatched_payment_events_validate_insert");
      await run(db, `CREATE TRIGGER unmatched_payment_events_validate_insert BEFORE INSERT ON unmatched_payment_events
        WHEN NEW.amount_minor IS NULL OR typeof(NEW.amount_minor)<>'integer' OR NEW.amount_minor<1 OR NEW.amount_minor>9007199254740991
          OR NEW.currency IS NULL OR NEW.currency NOT GLOB '[A-Z][A-Z][A-Z]'
          OR NEW.provider_payment_intent_id IS NULL OR trim(NEW.provider_payment_intent_id)=''
          OR trim(NEW.provider_payment_reference)=''
        BEGIN SELECT RAISE(ABORT,'unmatched payment events require a safe integer amount, currency and provider payment intent'); END`);
      // Close SQLite's REPLACE conflict-action escape hatch. BEFORE INSERT
      // guards fire before REPLACE is allowed to delete a conflicting row; the
      // foreign-key evidence guard remains a second independent line of defence.
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_intents_one_per_order ON payment_provider_intents(provider,order_id)");
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_event_ingestion_matched ON payment_events(ingestion_id) WHERE ingestion_id IS NOT NULL");
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_event_ingestion_unmatched ON unmatched_payment_events(ingestion_id) WHERE ingestion_id IS NOT NULL");
      // Recompute the safe upper bound for each active reservation using only
      // actual JSON integers. Migration 20's coercive pass may have accepted
      // booleans or numeric strings; this correction only reduces reservations
      // and never changes available stock or invents a historical reservation.
      await run(db, `WITH valid_lines AS (
        SELECT
          CASE WHEN json_type(item.value,'$.productId')='integer' THEN json_extract(item.value,'$.productId')
               WHEN json_type(item.value,'$.id')='integer' THEN json_extract(item.value,'$.id') ELSE NULL END AS product_id,
          CASE WHEN json_type(item.value,'$.qty')='integer' THEN json_extract(item.value,'$.qty')
               WHEN json_type(item.value,'$.quantity')='integer' THEN json_extract(item.value,'$.quantity') ELSE NULL END AS qty
        FROM orders o JOIN json_each(CASE WHEN json_valid(o.items) THEN
          CASE WHEN json_type(o.items)='object' THEN COALESCE(json_extract(o.items,'$.items'),'[]') ELSE o.items END
          ELSE '[]' END) item
        WHERE o.inventory_reserved=1 AND o.status='pending_payment' AND o.payment_status='pending' AND o.legacy=0 AND o.reservation_expires_at IS NOT NULL
      ), safe_totals AS (
        SELECT product_id,SUM(qty) AS qty FROM valid_lines
        WHERE typeof(product_id)='integer' AND product_id BETWEEN 1 AND 9007199254740991
          AND typeof(qty)='integer' AND qty BETWEEN 1 AND 9007199254740991
        GROUP BY product_id
      )
      UPDATE products SET reserved_quantity=MIN(reserved_quantity,COALESCE((SELECT qty FROM safe_totals WHERE safe_totals.product_id=products.id),0))
      WHERE reserved_quantity>COALESCE((SELECT qty FROM safe_totals WHERE safe_totals.product_id=products.id),0)`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_event_ingestions_no_replace
        BEFORE INSERT ON payment_event_ingestions
        WHEN EXISTS(SELECT 1 FROM payment_event_ingestions WHERE id=NEW.id OR (provider=NEW.provider AND provider_event_id=NEW.provider_event_id))
        BEGIN SELECT RAISE(ABORT,'payment event ingestion identity is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_events_no_replace
        BEFORE INSERT ON payment_events
        WHEN EXISTS(SELECT 1 FROM payment_events WHERE id=NEW.id OR (provider=NEW.provider AND provider_event_id=NEW.provider_event_id))
        BEGIN SELECT RAISE(ABORT,'payment event identity is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS unmatched_payment_events_no_replace
        BEFORE INSERT ON unmatched_payment_events
        WHEN EXISTS(SELECT 1 FROM unmatched_payment_events WHERE id=NEW.id OR (provider=NEW.provider AND provider_event_id=NEW.provider_event_id))
        BEGIN SELECT RAISE(ABORT,'unmatched payment event identity is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_event_outcomes_no_replace
        BEFORE INSERT ON payment_event_processing_outcomes
        WHEN EXISTS(SELECT 1 FROM payment_event_processing_outcomes WHERE id=NEW.id)
        BEGIN SELECT RAISE(ABORT,'payment processing outcome identity is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_intents_no_replace
        BEFORE INSERT ON payment_provider_intents
        WHEN EXISTS(SELECT 1 FROM payment_provider_intents WHERE id=NEW.id OR (provider=NEW.provider AND provider_payment_intent_id=NEW.provider_payment_intent_id) OR (provider=NEW.provider AND NEW.provider_payment_reference IS NOT NULL AND provider_payment_reference=NEW.provider_payment_reference))
        BEGIN SELECT RAISE(ABORT,'payment intent identity is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_refunds_no_replace
        BEFORE INSERT ON payment_refund_events
        WHEN EXISTS(SELECT 1 FROM payment_refund_events WHERE id=NEW.id OR ingestion_id=NEW.ingestion_id)
        BEGIN SELECT RAISE(ABORT,'payment refund identity is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_reconciliations_no_replace
        BEFORE INSERT ON payment_reconciliations
        WHEN EXISTS(SELECT 1 FROM payment_reconciliations WHERE id=NEW.id)
        BEGIN SELECT RAISE(ABORT,'payment reconciliation identity is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS inventory_reconciliation_no_replace
        BEFORE INSERT ON inventory_reconciliation_events
        WHEN EXISTS(SELECT 1 FROM inventory_reconciliation_events WHERE id=NEW.id)
        BEGIN SELECT RAISE(ABORT,'inventory reconciliation identity is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS payment_evidence_guard_no_replace
        BEFORE INSERT ON payment_evidence_guard
        WHEN EXISTS(SELECT 1 FROM payment_evidence_guard WHERE id=NEW.id
          OR (NEW.payment_event_id IS NOT NULL AND payment_event_id=NEW.payment_event_id)
          OR (NEW.unmatched_event_id IS NOT NULL AND unmatched_event_id=NEW.unmatched_event_id)
          OR (NEW.ingestion_id IS NOT NULL AND ingestion_id=NEW.ingestion_id)
          OR (NEW.outcome_id IS NOT NULL AND outcome_id=NEW.outcome_id)
          OR (NEW.intent_id IS NOT NULL AND intent_id=NEW.intent_id)
          OR (NEW.refund_id IS NOT NULL AND refund_id=NEW.refund_id)
          OR (NEW.reconciliation_id IS NOT NULL AND reconciliation_id=NEW.reconciliation_id))
        BEGIN SELECT RAISE(ABORT,'financial evidence guard identity is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS orders_no_delete_with_unresolved_payment_event
        BEFORE DELETE ON orders
        WHEN EXISTS(SELECT 1 FROM payment_event_ingestions i WHERE i.order_id=OLD.id
          AND NOT EXISTS(SELECT 1 FROM payment_reconciliations r WHERE r.ingestion_id=i.id AND r.decision IN ('dismissed','rejected')))
        BEGIN SELECT RAISE(ABORT,'order has unresolved payment-event evidence'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS products_no_delete_with_order_reference
        BEFORE DELETE ON products
        WHEN EXISTS(SELECT 1 FROM orders o
          JOIN json_each(CASE WHEN json_valid(o.items) THEN CASE WHEN json_type(o.items)='object' THEN COALESCE(json_extract(o.items,'$.items'),'[]') ELSE o.items END ELSE '[]' END) item
          WHERE (json_type(item.value,'$.productId')='integer' AND json_extract(item.value,'$.productId')=OLD.id)
             OR (json_type(item.value,'$.id')='integer' AND json_extract(item.value,'$.id')=OLD.id))
        BEGIN SELECT RAISE(ABORT,'product is referenced by order history and cannot be deleted'); END`);
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(22,'payment-evidence-replace-guards-and-order-reference-protection')");
    }

    if (!versions.has(23)) {
      // M3 account security foundations. Additive only: existing users, sessions,
      // orders and financial evidence are preserved. Defaults keep existing
      // accounts usable (email_verified=0 means "not yet verified" but does not
      // block browsing; admins are marked verified only if already Google-linked).
      const userColumns = new Set((await all(db, "PRAGMA table_info(users)")).map((r) => r.name));
      const userAdditions = [
        ["email_verified", "INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0,1))"],
        ["email_verified_at", "TEXT"],
        ["pending_email", "TEXT"],
        ["password_changed_at", "TEXT"],
        ["mfa_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (mfa_enabled IN (0,1))"],
        ["mfa_secret_ciphertext", "TEXT"],
        ["mfa_enrolled_at", "TEXT"],
        ["mfa_recovery_codes_json", "TEXT"],
        ["mfa_last_used_step", "INTEGER"],
        ["last_failed_login_at", "TEXT"],
        ["failed_login_count", "INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_count >= 0)"],
      ];
      for (const [name, definition] of userAdditions) {
        if (!userColumns.has(name)) await run(db, `ALTER TABLE users ADD COLUMN ${name} ${definition}`);
      }
      await run(db, "UPDATE users SET email_verified=1, email_verified_at=created_at WHERE google_sub IS NOT NULL AND (email_verified IS NULL OR email_verified=0)");
      await run(db, "UPDATE users SET password_changed_at=created_at WHERE password_changed_at IS NULL");

      await run(db, `CREATE TABLE IF NOT EXISTS email_verification_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        purpose TEXT NOT NULL CHECK (purpose IN ('signup','email_change')),
        new_email TEXT,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK ((purpose='email_change' AND new_email IS NOT NULL) OR (purpose='signup' AND new_email IS NULL))
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_user ON email_verification_tokens(user_id,created_at DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_expiry ON email_verification_tokens(expires_at)");

      await run(db, `CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        request_ip_hash TEXT,
        CHECK (length(token_hash) >= 32)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens(user_id,created_at DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expiry ON password_reset_tokens(expires_at)");

      await run(db, `CREATE TABLE IF NOT EXISTS auth_rate_limits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL CHECK (scope IN ('ip','account','ip_account','subnet','signup','password_reset','email_verification_resend','login_failure')),
        key_hash TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        window_ms INTEGER NOT NULL CHECK (window_ms >= 1000),
        count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
        expires_at INTEGER NOT NULL,
        UNIQUE(scope,key_hash,window_start)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_expiry ON auth_rate_limits(expires_at)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_scope_key ON auth_rate_limits(scope,key_hash,expires_at)");

      await run(db, `CREATE TABLE IF NOT EXISTS security_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        event_type TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        ip_hash TEXT,
        user_agent TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_security_events_user ON security_events(user_id,created_at DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_security_events_type ON security_events(event_type,created_at DESC)");
      // Append-only protection for security evidence.
      await run(db, `CREATE TRIGGER security_events_no_update BEFORE UPDATE ON security_events BEGIN SELECT RAISE(ABORT,'security events are append-only'); END`);
      await run(db, `CREATE TRIGGER security_events_no_delete BEFORE DELETE ON security_events BEGIN SELECT RAISE(ABORT,'security events are append-only'); END`);

      await run(db, `CREATE TABLE IF NOT EXISTS email_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        to_email TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('verification','password_reset','password_change','email_change','security_notification')),
        subject TEXT NOT NULL,
        payload_ciphertext TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','delivered','failed','dead')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
        next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        delivered_at TEXT,
        CHECK (length(to_email) <= 254)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_email_outbox_status_next ON email_outbox(status,next_attempt_at,created_at)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_email_outbox_created ON email_outbox(created_at DESC)");

      // Session metadata columns for coarse device description and IP hash (no raw IP).
      const sessionColumns = new Set((await all(db, "PRAGMA table_info(sessions)")).map((r) => r.name));
      if (!sessionColumns.has("idle_expires_at")) await run(db, "ALTER TABLE sessions ADD COLUMN idle_expires_at TEXT");
      if (!sessionColumns.has("absolute_expires_at")) await run(db, "ALTER TABLE sessions ADD COLUMN absolute_expires_at TEXT");
      if (!sessionColumns.has("ip_hash")) await run(db, "ALTER TABLE sessions ADD COLUMN ip_hash TEXT");
      if (!sessionColumns.has("device_description")) await run(db, "ALTER TABLE sessions ADD COLUMN device_description TEXT");
      await run(db, "UPDATE sessions SET idle_expires_at=expires_at, absolute_expires_at=expires_at WHERE idle_expires_at IS NULL");

      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(23,'account-security-foundations')");
    }

    if (!versions.has(24)) {
      const cols = new Set((await all(db, "PRAGMA table_info(email_outbox)")).map((r) => r.name));
      if (!cols.has("processing_lease_until")) await run(db, "ALTER TABLE email_outbox ADD COLUMN processing_lease_until TEXT");
      if (!cols.has("processing_worker")) await run(db, "ALTER TABLE email_outbox ADD COLUMN processing_worker TEXT");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_email_outbox_lease ON email_outbox(status,processing_lease_until)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(24,'email-outbox-processing-lease')");
    }

    if (!versions.has(25)) {
      await run(db, `CREATE TABLE IF NOT EXISTS mfa_challenges (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        challenge_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_mfa_challenges_user ON mfa_challenges(user_id,created_at DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_mfa_challenges_expiry ON mfa_challenges(expires_at)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(25,'mfa-challenge-single-use')");
    }

    if (!versions.has(26)) {
      await run(db, `CREATE TABLE IF NOT EXISTS reauth_tokens (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_reauth_tokens_user ON reauth_tokens(user_id,created_at DESC)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(26,'reauth-single-use')");
    }

    if (!versions.has(27)) {
      await run(db, `CREATE TABLE IF NOT EXISTS google_reauth_flows (
        state_hash TEXT PRIMARY KEY,
        nonce_hash TEXT NOT NULL UNIQUE,
        code_verifier_ciphertext TEXT NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        operation TEXT NOT NULL CHECK(operation='set_password'),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_google_reauth_flows_expiry ON google_reauth_flows(expires_at)");
      await run(db, `CREATE TABLE IF NOT EXISTS google_reauth_proofs (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        operation TEXT NOT NULL CHECK(operation='set_password'),
        token_hash TEXT NOT NULL UNIQUE,
        id_token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        created_at TEXT NOT NULL
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_google_reauth_proofs_cleanup ON google_reauth_proofs(expires_at,consumed_at,id)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(27,'google-reauth-freshness-nonce-and-proof-binding')");
    }

    if (!versions.has(28)) {
      await run(db, `CREATE TABLE IF NOT EXISTS application_instance_leases (
        lease_key TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        hostname TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_instance_leases_expiry ON application_instance_leases(expires_at)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(28,'application-instance-singleton')");
    }

    if (!versions.has(29)) {
      // Extend the scope constraint without losing existing HMAC counters.
      await run(db, "DROP INDEX IF EXISTS idx_auth_rate_limits_expiry");
      await run(db, "DROP INDEX IF EXISTS idx_auth_rate_limits_scope_key");
      await run(db, "ALTER TABLE auth_rate_limits RENAME TO auth_rate_limits_v28");
      await run(db, `CREATE TABLE auth_rate_limits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL CHECK (scope IN ('ip','account','ip_account','subnet','signup','password_reset','email_verification_resend','login_failure','email_change_account','email_change_ip')),
        key_hash TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        window_ms INTEGER NOT NULL CHECK (window_ms >= 1000),
        count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
        expires_at INTEGER NOT NULL,
        UNIQUE(scope,key_hash,window_start)
      )`);
      await run(db, `INSERT INTO auth_rate_limits(id,scope,key_hash,window_start,window_ms,count,expires_at)
        SELECT id,scope,key_hash,window_start,window_ms,count,expires_at FROM auth_rate_limits_v28`);
      await run(db, "DROP TABLE auth_rate_limits_v28");
      await run(db, "CREATE INDEX idx_auth_rate_limits_expiry ON auth_rate_limits(expires_at)");
      await run(db, "CREATE INDEX idx_auth_rate_limits_scope_key ON auth_rate_limits(scope,key_hash,expires_at)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(29,'email-change-account-and-ip-rate-limits')");
    }

    if (!versions.has(30)) {
      const sessionColumns = new Set((await all(db, "PRAGMA table_info(sessions)")).map((r) => r.name));
      if (!sessionColumns.has("mfa_completed_at")) await run(db, "ALTER TABLE sessions ADD COLUMN mfa_completed_at TEXT");
      const challengeColumns = new Set((await all(db, "PRAGMA table_info(mfa_challenges)")).map((r) => r.name));
      if (!challengeColumns.has("purpose")) await run(db, "ALTER TABLE mfa_challenges ADD COLUMN purpose TEXT NOT NULL DEFAULT 'password'");
      if (!challengeColumns.has("context_hash")) await run(db, "ALTER TABLE mfa_challenges ADD COLUMN context_hash TEXT");
      if (!challengeColumns.has("binding_hash")) await run(db, "ALTER TABLE mfa_challenges ADD COLUMN binding_hash TEXT");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_sessions_mfa_completion ON sessions(user_id,mfa_completed_at)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(30,'google-mfa-challenge-and-session-completion')");
    }

    if (!versions.has(31)) {
      // Isolate reset IP and token counters from login and forgot-password rows so
      // per-scope storage caps cannot exhaust unrelated authentication scopes.
      await run(db, "DROP INDEX IF EXISTS idx_auth_rate_limits_expiry");
      await run(db, "DROP INDEX IF EXISTS idx_auth_rate_limits_scope_key");
      await run(db, "ALTER TABLE auth_rate_limits RENAME TO auth_rate_limits_v30");
      await run(db, `CREATE TABLE auth_rate_limits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL CHECK (scope IN ('ip','account','ip_account','subnet','signup','password_reset','password_reset_ip','password_reset_token','email_verification_resend','login_failure','email_change_account','email_change_ip')),
        key_hash TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        window_ms INTEGER NOT NULL CHECK (window_ms >= 1000),
        count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
        expires_at INTEGER NOT NULL,
        UNIQUE(scope,key_hash,window_start)
      )`);
      await run(db, `INSERT INTO auth_rate_limits(id,scope,key_hash,window_start,window_ms,count,expires_at)
        SELECT id,scope,key_hash,window_start,window_ms,count,expires_at FROM auth_rate_limits_v30`);
      await run(db, "DROP TABLE auth_rate_limits_v30");
      await run(db, "CREATE INDEX idx_auth_rate_limits_expiry ON auth_rate_limits(expires_at)");
      await run(db, "CREATE INDEX idx_auth_rate_limits_scope_key ON auth_rate_limits(scope,key_hash,expires_at)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(31,'password-reset-scope-isolation-and-bounded-storage')");
    }

    if (!versions.has(32)) {
      // Case-insensitive uniqueness for pending email changes. The existing users
      // email index already enforces case-insensitive uniqueness for committed
      // addresses; this extends the same guarantee to an in-flight change so two
      // accounts cannot claim one target concurrently.
      await run(db, `UPDATE users SET pending_email=NULL
        WHERE pending_email IS NOT NULL
          AND id NOT IN (SELECT MIN(id) FROM users WHERE pending_email IS NOT NULL GROUP BY lower(pending_email))`);
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_pending_email_nocase ON users(pending_email COLLATE NOCASE) WHERE pending_email IS NOT NULL");
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_nocase ON users(email COLLATE NOCASE)");

      // Rebuild the outbox so the recipient can be stored encrypted and the legacy
      // plaintext address column can be empty for new rows. Existing rows keep their
      // address until they are delivered or upgraded below.
      await run(db, "DROP INDEX IF EXISTS idx_email_outbox_status_next");
      await run(db, "DROP INDEX IF EXISTS idx_email_outbox_created");
      await run(db, "DROP INDEX IF EXISTS idx_email_outbox_lease");
      await run(db, "DROP TABLE IF EXISTS email_outbox_v32");
      await run(db, `CREATE TABLE email_outbox_v32 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        to_email TEXT,
        recipient_ciphertext TEXT,
        category TEXT NOT NULL CHECK (category IN ('verification','password_reset','password_change','email_change','security_notification')),
        subject TEXT NOT NULL,
        payload_ciphertext TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','delivered','failed','dead')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
        next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        delivered_at TEXT,
        processing_lease_until TEXT,
        processing_worker TEXT,
        CHECK (to_email IS NULL OR length(to_email) <= 254)
      )`);
      await run(db, `INSERT INTO email_outbox_v32(id,to_email,recipient_ciphertext,category,subject,payload_ciphertext,status,attempts,max_attempts,next_attempt_at,last_error,created_at,delivered_at,processing_lease_until,processing_worker)
        SELECT id,to_email,NULL,category,subject,payload_ciphertext,status,attempts,max_attempts,next_attempt_at,last_error,created_at,delivered_at,processing_lease_until,processing_worker FROM email_outbox`);
      await run(db, "DROP TABLE email_outbox");
      await run(db, "ALTER TABLE email_outbox_v32 RENAME TO email_outbox");
      await run(db, "CREATE INDEX idx_email_outbox_status_next ON email_outbox(status,next_attempt_at,created_at)");
      await run(db, "CREATE INDEX idx_email_outbox_created ON email_outbox(created_at DESC)");
      await run(db, "CREATE INDEX idx_email_outbox_lease ON email_outbox(status,processing_lease_until)");

      // Upgrade any existing recipient addresses to ciphertext when a key is
      // available. If no key is configured (for example a disposable test database),
      // the rows are left for the worker to consume and clear after delivery.
      const legacyRecipients = await all(db, "SELECT id,to_email FROM email_outbox WHERE to_email IS NOT NULL");
      if (legacyRecipients.length && process.env.EMAIL_OUTBOX_ENCRYPTION_KEY) {
        try {
          const { encryptPayload } = require("./emailOutbox");
          for (const row of legacyRecipients) {
            const ciphertext = encryptPayload(row.to_email);
            await run(db, "UPDATE email_outbox SET recipient_ciphertext=?,to_email=NULL WHERE id=?", [ciphertext, row.id]);
          }
        } catch {
          // Do not fail the migration because a disposable environment has a
          // malformed key; normal delivery still clears the legacy address.
        }
      }

      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(32,'account-security-privacy-and-workflow-hardening')");
    }

    if (!versions.has(33)) {
      await run(db, `CREATE TABLE IF NOT EXISTS coupons (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL CHECK (length(code) BETWEEN 3 AND 40),
        normalized_code TEXT NOT NULL UNIQUE COLLATE NOCASE,
        discount_type TEXT NOT NULL CHECK (discount_type IN ('percentage','fixed')),
        value INTEGER NOT NULL CHECK (value > 0),
        minimum_subtotal_minor INTEGER NOT NULL DEFAULT 0 CHECK (minimum_subtotal_minor >= 0),
        maximum_discount_minor INTEGER CHECK (maximum_discount_minor IS NULL OR maximum_discount_minor > 0),
        max_redemptions INTEGER CHECK (max_redemptions IS NULL OR max_redemptions > 0),
        max_redemptions_per_user INTEGER CHECK (max_redemptions_per_user IS NULL OR max_redemptions_per_user > 0),
        farmer_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
        starts_at TEXT,
        expires_at TEXT,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
        created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        archived_at TEXT,
        CHECK ((discount_type='percentage' AND value BETWEEN 1 AND 10000) OR (discount_type='fixed' AND value <= 1000000000000)),
        CHECK (expires_at IS NULL OR starts_at IS NULL OR expires_at > starts_at)
      )`);
      await run(db, `CREATE TABLE IF NOT EXISTS coupon_products (
        coupon_id INTEGER NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        PRIMARY KEY (coupon_id,product_id)
      )`);
      await run(db, `CREATE TABLE IF NOT EXISTS coupon_categories (
        coupon_id INTEGER NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
        category_id INTEGER NOT NULL REFERENCES product_categories(id) ON DELETE RESTRICT,
        PRIMARY KEY (coupon_id,category_id)
      )`);
      await run(db, `CREATE TABLE IF NOT EXISTS coupon_redemptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        coupon_id INTEGER NOT NULL REFERENCES coupons(id) ON DELETE RESTRICT,
        order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
        customer_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        status TEXT NOT NULL CHECK (status IN ('reserved','consumed','released')),
        reserved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        consumed_at TEXT,
        released_at TEXT,
        release_reason TEXT,
        CHECK ((status='reserved' AND consumed_at IS NULL AND released_at IS NULL)
          OR (status='consumed' AND consumed_at IS NOT NULL AND released_at IS NULL AND release_reason IS NULL)
          OR (status='released' AND consumed_at IS NULL AND released_at IS NOT NULL AND length(release_reason)>0))
      )`);
      const orderColumns = new Set((await all(db, "PRAGMA table_info(orders)")).map((row) => row.name));
      const orderAdditions = [
        ["subtotal_minor", "INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_minor >= 0)"],
        ["discount_minor", "INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor >= 0)"],
        ["payable_minor", "INTEGER NOT NULL DEFAULT 0 CHECK (payable_minor >= 0)"],
        ["coupon_id", "INTEGER REFERENCES coupons(id) ON DELETE RESTRICT"],
        ["coupon_code_snapshot", "TEXT"],
        ["coupon_snapshot_json", "TEXT"],
      ];
      for (const [name, definition] of orderAdditions) {
        if (!orderColumns.has(name)) await run(db, `ALTER TABLE orders ADD COLUMN ${name} ${definition}`);
      }
      await run(db, "UPDATE orders SET subtotal_minor=CAST(ROUND(total*100) AS INTEGER),payable_minor=CAST(ROUND(total*100) AS INTEGER) WHERE subtotal_minor=0 AND discount_minor=0 AND payable_minor=0");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_coupons_active_expiry ON coupons(active,archived_at,starts_at,expires_at)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_orders_coupon_id ON orders(coupon_id) WHERE coupon_id IS NOT NULL");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon_status ON coupon_redemptions(coupon_id,status)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_customer_coupon ON coupon_redemptions(customer_user_id,coupon_id,status)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_coupon_products_product ON coupon_products(product_id,coupon_id)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_coupon_categories_category ON coupon_categories(category_id,coupon_id)");
      await run(db, `CREATE TRIGGER IF NOT EXISTS orders_coupon_snapshot_validate_insert
        BEFORE INSERT ON orders
        WHEN (NEW.coupon_id IS NULL AND (NEW.discount_minor != 0 OR NEW.coupon_code_snapshot IS NOT NULL OR NEW.coupon_snapshot_json IS NOT NULL))
          OR (NEW.coupon_id IS NOT NULL AND (NEW.discount_minor <= 0 OR NEW.subtotal_minor <= NEW.discount_minor
            OR NEW.payable_minor != NEW.subtotal_minor - NEW.discount_minor
            OR NEW.coupon_code_snapshot IS NULL OR NEW.coupon_snapshot_json IS NULL
            OR CAST(ROUND(NEW.total*100) AS INTEGER) != NEW.payable_minor))
        BEGIN SELECT RAISE(ABORT, 'order coupon financial snapshot is inconsistent'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS coupon_redemptions_validate_update
        BEFORE UPDATE ON coupon_redemptions
        WHEN NEW.id != OLD.id OR NEW.coupon_id != OLD.coupon_id OR NEW.order_id != OLD.order_id
          OR NEW.customer_user_id != OLD.customer_user_id OR NEW.reserved_at != OLD.reserved_at
          OR NOT (OLD.status='reserved' AND NEW.status IN ('consumed','released'))
        BEGIN SELECT RAISE(ABORT, 'coupon redemption is immutable except for its single terminal transition'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS coupon_redemptions_no_delete
        BEFORE DELETE ON coupon_redemptions
        BEGIN SELECT RAISE(ABORT, 'coupon redemption history is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS orders_coupon_snapshot_no_update
        BEFORE UPDATE OF total,subtotal_minor,discount_minor,payable_minor,coupon_id,coupon_code_snapshot,coupon_snapshot_json ON orders
        WHEN (OLD.coupon_id IS NOT NULL AND CAST(ROUND(NEW.total*100) AS INTEGER) != OLD.payable_minor)
          OR NEW.subtotal_minor != OLD.subtotal_minor OR NEW.discount_minor != OLD.discount_minor
          OR NEW.payable_minor != OLD.payable_minor
          OR COALESCE(NEW.coupon_id,0) != COALESCE(OLD.coupon_id,0)
          OR COALESCE(NEW.coupon_code_snapshot,'') != COALESCE(OLD.coupon_code_snapshot,'')
          OR COALESCE(NEW.coupon_snapshot_json,'') != COALESCE(OLD.coupon_snapshot_json,'')
        BEGIN SELECT RAISE(ABORT, 'order coupon financial snapshot is immutable'); END`);
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(33,'coupons-discounts-and-redemption-reservations')");
    }

    if (!versions.has(34)) {
      const trackingOrderColumns = new Set((await all(db, "PRAGMA table_info(orders)")).map((row) => row.name));
      if (!trackingOrderColumns.has("fulfilled_at")) await run(db, "ALTER TABLE orders ADD COLUMN fulfilled_at TEXT");
      await run(db, `CREATE TABLE IF NOT EXISTS order_fulfillments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        farmer_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
        status TEXT NOT NULL CHECK (status IN ('confirmed','processing','packed','dispatched','in_transit','out_for_delivery','delivered','cancelled','rejected')),
        items_snapshot_json TEXT NOT NULL CHECK (json_valid(items_snapshot_json)),
        accepted_at TEXT,
        dispatched_at TEXT,
        delivered_at TEXT,
        stock_restored_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_order_fulfillments_order_farmer ON order_fulfillments(order_id,COALESCE(farmer_user_id,0))");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_order_fulfillments_farmer_status ON order_fulfillments(farmer_user_id,status,updated_at DESC)");
      await run(db, `CREATE TABLE IF NOT EXISTS order_status_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT NOT NULL UNIQUE,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        fulfillment_id INTEGER REFERENCES order_fulfillments(id) ON DELETE SET NULL,
        actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        actor_role TEXT NOT NULL CHECK (actor_role IN ('customer','farmer','admin','system')),
        event_type TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 80),
        from_status TEXT,
        to_status TEXT,
        details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_order_status_events_order_created ON order_status_events(order_id,created_at,id)");
      await run(db, `CREATE TRIGGER IF NOT EXISTS order_status_events_no_update
        BEFORE UPDATE ON order_status_events BEGIN SELECT RAISE(ABORT,'order status events are append-only'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS order_status_events_no_delete
        BEFORE DELETE ON order_status_events BEGIN SELECT RAISE(ABORT,'order status events are append-only'); END`);
      await run(db, `CREATE TABLE IF NOT EXISTS order_cancellation_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        fulfillment_id INTEGER NOT NULL REFERENCES order_fulfillments(id) ON DELETE RESTRICT,
        customer_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        reason TEXT CHECK (reason IS NULL OR length(reason) <= 500),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
        decision_reason TEXT CHECK (decision_reason IS NULL OR length(decision_reason) <= 500),
        decided_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        decided_by_role TEXT CHECK (decided_by_role IS NULL OR decided_by_role IN ('farmer','admin')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        decided_at TEXT,
        CHECK ((status='pending' AND decided_at IS NULL AND decided_by_user_id IS NULL AND decided_by_role IS NULL)
          OR (status IN ('approved','rejected') AND decided_at IS NOT NULL AND decided_by_user_id IS NOT NULL AND decided_by_role IS NOT NULL))
      )`);
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_order_cancellation_one_pending ON order_cancellation_requests(fulfillment_id) WHERE status='pending'");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_order_cancellation_order_created ON order_cancellation_requests(order_id,created_at,id)");
      await run(db, `CREATE TABLE IF NOT EXISTS order_cancellation_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT NOT NULL UNIQUE,
        request_id INTEGER NOT NULL REFERENCES order_cancellation_requests(id) ON DELETE RESTRICT,
        actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        actor_role TEXT NOT NULL CHECK (actor_role IN ('customer','farmer','admin','system')),
        event_type TEXT NOT NULL CHECK (event_type IN ('requested','approved','rejected')),
        reason TEXT CHECK (reason IS NULL OR length(reason) <= 500),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS order_cancellation_events_no_update
        BEFORE UPDATE ON order_cancellation_events BEGIN SELECT RAISE(ABORT,'cancellation events are append-only'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS order_cancellation_events_no_delete
        BEFORE DELETE ON order_cancellation_events BEGIN SELECT RAISE(ABORT,'cancellation events are append-only'); END`);
      await run(db, `CREATE TABLE IF NOT EXISTS order_refund_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        fulfillment_id INTEGER NOT NULL REFERENCES order_fulfillments(id) ON DELETE RESTRICT,
        requested_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        source TEXT NOT NULL CHECK (source IN ('customer','cancellation','farmer_rejection')),
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
        currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
        reason TEXT CHECK (reason IS NULL OR length(reason) <= 500),
        status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','under_review','approved','rejected','processing','completed','failed')),
        decision_reason TEXT CHECK (decision_reason IS NULL OR length(decision_reason) <= 500),
        decided_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        payment_refund_event_id INTEGER UNIQUE REFERENCES payment_refund_events(id) ON DELETE RESTRICT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at TEXT,
        CHECK ((status='completed' AND payment_refund_event_id IS NOT NULL AND completed_at IS NOT NULL)
          OR (status!='completed' AND payment_refund_event_id IS NULL AND completed_at IS NULL))
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_order_refund_requests_order_created ON order_refund_requests(order_id,created_at,id)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_order_refund_requests_fulfillment ON order_refund_requests(fulfillment_id,status,created_at)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_order_refund_requests_status ON order_refund_requests(status,created_at)");
      await run(db, `CREATE TABLE IF NOT EXISTS order_refund_request_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT NOT NULL UNIQUE,
        refund_request_id INTEGER NOT NULL REFERENCES order_refund_requests(id) ON DELETE RESTRICT,
        actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        actor_role TEXT NOT NULL CHECK (actor_role IN ('customer','farmer','admin','system')),
        from_status TEXT,
        to_status TEXT NOT NULL,
        reason TEXT CHECK (reason IS NULL OR length(reason) <= 500),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS order_refund_request_events_no_update
        BEFORE UPDATE ON order_refund_request_events BEGIN SELECT RAISE(ABORT,'refund request events are append-only'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS order_refund_request_events_no_delete
        BEFORE DELETE ON order_refund_request_events BEGIN SELECT RAISE(ABORT,'refund request events are append-only'); END`);
      await run(db, `CREATE TABLE IF NOT EXISTS user_notification_preferences (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        in_app_enabled INTEGER NOT NULL DEFAULT 1 CHECK (in_app_enabled IN (0,1)),
        email_enabled INTEGER NOT NULL DEFAULT 1 CHECK (email_enabled IN (0,1)),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TABLE IF NOT EXISTS user_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        event_key TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 80),
        title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
        body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 300),
        read_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id,event_key)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_user_notifications_unread ON user_notifications(user_id,read_at,created_at DESC)");
      await run(db, `CREATE TRIGGER IF NOT EXISTS user_notifications_read_only
        BEFORE UPDATE ON user_notifications
        WHEN NEW.id != OLD.id OR NEW.user_id != OLD.user_id OR NEW.order_id != OLD.order_id
          OR NEW.event_key != OLD.event_key OR NEW.event_type != OLD.event_type
          OR NEW.title != OLD.title OR NEW.body != OLD.body OR NEW.created_at != OLD.created_at
          OR OLD.read_at IS NOT NULL OR NEW.read_at IS NULL
        BEGIN SELECT RAISE(ABORT,'notifications are immutable except for marking them read'); END`);
      await run(db, `ALTER TABLE payment_event_ingestions ADD COLUMN order_refund_request_id INTEGER REFERENCES order_refund_requests(id) ON DELETE RESTRICT`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_payment_ingestions_refund_request ON payment_event_ingestions(order_refund_request_id) WHERE order_refund_request_id IS NOT NULL");

      const priorOrders = await all(db, "SELECT * FROM orders ORDER BY id");
      for (const order of priorOrders) {
          await run(db, `INSERT OR IGNORE INTO order_status_events
            (event_key,order_id,actor_user_id,actor_role,event_type,to_status,details_json,created_at)
            VALUES(?,?,?,'system','order_placed',?,'{"imported":true}',?)`,
          [`order:${order.id}:placed`, order.id, order.user_id ?? null, order.status || "pending_payment", order.created_at || new Date().toISOString()]);
          if (!["paid", "refunded"].includes(order.payment_status) || !["confirmed", "fulfilled"].includes(order.status)) continue;
          await run(db, `INSERT OR IGNORE INTO order_status_events
            (event_key,order_id,actor_role,event_type,from_status,to_status,details_json,created_at)
            VALUES(?,?,'system','order_confirmed','pending_payment','confirmed','{"imported":true}',?)`,
          [`order:${order.id}:payment-confirmed`, order.id, order.paid_at || order.created_at || new Date().toISOString()]);

          let parsedItems = [];
          try {
            const parsed = JSON.parse(order.items || "[]");
            parsedItems = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
          } catch { parsedItems = []; }
          const groups = new Map();
          for (const item of parsedItems) {
            const productId = Number(item?.productId ?? item?.id);
            const quantity = Number(item?.qty ?? item?.quantity);
            if (!Number.isSafeInteger(productId) || productId < 1 || !Number.isSafeInteger(quantity) || quantity < 1) continue;
            let farmerUserId = null;
            if (Object.hasOwn(item, "farmerUserId")) {
              const snapshotOwner = Number(item.farmerUserId);
              farmerUserId = Number.isSafeInteger(snapshotOwner) && snapshotOwner > 0 ? snapshotOwner : null;
            } else {
              const product = await get(db, "SELECT owner_user_id FROM products WHERE id=?", [productId]);
              const ownerId = Number(product?.owner_user_id);
              farmerUserId = Number.isSafeInteger(ownerId) && ownerId > 0 ? ownerId : null;
            }
            const groupKey = farmerUserId === null ? "platform" : `farmer:${farmerUserId}`;
            if (!groups.has(groupKey)) groups.set(groupKey, { farmerUserId, items: [] });
            groups.get(groupKey).items.push({ ...item, productId, qty: quantity, farmerUserId });
          }
          for (const group of groups.values()) {
            const status = order.status === "fulfilled" ? "delivered" : "confirmed";
            const inserted = await run(db, `INSERT INTO order_fulfillments
              (order_id,farmer_user_id,status,items_snapshot_json,created_at,delivered_at,updated_at)
              SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (
                SELECT 1 FROM order_fulfillments WHERE order_id=? AND COALESCE(farmer_user_id,0)=COALESCE(?,0))`,
            [order.id, group.farmerUserId, status, JSON.stringify(group.items), order.created_at || new Date().toISOString(),
              null, order.created_at || new Date().toISOString(), order.id, group.farmerUserId]);
            if (inserted.changes !== 1) continue;
            const fulfillment = await get(db, "SELECT id FROM order_fulfillments WHERE order_id=? AND COALESCE(farmer_user_id,0)=COALESCE(?,0)",
              [order.id, group.farmerUserId]);
            if (status === "delivered") {
              await run(db, `INSERT OR IGNORE INTO order_status_events
                (event_key,order_id,fulfillment_id,actor_role,event_type,from_status,to_status,details_json,created_at)
                VALUES(?, ?, ?,'system','legacy_fulfilled','confirmed','delivered','{"deliveryTimestampAvailable":false}',CURRENT_TIMESTAMP)`,
              [`fulfillment:${fulfillment.id}:legacy-delivered`, order.id, fulfillment.id]);
            } else {
              await run(db, `INSERT OR IGNORE INTO order_status_events
                (event_key,order_id,fulfillment_id,actor_role,event_type,to_status,details_json,created_at)
                VALUES(?, ?, ?,'system','fulfillment_confirmed','confirmed','{"imported":true}',?)`,
              [`fulfillment:${fulfillment.id}:confirmed`, order.id, fulfillment.id, order.paid_at || order.created_at || new Date().toISOString()]);
            }
          }
      }
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(34,'order-tracking-fulfillment-cancellation-refunds-and-notifications')");
    }

    if (!versions.has(35)) {
      const fulfillmentColumns = new Set((await all(db, "PRAGMA table_info(order_fulfillments)")).map((row) => row.name));
      if (!fulfillmentColumns.has("ownership_status")) {
        await run(db, `ALTER TABLE order_fulfillments ADD COLUMN ownership_status TEXT NOT NULL DEFAULT 'legacy_unassigned'
          CHECK (ownership_status IN ('verified','platform','legacy_unassigned','admin_assigned'))`);
      }
      const refundColumns = new Set((await all(db, "PRAGMA table_info(order_refund_requests)")).map((row) => row.name));
      if (!refundColumns.has("idempotency_key")) {
        await run(db, "ALTER TABLE order_refund_requests ADD COLUMN idempotency_key TEXT");
      }
      if (!refundColumns.has("idempotency_payload_hash")) {
        await run(db, "ALTER TABLE order_refund_requests ADD COLUMN idempotency_payload_hash TEXT");
      }

      await run(db, "DROP INDEX IF EXISTS idx_order_fulfillments_order_farmer");
      await run(db, `CREATE TABLE IF NOT EXISTS order_fulfillment_assignment_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fulfillment_id INTEGER NOT NULL REFERENCES order_fulfillments(id) ON DELETE RESTRICT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        from_farmer_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        to_farmer_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(fulfillment_id)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_fulfillment_assignment_order ON order_fulfillment_assignment_events(order_id,created_at,id)");
      await run(db, `CREATE TRIGGER IF NOT EXISTS fulfillment_assignment_events_no_update
        BEFORE UPDATE ON order_fulfillment_assignment_events BEGIN SELECT RAISE(ABORT,'fulfillment assignment history is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS fulfillment_assignment_events_no_delete
        BEFORE DELETE ON order_fulfillment_assignment_events BEGIN SELECT RAISE(ABORT,'fulfillment assignment history is immutable'); END`);

      const legacyFulfillments = await all(db, `SELECT f.*,o.items AS order_items
        FROM order_fulfillments f JOIN orders o ON o.id=f.order_id ORDER BY f.id`);
      for (const fulfillment of legacyFulfillments) {
        let orderItems = [];
        let fulfillmentItems = [];
        try {
          const parsed = JSON.parse(fulfillment.order_items || "[]");
          orderItems = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
        } catch { orderItems = []; }
        try {
          const parsed = JSON.parse(fulfillment.items_snapshot_json || "[]");
          fulfillmentItems = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
        } catch { fulfillmentItems = []; }

        const ownerEvidence = new Map();
        for (const item of orderItems) {
          const productId = Number(item?.productId ?? item?.id);
          if (!Number.isSafeInteger(productId) || productId < 1) continue;
          let evidence = { known: false, ownerId: null };
          if (Object.hasOwn(item, "farmerUserId")) {
            if (item.farmerUserId === null) evidence = { known: true, ownerId: null };
            else {
              const ownerId = Number(item.farmerUserId);
              if (Number.isSafeInteger(ownerId) && ownerId > 0) evidence = { known: true, ownerId };
            }
          }
          const prior = ownerEvidence.get(productId);
          if (!prior) ownerEvidence.set(productId, evidence);
          else if (!prior.known || !evidence.known || prior.ownerId !== evidence.ownerId) {
            ownerEvidence.set(productId, { known: false, ownerId: null });
          }
        }

        const groups = new Map();
        const addLine = (item) => {
          const productId = Number(item?.productId ?? item?.id);
          const evidence = Number.isSafeInteger(productId) ? ownerEvidence.get(productId) : null;
          const known = Boolean(evidence?.known);
          const ownerId = known ? evidence.ownerId : null;
          const ownershipStatus = !known ? "legacy_unassigned" : ownerId === null ? "platform" : "verified";
          const key = ownershipStatus === "verified" ? `farmer:${ownerId}` : ownershipStatus;
          if (!groups.has(key)) groups.set(key, { ownerId, ownershipStatus, items: [] });
          groups.get(key).items.push({ ...item, farmerUserId: ownerId });
        };
        fulfillmentItems.forEach(addLine);
        if (!groups.size) {
          groups.set("legacy_unassigned", {
            ownerId: null,
            ownershipStatus: "legacy_unassigned",
            items: fulfillmentItems,
          });
        }

        const candidates = [...groups.entries()];
        const keepIndex = candidates.findIndex(([, group]) =>
          group.ownershipStatus === "verified" && Number(group.ownerId) === Number(fulfillment.farmer_user_id));
        const platformIndex = candidates.findIndex(([, group]) => group.ownershipStatus === "platform");
        const ambiguousIndex = candidates.findIndex(([, group]) => group.ownershipStatus === "legacy_unassigned");
        const selectedIndex = keepIndex >= 0 ? keepIndex : fulfillment.farmer_user_id === null && platformIndex >= 0
          ? platformIndex : fulfillment.farmer_user_id === null && ambiguousIndex >= 0
            ? ambiguousIndex : 0;
        const updateGroup = async (id, group) => run(db, `UPDATE order_fulfillments
          SET farmer_user_id=?,ownership_status=?,items_snapshot_json=?
          WHERE id=?`,
        [group.ownerId, group.ownershipStatus, JSON.stringify(group.items), id]);
        const [, retained] = candidates[selectedIndex];
        await updateGroup(fulfillment.id, retained);

        for (let index = 0; index < candidates.length; index += 1) {
          if (index === selectedIndex) continue;
          const [, group] = candidates[index];
          const inserted = await run(db, `INSERT INTO order_fulfillments
            (order_id,farmer_user_id,status,items_snapshot_json,accepted_at,dispatched_at,delivered_at,
             stock_restored_at,created_at,updated_at,ownership_status)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          [fulfillment.order_id, group.ownerId, fulfillment.status, JSON.stringify(group.items),
            fulfillment.accepted_at, fulfillment.dispatched_at, fulfillment.delivered_at,
            fulfillment.stock_restored_at, fulfillment.created_at, fulfillment.updated_at, group.ownershipStatus]);
          const copiedEvents = await all(db, `SELECT * FROM order_status_events
            WHERE fulfillment_id=? ORDER BY created_at,id`, [fulfillment.id]);
          for (const event of copiedEvents) {
            await run(db, `INSERT INTO order_status_events
              (event_key,order_id,fulfillment_id,actor_user_id,actor_role,event_type,from_status,to_status,details_json,created_at)
              VALUES(?,?,?,?,?,?,?,?,?,?)`,
            [`fulfillment:${inserted.lastID}:ownership-copy:${event.id}`, event.order_id, inserted.lastID,
              event.actor_user_id, event.actor_role, event.event_type, event.from_status, event.to_status,
              event.details_json, event.created_at]);
          }
        }
      }

      await run(db, `CREATE UNIQUE INDEX IF NOT EXISTS idx_order_fulfillments_order_farmer
        ON order_fulfillments(order_id,farmer_user_id) WHERE farmer_user_id IS NOT NULL`);
      await run(db, `CREATE UNIQUE INDEX IF NOT EXISTS idx_order_fulfillments_one_platform
        ON order_fulfillments(order_id) WHERE ownership_status='platform'`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_order_fulfillments_ownership_status ON order_fulfillments(ownership_status,updated_at DESC)");
      await run(db, `CREATE UNIQUE INDEX IF NOT EXISTS idx_order_refund_customer_idempotency
        ON order_refund_requests(requested_by_user_id,idempotency_key)
        WHERE source='customer' AND requested_by_user_id IS NOT NULL AND idempotency_key IS NOT NULL`);
      await run(db, `CREATE INDEX IF NOT EXISTS idx_order_refund_idempotency_key
        ON order_refund_requests(idempotency_key) WHERE idempotency_key IS NOT NULL`);
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(35,'refund-idempotency-and-safe-legacy-ownership')");
    }

    if (!versions.has(36)) {
      await run(db, `CREATE TABLE customer_delivery_addresses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        encrypted_payload TEXT NOT NULL,
        encryption_nonce TEXT NOT NULL,
        authentication_tag TEXT NOT NULL,
        key_version INTEGER NOT NULL CHECK (key_version > 0),
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        deleted_at TEXT
      )`);
      await run(db, `CREATE INDEX idx_customer_delivery_addresses_owner
        ON customer_delivery_addresses(customer_user_id,deleted_at,created_at,id)`);
      await run(db, `CREATE UNIQUE INDEX idx_customer_delivery_addresses_one_default
        ON customer_delivery_addresses(customer_user_id)
        WHERE is_default=1 AND deleted_at IS NULL`);
      const orderColumns = new Set((await all(db, "PRAGMA table_info(orders)")).map((row) => row.name));
      if (!orderColumns.has("delivery_address_id")) {
        await run(db, "ALTER TABLE orders ADD COLUMN delivery_address_id INTEGER REFERENCES customer_delivery_addresses(id) ON DELETE RESTRICT");
      }
      if (!orderColumns.has("delivery_request_fingerprint")) {
        await run(db, "ALTER TABLE orders ADD COLUMN delivery_request_fingerprint TEXT");
      }

      await run(db, `CREATE TABLE farmer_delivery_profiles (
        farmer_user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
        configured INTEGER NOT NULL DEFAULT 0 CHECK (configured IN (0,1)),
        delivery_enabled INTEGER NOT NULL DEFAULT 0 CHECK (delivery_enabled IN (0,1)),
        pickup_enabled INTEGER NOT NULL DEFAULT 0 CHECK (pickup_enabled IN (0,1)),
        coverage_mode TEXT CHECK (coverage_mode IS NULL OR coverage_mode IN ('radius','pincode')),
        service_radius_meters INTEGER CHECK (service_radius_meters IS NULL OR service_radius_meters BETWEEN 1 AND 500000),
        preparation_min_minutes INTEGER CHECK (preparation_min_minutes IS NULL OR preparation_min_minutes BETWEEN 1 AND 10080),
        preparation_max_minutes INTEGER CHECK (preparation_max_minutes IS NULL OR preparation_max_minutes BETWEEN 1 AND 10080),
        location_payload_ciphertext TEXT,
        location_payload_nonce TEXT,
        location_payload_tag TEXT,
        key_version INTEGER CHECK (key_version IS NULL OR key_version > 0),
        delivery_location_consent INTEGER NOT NULL DEFAULT 0 CHECK (delivery_location_consent IN (0,1)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CHECK (configured=0 OR ((delivery_enabled=1 OR pickup_enabled=1)
          AND preparation_min_minutes IS NOT NULL AND preparation_max_minutes IS NOT NULL
          AND preparation_min_minutes<=preparation_max_minutes
          AND delivery_location_consent=1)),
        CHECK (delivery_enabled=0 OR coverage_mode IS NOT NULL),
        CHECK (coverage_mode!='radius' OR service_radius_meters IS NOT NULL),
        CHECK (coverage_mode!='pincode' OR service_radius_meters IS NULL)
      )`);
      await run(db, `CREATE TABLE farmer_delivery_pincodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        farmer_user_id INTEGER NOT NULL REFERENCES farmer_delivery_profiles(farmer_user_id) ON DELETE RESTRICT,
        pin_code TEXT NOT NULL CHECK (length(pin_code)=6 AND pin_code NOT GLOB '*[^0-9]*'),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(farmer_user_id,pin_code)
      )`);
      await run(db, "CREATE INDEX idx_farmer_delivery_pincodes_pin ON farmer_delivery_pincodes(pin_code,farmer_user_id)");

      await run(db, `CREATE TABLE order_delivery_quotes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        farmer_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
        farmer_group_key TEXT NOT NULL CHECK (length(farmer_group_key) BETWEEN 1 AND 80),
        selected_method TEXT NOT NULL CHECK (selected_method IN ('delivery','pickup')),
        available_methods_json TEXT NOT NULL,
        coverage_result TEXT NOT NULL CHECK (coverage_result IN ('covered','outside','unknown','not_required')),
        distance_meters_rounded INTEGER CHECK (distance_meters_rounded IS NULL OR distance_meters_rounded>=0),
        eta_earliest_at TEXT,
        eta_latest_at TEXT,
        eta_earliest_duration_minutes INTEGER,
        eta_latest_duration_minutes INTEGER,
        preparation_min_minutes INTEGER,
        preparation_max_minutes INTEGER,
        travel_speed_min_kmh REAL,
        travel_speed_max_kmh REAL,
        straight_line_road_factor REAL,
        delivery_buffer_minutes INTEGER,
        display_rounding_minutes INTEGER,
        model_version TEXT,
        pickup_payload_ciphertext TEXT,
        pickup_payload_nonce TEXT,
        pickup_payload_tag TEXT,
        key_version INTEGER CHECK (key_version IS NULL OR key_version>0),
        destination_fingerprint TEXT,
        quoted_at TEXT NOT NULL,
        UNIQUE(order_id,farmer_group_key),
        CHECK ((eta_earliest_at IS NULL AND eta_latest_at IS NULL
          AND eta_earliest_duration_minutes IS NULL AND eta_latest_duration_minutes IS NULL)
          OR (eta_earliest_at IS NOT NULL AND eta_latest_at IS NOT NULL
          AND eta_earliest_duration_minutes IS NOT NULL AND eta_latest_duration_minutes IS NOT NULL
          AND model_version IS NOT NULL))
      )`);
      await run(db, "CREATE INDEX idx_order_delivery_quotes_farmer ON order_delivery_quotes(farmer_user_id,quoted_at DESC)");
      await run(db, `CREATE TRIGGER order_delivery_quotes_no_update
        BEFORE UPDATE ON order_delivery_quotes BEGIN SELECT RAISE(ABORT,'delivery quote snapshots are immutable'); END`);
      await run(db, `CREATE TRIGGER order_delivery_quotes_no_delete
        BEFORE DELETE ON order_delivery_quotes BEGIN SELECT RAISE(ABORT,'delivery quote snapshots are immutable'); END`);

      await run(db, `CREATE TABLE order_delivery_quote_fulfillments (
        quote_id INTEGER PRIMARY KEY REFERENCES order_delivery_quotes(id) ON DELETE RESTRICT,
        fulfillment_id INTEGER NOT NULL UNIQUE REFERENCES order_fulfillments(id) ON DELETE RESTRICT,
        linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, `CREATE TABLE order_fulfillment_eta (
        fulfillment_id INTEGER PRIMARY KEY REFERENCES order_fulfillments(id) ON DELETE RESTRICT,
        earliest_at TEXT NOT NULL,
        latest_at TEXT NOT NULL,
        updated_by_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
        updated_by_role TEXT NOT NULL CHECK (updated_by_role IN ('system','farmer','admin')),
        update_reason TEXT NOT NULL CHECK (length(update_reason) BETWEEN 1 AND 500),
        updated_at TEXT NOT NULL,
        CHECK (earliest_at<=latest_at)
      )`);
      await run(db, "CREATE INDEX idx_order_fulfillment_eta_latest ON order_fulfillment_eta(latest_at)");

      await run(db, `CREATE TABLE order_delivery_exceptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        fulfillment_id INTEGER NOT NULL REFERENCES order_fulfillments(id) ON DELETE RESTRICT,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
        reason TEXT NOT NULL CHECK (length(reason) BETWEEN 4 AND 500),
        resolution TEXT CHECK (resolution IS NULL OR length(resolution) BETWEEN 4 AND 500),
        opened_by_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        resolved_by_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_at TEXT,
        CHECK ((status='open' AND resolved_by_user_id IS NULL AND resolved_at IS NULL)
          OR (status='resolved' AND resolved_by_user_id IS NOT NULL AND resolved_at IS NOT NULL
          AND resolution IS NOT NULL))
      )`);
      await run(db, "CREATE INDEX idx_order_delivery_exceptions_status ON order_delivery_exceptions(status,created_at,id)");
      await run(db, "CREATE INDEX idx_order_delivery_exceptions_fulfillment ON order_delivery_exceptions(fulfillment_id,status)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(36,'delivery-addresses-coverage-quotes-and-exceptions')");
    }

    if (!versions.has(37)) {
      const productColumns = new Set((await all(db, "PRAGMA table_info(products)")).map((row) => row.name));
      if (!productColumns.has("catalogue_seed_key")) {
        await run(db, "ALTER TABLE products ADD COLUMN catalogue_seed_key TEXT");
      }
      await run(db, `CREATE UNIQUE INDEX IF NOT EXISTS idx_products_catalogue_seed_key
        ON products(catalogue_seed_key) WHERE catalogue_seed_key IS NOT NULL`);
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(37,'m13-stable-catalogue-import-keys')");
    }

    if (!versions.has(38)) {
      // M14 keeps the existing marketplace model: a farmer-owned product row is the
      // offer, while an ownerless M13 row is the canonical catalogue product. The
      // catalogue_product_id link lets several farmer offers share one catalogue
      // record, image and attribution without duplicating the catalogue itself.
      const userColumns = new Set((await all(db, "PRAGMA table_info(users)")).map((row) => row.name));
      if (!userColumns.has("is_demo")) {
        await run(db, "ALTER TABLE users ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1))");
      }
      const productColumns = new Set((await all(db, "PRAGMA table_info(products)")).map((row) => row.name));
      if (!productColumns.has("catalogue_product_id")) {
        await run(db, "ALTER TABLE products ADD COLUMN catalogue_product_id INTEGER REFERENCES products(id) ON DELETE RESTRICT");
      }
      if (!productColumns.has("offer_seed_key")) {
        await run(db, "ALTER TABLE products ADD COLUMN offer_seed_key TEXT");
      }
      await run(db, "CREATE INDEX IF NOT EXISTS idx_products_catalogue_offers ON products(catalogue_product_id,approval_status,available,quantity)");
      await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_products_offer_seed_key ON products(offer_seed_key) WHERE offer_seed_key IS NOT NULL");
      await run(db, `CREATE UNIQUE INDEX IF NOT EXISTS idx_products_farmer_catalogue_offer
        ON products(owner_user_id,catalogue_product_id)
        WHERE owner_user_id IS NOT NULL AND catalogue_product_id IS NOT NULL`);

      // OTP issuance and verification have independent account/IP buckets. Rebuild
      // the scope constraint without discarding existing authentication counters.
      await run(db, "DROP INDEX IF EXISTS idx_auth_rate_limits_expiry");
      await run(db, "DROP INDEX IF EXISTS idx_auth_rate_limits_scope_key");
      await run(db, "ALTER TABLE auth_rate_limits RENAME TO auth_rate_limits_v38");
      await run(db, `CREATE TABLE auth_rate_limits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL CHECK (scope IN ('ip','account','ip_account','subnet','signup','password_reset','password_reset_ip','password_reset_token','email_verification_resend','login_failure','email_change_account','email_change_ip','otp_request_account','otp_request_ip','otp_verify_account','otp_verify_ip')),
        key_hash TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        window_ms INTEGER NOT NULL CHECK (window_ms >= 1000),
        count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
        expires_at INTEGER NOT NULL,
        UNIQUE(scope,key_hash,window_start)
      )`);
      await run(db, `INSERT INTO auth_rate_limits(id,scope,key_hash,window_start,window_ms,count,expires_at)
        SELECT id,scope,key_hash,window_start,window_ms,count,expires_at FROM auth_rate_limits_v38`);
      await run(db, "DROP TABLE auth_rate_limits_v38");
      await run(db, "CREATE INDEX idx_auth_rate_limits_expiry ON auth_rate_limits(expires_at)");
      await run(db, "CREATE INDEX idx_auth_rate_limits_scope_key ON auth_rate_limits(scope,key_hash,expires_at)");

      // Registration OTP challenges never store the six-digit code in plaintext. A
      // new challenge invalidates older unused challenges for the same account.
      await run(db, `CREATE TABLE IF NOT EXISTS registration_otp_challenges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        otp_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        attempts_remaining INTEGER NOT NULL CHECK (attempts_remaining >= 0),
        max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 20),
        last_sent_at TEXT NOT NULL,
        request_ip_hash TEXT,
        used_at TEXT,
        invalidated_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_registration_otp_user_active ON registration_otp_challenges(user_id,used_at,invalidated_at,expires_at)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_registration_otp_expiry ON registration_otp_challenges(expires_at)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(38,'farmer-offers-catalogue-links-and-otp-registration')");
    }

    if (!versions.has(39)) {
      // M17 push foundation. The endpoint hash is unique per user so repeated
      // subscriptions from the same browser update one row instead of growing
      // the table. Delivery stays disabled until VAPID configuration exists.
      await run(db, `CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL,
        endpoint_hash TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen_at TEXT,
        UNIQUE(user_id,endpoint_hash)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(39,'pwa-push-subscription-foundation')");
    }

    if (!versions.has(40)) {
      await run(db, `CREATE TABLE IF NOT EXISTS admin_activity_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        actor_role TEXT NOT NULL CHECK(actor_role='admin'),
        action TEXT NOT NULL CHECK(length(action) BETWEEN 2 AND 80),
        entity_type TEXT NOT NULL CHECK(length(entity_type) BETWEEN 1 AND 40),
        entity_id TEXT NOT NULL CHECK(length(entity_id) BETWEEN 1 AND 100),
        request_id TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(metadata_json)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_admin_activity_created ON admin_activity_events(created_at DESC,id DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_admin_activity_action_created ON admin_activity_events(action,created_at DESC,id DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_admin_activity_target ON admin_activity_events(entity_type,entity_id,created_at DESC,id DESC)");
      await run(db, `CREATE TRIGGER IF NOT EXISTS admin_activity_events_no_update
        BEFORE UPDATE ON admin_activity_events BEGIN SELECT RAISE(ABORT,'admin activity events are immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS admin_activity_events_no_delete
        BEFORE DELETE ON admin_activity_events BEGIN SELECT RAISE(ABORT,'admin activity events are immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS admin_activity_from_user_audit
        AFTER INSERT ON admin_audit_logs WHEN NEW.action IN ('role_change','status_change') BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),NEW.admin_user_id,'admin',
            CASE NEW.action WHEN 'role_change' THEN 'user.role_changed' ELSE 'user.status_changed' END,
            'user',CAST(NEW.target_user_id AS TEXT),json_object('from_value',NEW.old_value,'to_value',NEW.new_value));
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS admin_activity_from_product_moderation
        AFTER INSERT ON product_moderation_history BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),NEW.admin_id,'admin',
            CASE NEW.new_status WHEN 'approved' THEN 'product.approved' WHEN 'rejected' THEN 'product.rejected' ELSE 'product.moderation_changed' END,
            'product',CAST(NEW.product_id AS TEXT),json_object('from_status',NEW.previous_status,'to_status',NEW.new_status));
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS admin_activity_from_farmer_review
        AFTER INSERT ON admin_audit_logs WHEN NEW.action LIKE 'farmer_application_%' BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),NEW.admin_user_id,'admin',
            'farmer.application_reviewed','user',CAST(NEW.target_user_id AS TEXT),json_object('action',NEW.action,'from_status',NEW.old_value,'to_status',NEW.new_value));
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS admin_activity_from_category
        AFTER INSERT ON category_admin_events BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),NEW.admin_id,'admin','category.'||NEW.action,
            'category',CAST(NEW.category_id AS TEXT),json_object('event_id',NEW.id));
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS admin_activity_from_inventory
        AFTER INSERT ON legacy_inventory_events BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),NEW.admin_user_id,'admin','product.inventory_changed',
            'product',CAST(NEW.product_id AS TEXT),json_object('from_quantity',NEW.previous_quantity,'to_quantity',NEW.new_quantity));
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS admin_activity_from_order_status
        AFTER INSERT ON order_status_events WHEN NEW.actor_role='admin' AND NEW.actor_user_id IS NOT NULL BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          VALUES(lower(hex(randomblob(16))),COALESCE(NEW.actor_user_id,0),'admin',
            CASE WHEN NEW.fulfillment_id IS NULL THEN 'order.status_changed' ELSE 'order.fulfillment_status_changed' END,
            CASE WHEN NEW.fulfillment_id IS NULL THEN 'order' ELSE 'fulfillment' END,
            CAST(COALESCE(NEW.fulfillment_id,NEW.order_id) AS TEXT),
            json_object('from_status',NEW.from_status,'to_status',NEW.to_status,'event_type',NEW.event_type,'order_id',NEW.order_id));
        END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS admin_activity_from_image_rights
        AFTER INSERT ON image_rights_events WHEN NEW.action='admin_reviewed' BEGIN
          INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json)
          SELECT lower(hex(randomblob(16))),NEW.actor_user_id,'admin','image.rights_decision','product_image',
            CAST(NEW.product_image_id AS TEXT),json_object('from_status',json_extract(NEW.before_json,'$.rights_status'),
              'to_status',json_extract(NEW.after_json,'$.rights_status'))
          WHERE EXISTS(SELECT 1 FROM users WHERE id=NEW.actor_user_id AND role='admin');
        END`);
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(40,'admin-analytics-and-immutable-activity-events')");
    }

    if (!versions.has(41)) {
      // M22 durable push delivery queue. One row per device and event, so a retried
      // request, a replayed lifecycle event or a worker restart cannot send the same
      // push twice. The job stores no endpoint and no subscription key: those stay in
      // push_subscriptions and are read at send time. A revoked subscription removes
      // the device row but keeps the job history for audit (subscription_id becomes NULL).
      await run(db, `CREATE TABLE IF NOT EXISTS notification_delivery_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        order_id INTEGER REFERENCES orders(id) ON DELETE CASCADE,
        subscription_id INTEGER REFERENCES push_subscriptions(id) ON DELETE SET NULL,
        event_key TEXT NOT NULL CHECK(length(event_key) BETWEEN 1 AND 200),
        event_type TEXT NOT NULL CHECK(length(event_type) BETWEEN 1 AND 80),
        audience TEXT NOT NULL CHECK(audience IN ('customer','farmer','admin')),
        title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
        body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 300),
        link_path TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','processing','delivered','retrying','failed','expired')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        max_attempts INTEGER NOT NULL DEFAULT 6 CHECK(max_attempts BETWEEN 1 AND 50),
        next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_attempt_at TEXT,
        delivered_at TEXT,
        expires_at TEXT NOT NULL,
        last_error TEXT CHECK(last_error IS NULL OR length(last_error) <= 500),
        error_class TEXT CHECK(error_class IS NULL OR length(error_class) <= 40),
        processing_worker TEXT,
        processing_lease_until TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(subscription_id,event_key)
      )`);
      await run(db, "CREATE INDEX IF NOT EXISTS idx_notification_jobs_due ON notification_delivery_jobs(status,next_attempt_at)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_notification_jobs_lease ON notification_delivery_jobs(status,processing_lease_until)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_notification_jobs_user_created ON notification_delivery_jobs(user_id,created_at DESC,id DESC)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_notification_jobs_order ON notification_delivery_jobs(order_id,created_at,id)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(41,'durable-push-notification-delivery')");
    }

    if (!versions.has(42)) {
      const orderColumns = new Set((await all(db, "PRAGMA table_info(orders)")).map((row) => row.name));
      for (const [name, type] of [
        ["order_address_ciphertext", "TEXT"],
        ["order_address_nonce", "TEXT"],
        ["order_address_authentication_tag", "TEXT"],
        ["order_address_format_version", "INTEGER"],
        ["order_address_key_version", "INTEGER"],
      ]) {
        if (!orderColumns.has(name)) await run(db, `ALTER TABLE orders ADD COLUMN ${name} ${type}`);
      }
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(42,'encrypted-order-address-snapshots')");
    }

    if (!versions.has(43)) {
      const fulfillmentColumns = new Set((await all(db, "PRAGMA table_info(order_fulfillments)")).map((row) => row.name));
      if (!fulfillmentColumns.has("responsible_farmer_user_id")) {
        await run(db, "ALTER TABLE order_fulfillments ADD COLUMN responsible_farmer_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT");
      }
      await run(db, `UPDATE order_fulfillments SET responsible_farmer_user_id=farmer_user_id
        WHERE responsible_farmer_user_id IS NULL AND farmer_user_id IS NOT NULL`);
      await run(db, `CREATE INDEX IF NOT EXISTS idx_order_fulfillments_responsible_status
        ON order_fulfillments(responsible_farmer_user_id,status,updated_at DESC)`);
      await run(db, `CREATE TABLE IF NOT EXISTS order_fulfillment_responsibility_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fulfillment_id INTEGER NOT NULL REFERENCES order_fulfillments(id) ON DELETE RESTRICT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        from_responsible_farmer_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
        to_responsible_farmer_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 10 AND 500),
        created_at TEXT NOT NULL,
        CHECK (from_responsible_farmer_user_id IS NULL OR from_responsible_farmer_user_id<>to_responsible_farmer_user_id)
      )`);
      await run(db, `CREATE INDEX IF NOT EXISTS idx_fulfillment_responsibility_history
        ON order_fulfillment_responsibility_events(fulfillment_id,created_at,id)`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS fulfillment_responsibility_events_no_update
        BEFORE UPDATE ON order_fulfillment_responsibility_events BEGIN SELECT RAISE(ABORT,'fulfillment responsibility history is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS fulfillment_responsibility_events_no_delete
        BEFORE DELETE ON order_fulfillment_responsibility_events BEGIN SELECT RAISE(ABORT,'fulfillment responsibility history is immutable'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS fulfillment_responsibility_default_insert
        AFTER INSERT ON order_fulfillments
        WHEN NEW.responsible_farmer_user_id IS NULL AND NEW.farmer_user_id IS NOT NULL
        BEGIN UPDATE order_fulfillments SET responsible_farmer_user_id=NEW.farmer_user_id WHERE id=NEW.id; END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS fulfillment_responsibility_default_update
        AFTER UPDATE OF farmer_user_id ON order_fulfillments
        WHEN NEW.responsible_farmer_user_id IS NULL AND NEW.farmer_user_id IS NOT NULL
        BEGIN UPDATE order_fulfillments SET responsible_farmer_user_id=NEW.farmer_user_id WHERE id=NEW.id; END`);
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(43,'current-fulfillment-responsibility-and-audited-reassignment')");
    }

    if (!versions.has(44)) {
      // M23.6 keeps the existing open/resolved model and derives the acknowledged
      // state from acknowledged_at. An acknowledged exception is still operationally
      // open, so ETA qualification and open-exception counts keep working unchanged.
      const exceptionColumns = new Set((await all(db, "PRAGMA table_info(order_delivery_exceptions)")).map((row) => row.name));
      if (!exceptionColumns.has("acknowledged_at")) {
        await run(db, "ALTER TABLE order_delivery_exceptions ADD COLUMN acknowledged_at TEXT");
      }
      if (!exceptionColumns.has("acknowledged_by_user_id")) {
        await run(db, "ALTER TABLE order_delivery_exceptions ADD COLUMN acknowledged_by_user_id INTEGER REFERENCES users(id) ON DELETE RESTRICT");
      }
      await run(db, `CREATE INDEX IF NOT EXISTS idx_order_delivery_exceptions_state
        ON order_delivery_exceptions(status,acknowledged_at,created_at DESC,id DESC)`);
      await run(db, `CREATE TABLE IF NOT EXISTS order_delivery_exception_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        exception_id INTEGER NOT NULL REFERENCES order_delivery_exceptions(id) ON DELETE RESTRICT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        fulfillment_id INTEGER NOT NULL REFERENCES order_fulfillments(id) ON DELETE RESTRICT,
        event_key TEXT NOT NULL UNIQUE,
        action TEXT NOT NULL CHECK (action IN ('opened','acknowledged','note','resolved','reopened')),
        from_state TEXT CHECK (from_state IS NULL OR from_state IN ('open','acknowledged','resolved')),
        to_state TEXT NOT NULL CHECK (to_state IN ('open','acknowledged','resolved')),
        actor_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        actor_role TEXT NOT NULL CHECK (actor_role IN ('admin','system')),
        note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 500),
        created_at TEXT NOT NULL
      )`);
      await run(db, `CREATE INDEX IF NOT EXISTS idx_delivery_exception_events_exception
        ON order_delivery_exception_events(exception_id,created_at,id)`);
      await run(db, `CREATE INDEX IF NOT EXISTS idx_delivery_exception_events_action
        ON order_delivery_exception_events(action,created_at DESC,id DESC)`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS order_delivery_exception_events_no_update
        BEFORE UPDATE ON order_delivery_exception_events BEGIN SELECT RAISE(ABORT,'delivery exception history is append-only'); END`);
      await run(db, `CREATE TRIGGER IF NOT EXISTS order_delivery_exception_events_no_delete
        BEFORE DELETE ON order_delivery_exception_events BEGIN SELECT RAISE(ABORT,'delivery exception history is append-only'); END`);
      // Additive backfill: existing exceptions keep their approved open/resolved
      // meaning and gain the matching audit rows. Inserts are idempotent.
      await run(db, `INSERT OR IGNORE INTO order_delivery_exception_events
        (exception_id,order_id,fulfillment_id,event_key,action,from_state,to_state,actor_user_id,actor_role,note,created_at)
        SELECT id,order_id,fulfillment_id,'delivery-exception:'||id||':opened','opened',NULL,'open',
          opened_by_user_id,'admin',reason,created_at
        FROM order_delivery_exceptions`);
      await run(db, `INSERT OR IGNORE INTO order_delivery_exception_events
        (exception_id,order_id,fulfillment_id,event_key,action,from_state,to_state,actor_user_id,actor_role,note,created_at)
        SELECT id,order_id,fulfillment_id,'delivery-exception:'||id||':resolved','resolved','open','resolved',
          resolved_by_user_id,'admin',resolution,resolved_at
        FROM order_delivery_exceptions WHERE status='resolved'`);
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(44,'delivery-exception-queue-workflow-and-append-only-audit')");
    }

    if (!versions.has(45)) {
      // M23.6.1: a durable lifecycle cycle makes each acknowledge/resolve/reopen
      // transition addressable even after a reopen. Existing rows belong to cycle 1;
      // the default is constant so SQLite can add the NOT NULL column in place.
      const exceptionColumns = new Set((await all(db, "PRAGMA table_info(order_delivery_exceptions)")).map((row) => row.name));
      if (!exceptionColumns.has("lifecycle_cycle")) {
        await run(db, "ALTER TABLE order_delivery_exceptions ADD COLUMN lifecycle_cycle INTEGER NOT NULL DEFAULT 1 CHECK (lifecycle_cycle >= 1)");
      }
      const eventColumns = new Set((await all(db, "PRAGMA table_info(order_delivery_exception_events)")).map((row) => row.name));
      if (!eventColumns.has("lifecycle_cycle")) {
        await run(db, "ALTER TABLE order_delivery_exception_events ADD COLUMN lifecycle_cycle INTEGER NOT NULL DEFAULT 1 CHECK (lifecycle_cycle >= 1)");
      }
      await run(db, `CREATE INDEX IF NOT EXISTS idx_delivery_exception_events_cycle
        ON order_delivery_exception_events(exception_id,lifecycle_cycle,id)`);
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(45,'delivery-exception-lifecycle-cycles')");
    }

    if (!versions.has(46)) {
      // Product discovery listing order indexes. Justified by isolated 12k-row query-plan
      // checks; rollback statements live in productDiscoveryQuery.DISCOVERY_INDEX_ROLLBACK.
      for (const statement of DISCOVERY_INDEX_STATEMENTS) await run(db, statement);
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(46,'product-discovery-listing-indexes')");
    }

    if (!versions.has(47)) {
      const productColumns = new Set((await all(db, "PRAGMA table_info(products)")).map((row) => row.name));
      if (!productColumns.has("is_demo")) {
        await run(db, "ALTER TABLE products ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0 CHECK (is_demo IN (0,1))");
      }
      await run(db, "CREATE INDEX IF NOT EXISTS idx_products_is_demo ON products(is_demo,approval_status,available)");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(47,'product-demo-listing-flag')");
    }

    if (!versions.has(48)) {
      // Preserve existing password proofs while adding purpose-bound MFA proofs.
      for (const table of ["google_reauth_flows", "google_reauth_proofs"]) {
        const definition = await get(db, "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", [table]);
        const sql = definition.sql.replace("CHECK(operation='set_password')", "CHECK(operation IN ('set_password','mfa_setup','mfa_disable'))");
        if (sql === definition.sql) throw new Error("Unexpected Google reauthentication schema");
        await run(db, `ALTER TABLE ${table} RENAME TO ${table}_old`);
        await run(db, sql);
        await run(db, `INSERT INTO ${table} SELECT * FROM ${table}_old`);
        await run(db, `DROP TABLE ${table}_old`);
      }
      await run(db, "CREATE INDEX IF NOT EXISTS idx_google_reauth_flows_expiry ON google_reauth_flows(expires_at)");
      await run(db, "CREATE INDEX IF NOT EXISTS idx_google_reauth_proofs_cleanup ON google_reauth_proofs(expires_at,consumed_at,id)");
      await run(db, "ALTER TABLE users ADD COLUMN mfa_setup_session_id TEXT");
      await run(db, "ALTER TABLE users ADD COLUMN mfa_setup_expires_at TEXT");
      await run(db, "INSERT INTO schema_migrations(version,name) VALUES(48,'google-mfa-step-up-purposes')");
    }

    await run(db, "COMMIT");
  } catch (error) {
    await run(db, "ROLLBACK").catch(() => {});
    throw error;
  }
}

// Reinstalling IF NOT EXISTS triggers is safe after source-table rebuilds: it only
// restores future mirroring and never replays historical source rows.
async function installAdminActivityTriggers(db) {
  const triggers = [
    `CREATE TRIGGER IF NOT EXISTS admin_activity_from_user_audit AFTER INSERT ON admin_audit_logs WHEN NEW.action IN ('role_change','status_change') BEGIN INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json) VALUES(lower(hex(randomblob(16))),NEW.admin_user_id,'admin',CASE NEW.action WHEN 'role_change' THEN 'user.role_changed' ELSE 'user.status_changed' END,'user',CAST(NEW.target_user_id AS TEXT),json_object('from_value',NEW.old_value,'to_value',NEW.new_value)); END`,
    `CREATE TRIGGER IF NOT EXISTS admin_activity_from_product_moderation AFTER INSERT ON product_moderation_history BEGIN INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json) VALUES(lower(hex(randomblob(16))),NEW.admin_id,'admin',CASE NEW.new_status WHEN 'approved' THEN 'product.approved' WHEN 'rejected' THEN 'product.rejected' ELSE 'product.moderation_changed' END,'product',CAST(NEW.product_id AS TEXT),json_object('from_status',NEW.previous_status,'to_status',NEW.new_status)); END`,
    `CREATE TRIGGER IF NOT EXISTS admin_activity_from_farmer_review AFTER INSERT ON admin_audit_logs WHEN NEW.action LIKE 'farmer_application_%' BEGIN INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json) VALUES(lower(hex(randomblob(16))),NEW.admin_user_id,'admin','farmer.application_reviewed','user',CAST(NEW.target_user_id AS TEXT),json_object('action',NEW.action,'from_status',NEW.old_value,'to_status',NEW.new_value)); END`,
    `CREATE TRIGGER IF NOT EXISTS admin_activity_from_category AFTER INSERT ON category_admin_events BEGIN INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json) VALUES(lower(hex(randomblob(16))),NEW.admin_id,'admin','category.'||NEW.action,'category',CAST(NEW.category_id AS TEXT),json_object('event_id',NEW.id)); END`,
    `CREATE TRIGGER IF NOT EXISTS admin_activity_from_inventory AFTER INSERT ON legacy_inventory_events BEGIN INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json) VALUES(lower(hex(randomblob(16))),NEW.admin_user_id,'admin','product.inventory_changed','product',CAST(NEW.product_id AS TEXT),json_object('from_quantity',NEW.previous_quantity,'to_quantity',NEW.new_quantity)); END`,
    `CREATE TRIGGER IF NOT EXISTS admin_activity_from_order_status AFTER INSERT ON order_status_events WHEN NEW.actor_role='admin' AND NEW.actor_user_id IS NOT NULL BEGIN INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json) VALUES(lower(hex(randomblob(16))),NEW.actor_user_id,'admin',CASE WHEN NEW.fulfillment_id IS NULL THEN 'order.status_changed' ELSE 'order.fulfillment_status_changed' END,CASE WHEN NEW.fulfillment_id IS NULL THEN 'order' ELSE 'fulfillment' END,CAST(COALESCE(NEW.fulfillment_id,NEW.order_id) AS TEXT),json_object('from_status',NEW.from_status,'to_status',NEW.to_status,'event_type',NEW.event_type,'order_id',NEW.order_id)); END`,
    `CREATE TRIGGER IF NOT EXISTS admin_activity_from_image_rights AFTER INSERT ON image_rights_events WHEN NEW.action='admin_reviewed' BEGIN INSERT INTO admin_activity_events(event_id,actor_user_id,actor_role,action,entity_type,entity_id,metadata_json) SELECT lower(hex(randomblob(16))),NEW.actor_user_id,'admin','image.rights_decision','product_image',CAST(NEW.product_image_id AS TEXT),json_object('from_status',json_extract(NEW.before_json,'$.rights_status'),'to_status',json_extract(NEW.after_json,'$.rights_status')) WHERE EXISTS(SELECT 1 FROM users WHERE id=NEW.actor_user_id AND role='admin'); END`,
  ];
  for (const sql of triggers) await run(db, sql);
}

function createDatabase(filePath = process.env.DB_FILE || path.join(__dirname, "db.sqlite")) {
  const resolved = filePath === ":memory:" ? filePath : path.isAbsolute(filePath) ? filePath : path.resolve(__dirname, filePath);
  // Refuse to start against a missing/unwritable database directory so a wrong
  // working directory cannot silently create a second empty database.
  if (resolved !== ":memory:") {
    const directory = path.dirname(resolved);
    let stats;
    try { stats = fs.statSync(directory); } catch (error) {
      if (error && error.code === "ENOENT") throw new Error(`Database directory does not exist: ${directory}. Create the persistent directory and set DB_FILE correctly.`);
      throw error;
    }
    if (!stats.isDirectory()) throw new Error(`Database path parent is not a directory: ${directory}`);
    try { fs.accessSync(directory, fs.constants.W_OK); } catch {
      throw new Error(`Database directory is not writable: ${directory}`);
    }
  }
  const db = new sqlite3.Database(resolved);
  db.configure("busyTimeout", 5000);
  db.ready = (async () => {
    await run(db, "PRAGMA foreign_keys = ON");
    const fk = await get(db, "PRAGMA foreign_keys");
    if (Number(fk?.foreign_keys) !== 1) throw new Error("Unable to enable SQLite foreign keys");
    await run(db, "PRAGMA recursive_triggers = ON");
    const rt = await get(db, "PRAGMA recursive_triggers");
    if (Number(rt?.recursive_triggers) !== 1) throw new Error("Unable to enable SQLite recursive triggers");
    await run(db, "PRAGMA busy_timeout = 30000");
    // Enable WAL mode and verify it actually took effect. Retry because concurrent
    // processes opening the same database may briefly hold the lock.
    let walSet = false;
    for (let attempt = 0; attempt < 60 && !walSet; attempt++) {
      // If already WAL, skip setting.
      try {
        const cur = await get(db, "PRAGMA journal_mode");
        if (String(cur?.journal_mode).toLowerCase() === "wal") { walSet = true; break; }
      } catch {}
      try {
        await run(db, "PRAGMA journal_mode = WAL");
        walSet = true;
      } catch (error) {
        if (error && error.code === "SQLITE_BUSY") {
          await new Promise((resolve) => setTimeout(resolve, 25 + attempt * 25));
          continue;
        }
        // Unknown error: check if it ended up WAL anyway.
        try {
          const cur2 = await get(db, "PRAGMA journal_mode");
          if (String(cur2?.journal_mode).toLowerCase() === "wal") { walSet = true; break; }
        } catch {}
        if (!walSet) throw error;
      }
    }
    if (!walSet) {
      try {
        const final = await get(db, "PRAGMA journal_mode");
        if (String(final?.journal_mode).toLowerCase() === "wal") walSet = true;
      } catch {}
    }
    const jm = await get(db, "PRAGMA journal_mode").catch(() => ({ journal_mode: "unknown" }));
    const mode = String(jm?.journal_mode).toLowerCase();
    if (mode !== "wal") {
      // In test environments, concurrent processes may transiently prevent WAL
      // activation; do not fail the whole suite. Production startup is strict.
      const isTest = process.env.NODE_ENV === "test" || process.env.DEPLOYMENT_ENV === "test";
      if (!isTest) throw new Error("Unable to enable SQLite WAL mode");
      console.warn(`SQLite WAL mode not enabled (${mode}); continuing in test mode.`);
    }
    await run(db, "PRAGMA synchronous = NORMAL").catch(() => {});
    await migrateDatabase(db);
    await installAdminActivityTriggers(db);
  })();
  db.ready.catch(() => {});
  db.filePath = resolved;
  let closePromise = null;
  db.closeAsync = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      // Never close the handle underneath an in-flight startup/migration; wait
      // for initialization to settle so pending callbacks reject cleanly or commit.
      try { await db.ready; } catch (_) {}
      await new Promise((resolve, reject) => {
        // Checkpoint WAL before close so no committed data is left in the WAL file.
        db.run("PRAGMA wal_checkpoint(TRUNCATE)", () => {
          db.close((error) => error ? reject(error) : resolve());
        });
      });
    })();
    return closePromise;
  };
  // Expose WAL mode for verification/tests.
  db.getJournalMode = async () => {
    const row = await get(db, "PRAGMA journal_mode");
    return String(row?.journal_mode || "").toLowerCase();
  };
  return db;
}
const database = createDatabase();
database.runAsync = run;
database.allAsync = all;
database.createDatabase = createDatabase;
database.migrateDatabase = migrateDatabase;
database.installAdminActivityTriggers = installAdminActivityTriggers;
module.exports = database;
