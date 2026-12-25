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

function buildRoleConnectionUrl(adminUrl, role, password) {
  const parsed = new URL(validateAdminUrl(adminUrl));
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

async function connectClient(connectionString, options, failureCode, label) {
  const createClient = typeof options.createClient === "function"
    ? options.createClient
    : (config) => new Client(config);
  let client;
  try {
    client = await createClient({ connectionString, ssl: resolveAdminSsl(options) });
    await client.connect();
  } catch (error) {
    try {
      if (client && typeof client.end === "function") await client.end();
    } catch (_) {
      // Preserve the connection failure.
    }
    const code = error && typeof error.code === "string" && /^[A-Z0-9_]{1,32}$/.test(error.code) ? ` (${error.code})` : "";
    throw fail(failureCode, `Unable to connect with the PostgreSQL ${label} URL${code}.`);
  }
  return client;
}

async function connectAdmin(adminUrl, options = {}) {
  validateAdminUrl(adminUrl);
  return connectClient(adminUrl, options, "ADMIN_CONNECTION_FAILED", "administrator");
}

async function connectMigrator(adminUrl, migratorRole, migratorPassword, options = {}) {
  const migratorUrl = buildRoleConnectionUrl(adminUrl, migratorRole, migratorPassword);
  return connectClient(migratorUrl, options, "MIGRATOR_CONNECTION_FAILED", "migrator");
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

    // Runtime: USAGE on the schema only. Object grants are applied by the
    // migrator role itself, which owns application objects created by migrations.
    await admin.query(`REVOKE CREATE ON SCHEMA ${schemaIdent} FROM ${runtimeIdent}`);
    await admin.query(`GRANT USAGE ON SCHEMA ${schemaIdent} TO ${runtimeIdent}`);
    await admin.query("COMMIT");
  } catch (error) {
    try { await admin.query("ROLLBACK"); } catch (_) {}
    throw error;
  } finally {
    await admin.end();
  }

  // PostgreSQL requires membership in the target role for
  // ALTER DEFAULT PRIVILEGES FOR ROLE, and hosted administrators such as Neon
  // are not members of application roles. Configure object grants and default
  // privileges from a separate migrator session, which can always change its
  // own defaults without granting role membership or elevated privileges.
  const migrator = await connectMigrator(adminUrl, migratorRole, migratorPassword, options);
  try {
    await migrator.query("BEGIN");
    const identity = await migrator.query("SELECT current_user AS role");
    const connectedRole = identity && identity.rows && identity.rows[0] && identity.rows[0].role;
    if (connectedRole !== migratorRole) {
      throw fail("MIGRATOR_IDENTITY_MISMATCH", "The migrator connection is not running as the migrator role.");
    }

    await migrator.query(`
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
    await migrator.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schemaIdent} TO ${runtimeIdent}`);
    await migrator.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schemaIdent} TO ${runtimeIdent}`);

    // Scoped FOR ROLE migrator so objects created by future migrations run as
    // the migrator automatically grant runtime access. Revoke PUBLIC function
    // execution by default as well, matching the least-privilege verification.
    await migrator.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migratorIdent} IN SCHEMA ${schemaIdent} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${runtimeIdent}`);
    await migrator.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migratorIdent} IN SCHEMA ${schemaIdent} GRANT USAGE, SELECT ON SEQUENCES TO ${runtimeIdent}`);
    await migrator.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migratorIdent} IN SCHEMA ${schemaIdent} GRANT EXECUTE ON FUNCTIONS TO ${runtimeIdent}`);
    await migrator.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migratorIdent} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`);

    await revokePublicFunctionExecute(migrator, schema, migratorRole);
    await migrator.query("COMMIT");
  } catch (error) {
    try { await migrator.query("ROLLBACK"); } catch (_) {}
    throw error;
  } finally {
    await migrator.end();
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

    const defaultPrivileges = await admin.query(`
      SELECT
        d.defaclobjtype AS objtype,
        COALESCE(
          array_agg(DISTINCT (CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE grantee.rolname END) || ':' || a.privilege_type),
          ARRAY[]::text[]
        ) AS grants
      FROM pg_default_acl d
      JOIN pg_roles owner ON owner.oid = d.defaclrole
      JOIN pg_namespace n ON n.oid = d.defaclnamespace
      CROSS JOIN LATERAL aclexplode(d.defaclacl) a
      LEFT JOIN pg_roles grantee ON grantee.oid = a.grantee
      WHERE owner.rolname = $1 AND n.nspname = $2
      GROUP BY d.defaclobjtype
    `, [migratorRole, schema]);
    const defaultGrantsByType = new Map(
      defaultPrivileges.rows.map((row) => [
        row.objtype,
        new Set(Array.isArray(row.grants) ? row.grants : []),
      ])
    );
    const hasDefault = (objtype, privilege, grantee = runtimeRole) =>
      defaultGrantsByType.get(objtype)?.has(`${grantee}:${privilege}`) === true;
    for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      if (!hasDefault("r", privilege)) {
        throw fail("RUNTIME_DEFAULT_PRIVILEGE", "Migrator default table privileges do not grant the runtime role DML.");
      }
    }
    for (const privilege of ["USAGE", "SELECT"]) {
      if (!hasDefault("S", privilege)) {
        throw fail("RUNTIME_DEFAULT_PRIVILEGE", "Migrator default sequence privileges do not grant the runtime role USAGE and SELECT.");
      }
    }
    if (!hasDefault("f", "EXECUTE")) {
      throw fail("RUNTIME_DEFAULT_PRIVILEGE", "Migrator default function privileges do not grant the runtime role EXECUTE.");
    }
    if (hasDefault("f", "EXECUTE", "PUBLIC")) {
      throw fail("PUBLIC_DEFAULT_FUNCTION_EXECUTE", "Migrator default function privileges still grant EXECUTE to PUBLIC.");
    }

    // The built-in PUBLIC EXECUTE default on functions is global, so only a
    // schema-less (global) default ACL override can remove it. Verify that
    // such a global override exists and does not grant EXECUTE to PUBLIC.
    const globalFunctionDefaultCount = await admin.query(`
      SELECT count(*)::int AS n
      FROM pg_default_acl d
      JOIN pg_roles owner ON owner.oid = d.defaclrole
      WHERE owner.rolname = $1
        AND d.defaclnamespace = 0
        AND d.defaclobjtype = 'f'
    `, [migratorRole]);
    if (globalFunctionDefaultCount.rows[0].n === 0) {
      throw fail("GLOBAL_DEFAULT_FUNCTION_ACL_MISSING", "Migrator has no global default ACL override for functions; PUBLIC EXECUTE remains in effect.");
    }
    const globalFunctionPublicExecute = await admin.query(`
      SELECT count(*)::int AS n
      FROM pg_default_acl d
      JOIN pg_roles owner ON owner.oid = d.defaclrole
      CROSS JOIN LATERAL aclexplode(d.defaclacl) a
      LEFT JOIN pg_roles grantee ON grantee.oid = a.grantee
      WHERE owner.rolname = $1
        AND d.defaclnamespace = 0
        AND d.defaclobjtype = 'f'
        AND a.grantee = 0
        AND a.privilege_type = 'EXECUTE'
    `, [migratorRole]);
    if (globalFunctionPublicExecute.rows[0].n !== 0) {
      throw fail("GLOBAL_DEFAULT_FUNCTION_PUBLIC_EXECUTE", "Migrator global default function privileges still grant EXECUTE to PUBLIC.");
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
      migratorDefaultPrivileges: true,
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

module.exports = { provisionPostgresRoles, verifyPostgresRoles, buildRoleConnectionUrl, resolveAdminSsl, validateAdminUrl };
