"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, "migrations");
const DEFAULT_TRACKING_TABLE = "postgres_schema_migrations";
const DEFAULT_LOCK_KEY = BigInt("4207927314659712341");
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function migrationError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details && typeof details === "object") {
    for (const [key, value] of Object.entries(details)) {
      if (value !== undefined) error[key] = value;
    }
  }
  return error;
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function quoteIdent(name) {
  if (typeof name !== "string" || !IDENTIFIER_RE.test(name)) {
    throw migrationError("MIGRATION_IDENTIFIER_INVALID", "Invalid PostgreSQL identifier.");
  }
  return `"${name}"`;
}

function loadMigrations(directory) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    throw migrationError("MIGRATION_DIRECTORY_UNREADABLE", "Unable to read the PostgreSQL migration directory.", {
      directory,
      driverCode: safeDriverCode(error),
    });
  }

  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();

  const migrations = files.map((file) => {
    const fullPath = path.join(directory, file);
    const versionMatch = /^(\d+)/.exec(file);
    if (!versionMatch) {
      throw migrationError("MIGRATION_NAME_INVALID", `Migration file name must begin with a numeric version: ${file}`);
    }
    const version = Number(versionMatch[1]);
    if (!Number.isSafeInteger(version) || version < 1) {
      throw migrationError("MIGRATION_VERSION_INVALID", `Migration version must be a positive safe integer: ${file}`);
    }
    const sql = fs.readFileSync(fullPath, "utf8");
    return {
      version,
      name: path.basename(file, ".sql"),
      file,
      path: fullPath,
      sql,
      checksum: crypto.createHash("sha256").update(sql, "utf8").digest("hex"),
    };
  });

  const seenVersions = new Set();
  for (const migration of migrations) {
    if (seenVersions.has(migration.version)) {
      throw migrationError("MIGRATION_VERSION_DUPLICATE", `Duplicate PostgreSQL migration version ${migration.version}.`, {
        version: migration.version,
      });
    }
    seenVersions.add(migration.version);
  }

  return migrations.sort((left, right) => {
    if (left.version !== right.version) return left.version - right.version;
    return left.name.localeCompare(right.name);
  });
}

function safeDriverCode(error) {
  const code = error && typeof error.code === "string" ? error.code : "";
  return /^[A-Za-z0-9_.-]{1,32}$/.test(code) ? code : undefined;
}

async function resolvePool(options) {
  const settings = options && typeof options === "object" ? options : {};
  if (settings.pool && typeof settings.pool.connect === "function") {
    return { pool: settings.pool, owned: false };
  }
  if (settings.adapter && settings.adapter.client === "postgres" && settings.adapter.postgres) {
    const pool = settings.adapter.postgres.getPool();
    return { pool, owned: false };
  }

  const readDatabaseConfig = require("../databaseConfig").readDatabaseConfig;
  const { createPostgresPool } = require("../postgres");
  const config = settings.config || readDatabaseConfig(settings.env || process.env);
  const pool = createPostgresPool(config, settings.postgresOptions || {});
  return { pool, owned: true };
}

async function withMigrationClient(options, work) {
  const { pool, owned } = await resolvePool(options);
  const client = await pool.connect();
  let lockAcquired = false;
  try {
    return await work(client, async () => {
      const result = await client.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [DEFAULT_LOCK_KEY.toString()]);
      const acquired = Boolean(result && result.rows && result.rows[0] && result.rows[0].acquired);
      if (!acquired) {
        throw migrationError("MIGRATION_LOCK_NOT_ACQUIRED", "Another PostgreSQL migration process holds the migration lock.");
      }
      lockAcquired = true;
    });
  } finally {
    if (lockAcquired) {
      try {
        await client.query("SELECT pg_advisory_unlock($1::bigint)", [DEFAULT_LOCK_KEY.toString()]);
      } catch {
        // Unlock failures are reported by the outer error path; never hide the original result.
      }
    }
    client.release();
    if (owned) {
      try {
        await pool.end();
      } catch {
        // Pool shutdown errors are non-fatal after migration completion.
      }
    }
  }
}

function trackingTableSql(tableName) {
  const table = quoteIdent(tableName);
  return `
    CREATE TABLE IF NOT EXISTS ${table} (
      "version" INTEGER PRIMARY KEY,
      "name" TEXT NOT NULL,
      "checksum" TEXT NOT NULL,
      "executed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `;
}

