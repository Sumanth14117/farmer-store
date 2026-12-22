#!/usr/bin/env node
"use strict";

const { Client } = require("pg");
const {
  parsePostgresSslMode,
  validatePostgresConnectionUrl,
} = require("../postgresSsl");

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sqlIdent(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw fail("INVALID_IDENTIFIER", `${label} must be a simple SQL identifier.`);
  }
  return `"${value}"`;
}

function quoteLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function roleOptions() {
  return "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION";
}

function resolveAdminSsl(options = {}) {
  const raw = options.ssl !== undefined
    ? options.ssl
    : process.env.POSTGRES_ADMIN_SSL;
  return parsePostgresSslMode(raw, {
    envName: "POSTGRES_ADMIN_SSL",
    invalidCode: "ADMIN_SSL_INVALID",
    insecureCode: "ADMIN_SSL_INSECURE",
  }).option;
}

function validateAdminUrl(adminUrl) {
  return validatePostgresConnectionUrl(adminUrl, {
    envName: "POSTGRES_ADMIN_URL",
    sslEnvName: "POSTGRES_ADMIN_SSL",
    requiredCode: "ADMIN_URL_REQUIRED",
    invalidCode: "ADMIN_URL_INVALID",
    sslParamCode: "ADMIN_URL_SSL_PARAMETER",
  });
}

async function connectAdmin(adminUrl, options = {}) {
  validateAdminUrl(adminUrl);
  const client = new Client({ connectionString: adminUrl, ssl: resolveAdminSsl(options) });
  try {
    await client.connect();
  } catch (error) {
    const code = error && typeof error.code === "string" && /^[A-Z0-9_]{1,32}$/.test(error.code) ? ` (${error.code})` : "";
    throw fail("ADMIN_CONNECTION_FAILED", `Unable to connect with the PostgreSQL administrator URL${code}.`);
  }
  return client;
}

async function revokePublicFunctionExecute(admin, schema, migratorRole) {
  await admin.query(`
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN
        SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles owner ON owner.oid = p.proowner
        WHERE n.nspname = ${quoteLiteral(schema)}
          AND owner.rolname = ${quoteLiteral(migratorRole)}
      LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %I.%I(%s) FROM PUBLIC', ${quoteLiteral(schema)}, r.proname, r.args);
      END LOOP;
    END
    $$;
  `);
}

