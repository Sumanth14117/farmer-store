"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const enabled =
  process.env.POSTGRES_ROLE_INTEGRATION_TESTS === "1" &&
  Boolean(process.env.POSTGRES_ADMIN_URL) &&
  Boolean(process.env.POSTGRES_MIGRATOR_PASSWORD) &&
  Boolean(process.env.POSTGRES_RUNTIME_PASSWORD);

test(
  "PostgreSQL migrator default privileges grant runtime least privilege to new objects",
  { skip: !enabled },
  async () => {
    const { Client } = require("pg");
    const {
      provisionPostgresRoles,
      verifyPostgresRoles,
      buildRoleConnectionUrl,
      resolveAdminSsl,
    } = require("../scripts/postgres-roles.cjs");

    const adminUrl = process.env.POSTGRES_ADMIN_URL;
    const migratorRole = process.env.POSTGRES_MIGRATOR_ROLE || "farmer_store_migrator";
    const runtimeRole = process.env.POSTGRES_RUNTIME_ROLE || "farmer_store_runtime";

    const provisioned = await provisionPostgresRoles();
    assert.equal(provisioned.migratorRole, migratorRole);
    assert.equal(provisioned.runtimeRole, runtimeRole);

    const verification = await verifyPostgresRoles();
    assert.equal(verification.ok, true);
    assert.equal(verification.migratorDefaultPrivileges, true);
    assert.equal(verification.migrationHistoryReadOnly, true);

    const ssl = resolveAdminSsl();
    const suffix = `${process.pid}_${Date.now()}`.replace(/[^A-Za-z0-9_]/g, "_");
    const tableName = `role_probe_table_${suffix}`;
    const sequenceName = `role_probe_seq_${suffix}`;
    const functionName = `role_probe_fn_${suffix}`;

    const migrator = new Client({
      connectionString: buildRoleConnectionUrl(
        adminUrl,
        migratorRole,
        process.env.POSTGRES_MIGRATOR_PASSWORD
      ),
      ssl,
    });
    const runtime = new Client({
      connectionString: buildRoleConnectionUrl(
        adminUrl,
        runtimeRole,
        process.env.POSTGRES_RUNTIME_PASSWORD
      ),
      ssl,
    });

    await migrator.connect();
    try {
      await migrator.query(`CREATE TABLE "public"."${tableName}" (id serial PRIMARY KEY, note text)`);
      await migrator.query(`CREATE SEQUENCE "public"."${sequenceName}"`);
      await migrator.query(`CREATE FUNCTION "public"."${functionName}"() RETURNS integer LANGUAGE sql AS 'SELECT 1'`);

      await runtime.connect();
      try {
        await runtime.query(`INSERT INTO "public"."${tableName}" (note) VALUES ('probe')`);
        const selected = await runtime.query(`SELECT note FROM "public"."${tableName}"`);
        assert.equal(selected.rows.length, 1);
        assert.equal(selected.rows[0].note, "probe");
        await runtime.query(`UPDATE "public"."${tableName}" SET note = 'updated' WHERE note = 'probe'`);
        await runtime.query(`DELETE FROM "public"."${tableName}" WHERE note = 'updated'`);

        const sequenceValue = await runtime.query(`SELECT nextval('public."${sequenceName}"') AS value`);
        assert.equal(Number(sequenceValue.rows[0].value), 1);
        const functionValue = await runtime.query(`SELECT "public"."${functionName}"() AS value`);
        assert.equal(Number(functionValue.rows[0].value), 1);

        const privileges = await runtime.query(`
          SELECT
            has_table_privilege(current_user, $1, 'SELECT') AS table_select,
            has_table_privilege(current_user, $1, 'INSERT') AS table_insert,
            has_table_privilege(current_user, $1, 'UPDATE') AS table_update,
            has_table_privilege(current_user, $1, 'DELETE') AS table_delete,
            has_table_privilege(current_user, $1, 'TRUNCATE') AS table_truncate,
            has_sequence_privilege(current_user, $2, 'USAGE') AS sequence_usage,
            has_sequence_privilege(current_user, $2, 'SELECT') AS sequence_select,
            has_function_privilege(current_user, $3, 'EXECUTE') AS function_execute,
            has_schema_privilege(current_user, current_schema(), 'CREATE') AS schema_create,
            has_database_privilege(current_user, current_database(), 'CREATE') AS database_create
        `, [`public.${tableName}`, `public.${sequenceName}`, `public.${functionName}()`]);
        const row = privileges.rows[0];
        assert.equal(row.table_select, true);
        assert.equal(row.table_insert, true);
        assert.equal(row.table_update, true);
        assert.equal(row.table_delete, true);
        assert.equal(row.table_truncate, false);
        assert.equal(row.sequence_usage, true);
        assert.equal(row.sequence_select, true);
        assert.equal(row.function_execute, true);
        assert.equal(row.schema_create, false);
        assert.equal(row.database_create, false);

        const functionAcl = await migrator.query(`
          SELECT (p.proacl IS NULL OR array_to_string(p.proacl, ',') ~ '(^|,)=[Xx]/') AS public_execute
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname = $1
        `, [functionName]);
        assert.equal(functionAcl.rows[0].public_execute, false);

        const migrationHistory = await runtime.query(`
          SELECT
            has_table_privilege(current_user, 'public.postgres_schema_migrations', 'SELECT') AS can_select,
            has_table_privilege(current_user, 'public.postgres_schema_migrations', 'INSERT') AS can_insert,
            has_table_privilege(current_user, 'public.postgres_schema_migrations', 'UPDATE') AS can_update,
            has_table_privilege(current_user, 'public.postgres_schema_migrations', 'DELETE') AS can_delete,
            has_table_privilege(current_user, 'public.postgres_schema_migrations', 'TRUNCATE') AS can_truncate
        `);
        const historyRow = migrationHistory.rows[0];
        assert.equal(historyRow.can_select, true);
        assert.equal(historyRow.can_insert, false);
        assert.equal(historyRow.can_update, false);
        assert.equal(historyRow.can_delete, false);
        assert.equal(historyRow.can_truncate, false);

        await assert.rejects(
          () => runtime.query(`CREATE TABLE "public"."role_probe_denied_${suffix}" (id integer)`),
          (error) => error && error.code === "42501"
        );
      } finally {
        await runtime.end().catch(() => {});
      }
    } finally {
      try {
        await migrator.query(`DROP TABLE IF EXISTS "public"."${tableName}" CASCADE`);
        await migrator.query(`DROP SEQUENCE IF EXISTS "public"."${sequenceName}" CASCADE`);
        await migrator.query(`DROP FUNCTION IF EXISTS "public"."${functionName}"() CASCADE`);
      } finally {
        await migrator.end().catch(() => {});
      }
    }
  }
);