async function runPostgresMigrations(options = {}) {
  const settings = options && typeof options === "object" ? options : {};
  const migrationsDir = settings.migrationsDir || DEFAULT_MIGRATIONS_DIR;
  const trackingTable = settings.trackingTable || DEFAULT_TRACKING_TABLE;
  const migrations = loadMigrations(migrationsDir);
  const logger = settings.logger && typeof settings.logger.info === "function" ? settings.logger : null;

  return withMigrationClient(settings, async (client, acquireLock) => {
    await acquireLock();

    await client.query("BEGIN");
    try {
      await client.query(trackingTableSql(trackingTable));
      // Ensure non-owner roles never retain write/DDL-like privileges on the
      // migration history table even when default privileges grant DML on new tables.
      await client.query(`
        DO $$
        DECLARE
          v_table regclass := to_regclass(${`'${trackingTable}'`});
          v_owner oid;
          v_grantee oid;
          v_role text;
        BEGIN
          IF v_table IS NULL THEN
            RETURN;
          END IF;
          SELECT c.relowner INTO v_owner FROM pg_class c WHERE c.oid = v_table;
          EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE %s FROM PUBLIC', v_table);
          FOR v_grantee IN
            SELECT DISTINCT a.grantee
            FROM pg_class c
            CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
            WHERE c.oid = v_table
              AND a.grantee <> 0
              AND a.grantee <> v_owner
              AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
          LOOP
            SELECT r.rolname INTO v_role FROM pg_roles r WHERE r.oid = v_grantee;
            IF v_role IS NOT NULL THEN
              EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE %s FROM %I', v_table, v_role);
            END IF;
          END LOOP;
        END
        $$;
      `);
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw migrationError("MIGRATION_TRACKING_TABLE_FAILED", "Unable to create the PostgreSQL migration tracking table.", {
        driverCode: safeDriverCode(error),
      });
    }

    const appliedResult = await client.query(
      `SELECT "version", "name", "checksum" FROM ${quoteIdent(trackingTable)} ORDER BY "version"`
    );
    const appliedByVersion = new Map(
      (appliedResult.rows || []).map((row) => [Number(row.version), row])
    );

    const result = {
      trackingTable,
      migrationsDir,
      applied: [],
      alreadyApplied: [],
      total: migrations.length,
    };

    for (const migration of migrations) {
      const existing = appliedByVersion.get(migration.version);
      if (existing) {
        if (String(existing.checksum) !== migration.checksum) {
          throw migrationError("MIGRATION_CHECKSUM_MISMATCH", `Checksum mismatch for PostgreSQL migration ${migration.name}.`, {
            version: migration.version,
            name: migration.name,
            expected: migration.checksum,
            actual: String(existing.checksum),
          });
        }
        if (existing.name && existing.name !== migration.name) {
          throw migrationError("MIGRATION_NAME_MISMATCH", `Name mismatch for PostgreSQL migration version ${migration.version}.`, {
            version: migration.version,
            expected: migration.name,
            actual: String(existing.name),
          });
        }
        result.alreadyApplied.push({
          version: migration.version,
          name: migration.name,
          checksum: migration.checksum,
        });
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO ${quoteIdent(trackingTable)} ("version", "name", "checksum") VALUES ($1, $2, $3)`,
          [migration.version, migration.name, migration.checksum]
        );
        await client.query("COMMIT");
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve the original failure.
        }
        throw migrationError("MIGRATION_FAILED", `PostgreSQL migration ${migration.name} failed.`, {
          version: migration.version,
          name: migration.name,
          driverCode: safeDriverCode(error),
        });
      }

      result.applied.push({
        version: migration.version,
        name: migration.name,
        checksum: migration.checksum,
      });
      if (logger) {
        try {
          logger.info(`Applied PostgreSQL migration ${migration.version}: ${migration.name}`);
        } catch {
          // Logging must never affect migration execution.
        }
      }
    }

    return result;
  });
}

module.exports = {
  DEFAULT_MIGRATIONS_DIR,
  DEFAULT_TRACKING_TABLE,
  DEFAULT_LOCK_KEY: DEFAULT_LOCK_KEY.toString(),
  loadMigrations,
  runPostgresMigrations,
};
module.exports.runPostgresMigrations = runPostgresMigrations;
module.exports.default = runPostgresMigrations;