async function provisionPostgresRoles(options = {}) {
  const adminUrl = options.adminUrl || process.env.POSTGRES_ADMIN_URL;
  const migratorRole = options.migratorRole || process.env.POSTGRES_MIGRATOR_ROLE || "farmer_store_migrator";
  const runtimeRole = options.runtimeRole || process.env.POSTGRES_RUNTIME_ROLE || "farmer_store_runtime";
  const migratorPassword = options.migratorPassword || process.env.POSTGRES_MIGRATOR_PASSWORD;
  const runtimePassword = options.runtimePassword || process.env.POSTGRES_RUNTIME_PASSWORD;
  const schema = options.schema || "public";

  if (!migratorPassword || !runtimePassword) {
    throw fail("PASSWORD_REQUIRED", "Both migrator and runtime passwords are required.");
  }
  if (migratorRole === runtimeRole) {
    throw fail("ROLE_CONFLICT", "Migrator and runtime roles must be distinct.");
  }
  const migratorIdent = sqlIdent(migratorRole, "role");
  const runtimeIdent = sqlIdent(runtimeRole, "role");
  const schemaIdent = sqlIdent(schema, "schema");

  const admin = await connectAdmin(adminUrl, options);
  try {
    await admin.query("BEGIN");
    for (const [role, password] of [[migratorRole, migratorPassword], [runtimeRole, runtimePassword]]) {
      const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
      if (exists.rows.length) {
        await admin.query(`ALTER ROLE ${sqlIdent(role, "role")} WITH ${roleOptions()} PASSWORD ${quoteLiteral(password)}`);
      } else {
        await admin.query(`CREATE ROLE ${sqlIdent(role, "role")} WITH ${roleOptions()} PASSWORD ${quoteLiteral(password)}`);
      }
    }

    const databaseNameResult = await admin.query("SELECT current_database() AS name");
    const databaseIdent = sqlIdent(databaseNameResult.rows[0] && databaseNameResult.rows[0].name, "database");

    // Migration owner: DDL inside the application schema plus trusted extension
    // creation (pgcrypto), never a superuser or database/role creator.
    await admin.query(`GRANT CREATE ON DATABASE ${databaseIdent} TO ${migratorIdent}`);
    await admin.query(`REVOKE CREATE ON DATABASE ${databaseIdent} FROM ${runtimeIdent}`);
    await admin.query(`REVOKE CREATE ON SCHEMA ${schemaIdent} FROM PUBLIC`);
    await admin.query(`GRANT USAGE, CREATE ON SCHEMA ${schemaIdent} TO ${migratorIdent}`);
    await admin.query(`GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${schemaIdent} TO ${migratorIdent}`);
    await admin.query(`GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${schemaIdent} TO ${migratorIdent}`);
    await admin.query(`GRANT ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA ${schemaIdent} TO ${migratorIdent}`);

    // Runtime: DML on domain tables and function execution only. No DDL, no
    // schema CREATE, and no write/TRUNCATE access to postgres_schema_migrations.
    await admin.query(`REVOKE CREATE ON SCHEMA ${schemaIdent} FROM ${runtimeIdent}`);
    await admin.query(`GRANT USAGE ON SCHEMA ${schemaIdent} TO ${runtimeIdent}`);
    await admin.query(`
      DO $$
      DECLARE
        t record;
      BEGIN
        FOR t IN
          SELECT table_name
          FROM information_schema.tables
          WHERE table_schema = ${quoteLiteral(schema)}
            AND table_type = 'BASE TABLE'
            AND table_name <> 'postgres_schema_migrations'
        LOOP
          EXECUTE format(
            'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I',
            ${quoteLiteral(schema)},
            t.table_name,
            ${quoteLiteral(runtimeRole)}
          );
        END LOOP;
        IF to_regclass(format('%I.%I', ${quoteLiteral(schema)}, 'postgres_schema_migrations')) IS NOT NULL THEN
          EXECUTE format(
            'REVOKE ALL ON TABLE %I.%I FROM %I',
            ${quoteLiteral(schema)},
            'postgres_schema_migrations',
            ${quoteLiteral(runtimeRole)}
          );
          EXECUTE format(
            'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE %I.%I FROM PUBLIC',
            ${quoteLiteral(schema)},
            'postgres_schema_migrations'
          );
          EXECUTE format(
            'GRANT SELECT ON TABLE %I.%I TO %I',
            ${quoteLiteral(schema)},
            'postgres_schema_migrations',
            ${quoteLiteral(runtimeRole)}
          );
        END IF;
      END
      $$;
    `);
    await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schemaIdent} TO ${runtimeIdent}`);
    await admin.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schemaIdent} TO ${runtimeIdent}`);

    // Default privileges are scoped FOR ROLE migrator so objects created by a
    // fresh migration run as the migrator automatically grant runtime access.
    await admin.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migratorIdent} IN SCHEMA ${schemaIdent} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${runtimeIdent}`);
    await admin.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migratorIdent} IN SCHEMA ${schemaIdent} GRANT USAGE, SELECT ON SEQUENCES TO ${runtimeIdent}`);
    await admin.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migratorIdent} IN SCHEMA ${schemaIdent} GRANT EXECUTE ON FUNCTIONS TO ${runtimeIdent}`);

    await revokePublicFunctionExecute(admin, schema, migratorRole);
    await admin.query("COMMIT");
  } catch (error) {
    try { await admin.query("ROLLBACK"); } catch (_) {}
    throw error;
  } finally {
    await admin.end();
  }

  return { migratorRole, runtimeRole, schema };
}

async function verifyPostgresRoles(options = {}) {
  const adminUrl = options.adminUrl || process.env.POSTGRES_ADMIN_URL;
  const migratorRole = options.migratorRole || process.env.POSTGRES_MIGRATOR_ROLE || "farmer_store_migrator";
  const runtimeRole = options.runtimeRole || process.env.POSTGRES_RUNTIME_ROLE || "farmer_store_runtime";
  const schema = options.schema || "public";
  const admin = await connectAdmin(adminUrl, options);
  try {
    const roles = await admin.query(
      "SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolcanlogin, rolreplication FROM pg_roles WHERE rolname = ANY($1::text[])",
      [[migratorRole, runtimeRole]]
    );
    const byName = Object.fromEntries(roles.rows.map((row) => [row.rolname, row]));
    if (!byName[migratorRole] || !byName[runtimeRole]) {
      throw fail("ROLE_MISSING", "One or both provisioned roles are missing.");
    }
    for (const [label, role] of [["runtime", byName[runtimeRole]], ["migrator", byName[migratorRole]]]) {
      if (!role.rolcanlogin) throw fail("ROLE_NOT_LOGIN", `The ${label} role must be able to log in.`);
      if (role.rolsuper || role.rolcreatedb || role.rolcreaterole || role.rolreplication) {
        throw fail(label === "runtime" ? "RUNTIME_TOO_PRIVILEGED" : "MIGRATOR_TOO_PRIVILEGED", `The ${label} role has excessive privileges.`);
      }
    }

    const publicExecute = await admin.query(`
      SELECT count(*)::int AS n
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_roles owner ON owner.oid = p.proowner
      WHERE n.nspname = $1
        AND owner.rolname = $2
        AND (p.proacl IS NULL OR array_to_string(p.proacl, ',') ~ '(^|,)=[Xx]/')
    `, [schema, migratorRole]);
    if (publicExecute.rows[0].n !== 0) {
      throw fail("PUBLIC_FUNCTION_EXECUTE", "Migrator-owned functions still grant EXECUTE to PUBLIC.");
    }

    const privileges = await admin.query(`
      SELECT
        has_schema_privilege($1, $2, 'USAGE') AS runtime_usage,
        has_schema_privilege($1, $2, 'CREATE') AS runtime_create,
        has_schema_privilege($3, $2, 'USAGE') AS migrator_usage,
        has_schema_privilege($3, $2, 'CREATE') AS migrator_create,
        has_database_privilege($1, current_database(), 'CREATE') AS runtime_db_create,
        has_database_privilege($3, current_database(), 'CREATE') AS migrator_db_create
    `, [runtimeRole, schema, migratorRole]);
    const p = privileges.rows[0];
    if (!p.migrator_usage || !p.migrator_create) throw fail("MIGRATOR_SCHEMA_PRIVILEGE", "Migrator role lacks USAGE/CREATE on the schema.");
    if (!p.migrator_db_create) throw fail("MIGRATOR_DATABASE_PRIVILEGE", "Migrator role lacks CREATE on the database required for trusted extensions.");
    if (!p.runtime_usage) throw fail("RUNTIME_SCHEMA_USAGE", "Runtime role lacks schema USAGE.");
    if (p.runtime_create) throw fail("RUNTIME_SCHEMA_CREATE", "Runtime role must not have schema CREATE.");
    if (p.runtime_db_create) throw fail("RUNTIME_DATABASE_CREATE", "Runtime role must not have database CREATE.");

    const tablePrivilegeGaps = await admin.query(`
      SELECT count(*)::int AS n
      FROM information_schema.tables t
      WHERE t.table_schema = $1
        AND t.table_type = 'BASE TABLE'
        AND t.table_name <> 'postgres_schema_migrations'
        AND NOT (
          has_table_privilege($2, format('%I.%I', t.table_schema, t.table_name), 'SELECT')
          AND has_table_privilege($2, format('%I.%I', t.table_schema, t.table_name), 'INSERT')
          AND has_table_privilege($2, format('%I.%I', t.table_schema, t.table_name), 'UPDATE')
          AND has_table_privilege($2, format('%I.%I', t.table_schema, t.table_name), 'DELETE')
        )
    `, [schema, runtimeRole]);
    if (tablePrivilegeGaps.rows[0].n !== 0) {
      throw fail("RUNTIME_TABLE_PRIVILEGE", "Runtime role is missing DML privileges on one or more application tables.");
    }

    const migrationHistoryExists = await admin.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' AND table_name = 'postgres_schema_migrations'",
      [schema]
    );
    let migrationHistoryReadOnly = true;
    if (migrationHistoryExists.rows.length > 0) {
      const mhPrivs = await admin.query(`
        SELECT
          has_table_privilege($1, format('%I.%I', $2::text, 'postgres_schema_migrations'), 'SELECT') AS can_select,
          has_table_privilege($1, format('%I.%I', $2::text, 'postgres_schema_migrations'), 'INSERT') AS can_insert,
          has_table_privilege($1, format('%I.%I', $2::text, 'postgres_schema_migrations'), 'UPDATE') AS can_update,
          has_table_privilege($1, format('%I.%I', $2::text, 'postgres_schema_migrations'), 'DELETE') AS can_delete,
          has_table_privilege($1, format('%I.%I', $2::text, 'postgres_schema_migrations'), 'TRUNCATE') AS can_truncate
      `, [runtimeRole, schema]);
      const mh = mhPrivs.rows[0];
      if (mh.can_insert || mh.can_update || mh.can_delete || mh.can_truncate) {
        throw fail("RUNTIME_MIGRATION_HISTORY_WRITE", "Runtime role must not have INSERT, UPDATE, DELETE, or TRUNCATE on postgres_schema_migrations.");
      }
      migrationHistoryReadOnly = Boolean(mh.can_select) && !mh.can_insert && !mh.can_update && !mh.can_delete && !mh.can_truncate;
    }

    const functionGrants = await admin.query(`
      SELECT count(*)::int AS n
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_roles owner ON owner.oid = p.proowner
      WHERE n.nspname = $1 AND owner.rolname = $2
        AND NOT has_function_privilege($3, p.oid, 'EXECUTE')
    `, [schema, migratorRole, runtimeRole]);
    if (functionGrants.rows[0].n !== 0) {
      throw fail("RUNTIME_FUNCTION_PRIVILEGE", "Runtime role lacks EXECUTE on one or more migrator-owned functions.");
    }

    const tableCount = await admin.query(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' AND table_name <> 'postgres_schema_migrations'",
      [schema]
    );
    return {
      ok: true,
      migratorRole,
      runtimeRole,
      runtimeTables: tableCount.rows[0].n,
      migrationHistoryReadOnly,
      publicFunctionExecute: publicExecute.rows[0].n,
      runtimeSchemaCreate: Boolean(p.runtime_create),
    };
  } finally {
    await admin.end();
  }
}

if (require.main === module) {
  const command = process.argv[2] || "provision";
  (async () => {
    if (command === "provision" || command === "grant") {
      const result = await provisionPostgresRoles();
      console.log(`Provisioned roles: ${result.migratorRole}, ${result.runtimeRole}`);
      process.exitCode = 0;
    } else if (command === "verify") {
      const result = await verifyPostgresRoles();
      console.log(JSON.stringify(result));
      process.exitCode = 0;
    } else {
      throw fail("UNKNOWN_COMMAND", `Unknown command: ${command}`);
    }
  })().catch((error) => {
    console.error(error && error.code ? `${error.code}: ${error.message}` : error?.message || error);
    process.exitCode = 1;
  });
}

module.exports = { provisionPostgresRoles, verifyPostgresRoles, resolveAdminSsl, validateAdminUrl };
