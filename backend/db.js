const crypto = require("node:crypto");
const path = require("node:path");
const sqlite3 = require("sqlite3").verbose();
const { normalizeProductSearchText } = require("./productSearch");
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

async function migrateDatabase(db) {
  await run(db, "PRAGMA foreign_keys = ON");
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

    await run(db, "COMMIT");
  } catch (error) {
    await run(db, "ROLLBACK").catch(() => {});
    throw error;
  }
}

function createDatabase(filePath = process.env.DB_FILE || path.join(__dirname, "db.sqlite")) {
  const resolved = filePath === ":memory:" ? filePath : path.isAbsolute(filePath) ? filePath : path.resolve(__dirname, filePath);
  const db = new sqlite3.Database(resolved);
  db.configure("busyTimeout", 5000);
  db.ready = migrateDatabase(db);
  db.filePath = resolved;
  db.closeAsync = () => new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  return db;
}
const database = createDatabase();
database.runAsync = run;
database.allAsync = all;
database.createDatabase = createDatabase;
database.migrateDatabase = migrateDatabase;
module.exports = database;
