"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MANIFEST_PATH = path.join(__dirname, "schema-manifest.json");
const TRACKING_TABLE = "postgres_schema_migrations";

function normalizeType(value) {
  const text = String(value || "").trim().toLowerCase();
  if (text === "timestamp with time zone") return "TIMESTAMPTZ";
  if (text === "timestamp without time zone") return "TIMESTAMP";
  if (text === "double precision") return "DOUBLE PRECISION";
  if (text === "character varying") return "VARCHAR";
  if (text === "character") return "CHAR";
  if (text === "numeric") return "NUMERIC";
  return text.toUpperCase();
}

function normalizeManifestType(value) {
  const text = String(value || "").trim().toUpperCase();
  if (text.startsWith("NUMERIC")) return "NUMERIC";
  if (text.startsWith("VARCHAR")) return "VARCHAR";
  if (text.startsWith("CHAR(")) return "CHAR";
  return text;
}

function isPool(value) {
  return Boolean(value && typeof value.connect === "function" && typeof value.query !== "function");
}

function isClient(value) {
  return Boolean(value && typeof value.query === "function");
}

async function withClient(source, work) {
  if (isClient(source)) {
    return work(source, false);
  }
  if (isPool(source)) {
    const client = await source.connect();
    try {
      return await work(client, true);
    } finally {
      client.release();
    }
  }
  throw new Error("A PostgreSQL client or pool is required for schema parity.");
}

async function collectPostgresSchema(source, schemaName = "public") {
  return withClient(source, async (client) => {
    const tablesResult = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = $1 AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
      [schemaName]
    );
    const tableNames = (tablesResult.rows || [])
      .map((row) => row.table_name)
      .filter((name) => name !== TRACKING_TABLE);

    const columnsResult = await client.query(
      `SELECT table_name, column_name, data_type, udt_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema = $1
       ORDER BY table_name, ordinal_position`,
      [schemaName]
    );

    const pkResult = await client.query(
      `SELECT tc.table_name, tc.constraint_name, kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
       WHERE tc.table_schema = $1 AND tc.constraint_type = 'PRIMARY KEY'
       ORDER BY tc.table_name, kcu.ordinal_position`,
      [schemaName]
    );

    const uniqueResult = await client.query(
      `SELECT tc.table_name, tc.constraint_name
       FROM information_schema.table_constraints tc
       WHERE tc.table_schema = $1 AND tc.constraint_type = 'UNIQUE'
       ORDER BY tc.table_name, tc.constraint_name`,
      [schemaName]
    );

    const fkResult = await client.query(
      `SELECT tc.table_name, tc.constraint_name
       FROM information_schema.table_constraints tc
       WHERE tc.table_schema = $1 AND tc.constraint_type = 'FOREIGN KEY'
       ORDER BY tc.table_name, tc.constraint_name`,
      [schemaName]
    );

    const checkResult = await client.query(
      `SELECT c.relname AS table_name, con.conname AS constraint_name
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND con.contype = 'c'
       ORDER BY c.relname, con.conname`,
      [schemaName]
    );

    const indexResult = await client.query(
      `SELECT tablename, indexname
       FROM pg_indexes
       WHERE schemaname = $1
       ORDER BY tablename, indexname`,
      [schemaName]
    );

    const columnsByTable = new Map();
    for (const row of columnsResult.rows || []) {
      if (!columnsByTable.has(row.table_name)) columnsByTable.set(row.table_name, []);
      columnsByTable.get(row.table_name).push({
        name: row.column_name,
        dataType: row.data_type,
        udtName: row.udt_name,
        nullable: row.is_nullable === "YES",
      });
    }

    const pkByTable = new Map();
    for (const row of pkResult.rows || []) {
      if (!pkByTable.has(row.table_name)) pkByTable.set(row.table_name, { name: row.constraint_name, columns: [] });
      pkByTable.get(row.table_name).columns.push(row.column_name);
    }

    const uniqueByTable = new Map();
    for (const row of uniqueResult.rows || []) {
      if (!uniqueByTable.has(row.table_name)) uniqueByTable.set(row.table_name, []);
      uniqueByTable.get(row.table_name).push(row.constraint_name);
    }

    const fkByTable = new Map();
    for (const row of fkResult.rows || []) {
      if (!fkByTable.has(row.table_name)) fkByTable.set(row.table_name, []);
      fkByTable.get(row.table_name).push(row.constraint_name);
    }

    const checkByTable = new Map();
    for (const row of checkResult.rows || []) {
      if (!checkByTable.has(row.table_name)) checkByTable.set(row.table_name, []);
      checkByTable.get(row.table_name).push(row.constraint_name);
    }

    const allConstraintNames = new Set([
      ...Array.from(pkByTable.values()).map((value) => value.name),
      ...Array.from(uniqueByTable.values()).flat(),
      ...Array.from(fkByTable.values()).flat(),
      ...Array.from(checkByTable.values()).flat(),
    ]);

    const indexesByTable = new Map();
    for (const row of indexResult.rows || []) {
      if (allConstraintNames.has(row.indexname)) continue;
      if (!indexesByTable.has(row.tablename)) indexesByTable.set(row.tablename, []);
      indexesByTable.get(row.tablename).push(row.indexname);
    }

    const tables = {};
    for (const tableName of tableNames) {
      tables[tableName] = {
        columns: columnsByTable.get(tableName) || [],
        primaryKey: pkByTable.get(tableName) || null,
        uniqueConstraints: uniqueByTable.get(tableName) || [],
        foreignKeys: fkByTable.get(tableName) || [],
        checkConstraints: checkByTable.get(tableName) || [],
        indexes: indexesByTable.get(tableName) || [],
      };
    }

    return {
      schema: schemaName,
      tables: tableNames,
      tableDetails: tables,
    };
  });
}

function compareSchema(manifest, actual) {
  const expectedTables = (manifest.tables || []).map((table) => table.name);
  const expectedTableSet = new Set(expectedTables);
  const actualTableSet = new Set(actual.tables || []);

  const missingTables = expectedTables.filter((name) => !actualTableSet.has(name));
  const unexpectedTables = (actual.tables || []).filter((name) => !expectedTableSet.has(name));

  const missingIndexes = [];
  const unexpectedIndexes = [];
  const missingUniqueConstraints = [];
  const unexpectedUniqueConstraints = [];
  const missingForeignKeys = [];
  const unexpectedForeignKeys = [];
  const missingCheckConstraints = [];
  const unexpectedCheckConstraints = [];
  const missingPrimaryKeys = [];
  const columnMismatches = [];
  const nullabilityMismatches = [];
  const typeMismatches = [];

  const expectedIndexSet = new Set((manifest.indexes || []).map((index) => index.name));
  const actualIndexSet = new Set();
  for (const tableName of Object.keys(actual.tableDetails || {})) {
    for (const indexName of actual.tableDetails[tableName].indexes || []) {
      actualIndexSet.add(indexName);
    }
  }
  for (const indexName of expectedIndexSet) {
    if (!actualIndexSet.has(indexName)) missingIndexes.push(indexName);
  }
  for (const indexName of actualIndexSet) {
    if (!expectedIndexSet.has(indexName)) unexpectedIndexes.push(indexName);
  }

  for (const table of manifest.tables || []) {
    const actualTable = (actual.tableDetails || {})[table.name];
    if (!actualTable) continue;

    if (table.primaryKey && table.primaryKey.name) {
      if (!actualTable.primaryKey || actualTable.primaryKey.name !== table.primaryKey.name) {
        missingPrimaryKeys.push({ table: table.name, expected: table.primaryKey.name, actual: actualTable.primaryKey ? actualTable.primaryKey.name : null });
      }
    }

    const expectedColumns = new Map((table.columns || []).map((column) => [column.name, column]));
    const actualColumns = new Map((actualTable.columns || []).map((column) => [column.name, column]));
    for (const [columnName, column] of expectedColumns) {
      const actualColumn = actualColumns.get(columnName);
      if (!actualColumn) {
        columnMismatches.push({ table: table.name, column: columnName, kind: "missing-column" });
        continue;
      }
      const expectedType = normalizeManifestType(column.pgType);
      const actualType = normalizeType(actualColumn.dataType === "USER-DEFINED" ? actualColumn.udtName : actualColumn.dataType);
      if (expectedType !== actualType) {
        typeMismatches.push({
          table: table.name,
          column: columnName,
          expected: expectedType,
          actual: actualType,
        });
      }
      const expectedNullable = table.primaryKey && (table.primaryKey.columns || []).includes(columnName)
        ? false
        : Boolean(column.nullableSource);
      if (expectedNullable !== actualColumn.nullable) {
        nullabilityMismatches.push({
          table: table.name,
          column: columnName,
          expected: expectedNullable ? "nullable" : "not null",
          actual: actualColumn.nullable ? "nullable" : "not null",
        });
      }
    }
    for (const columnName of actualColumns.keys()) {
      if (!expectedColumns.has(columnName)) {
        columnMismatches.push({ table: table.name, column: columnName, kind: "unexpected-column" });
      }
    }

    const expectedUnique = (table.uniqueConstraints || []).map((constraint) => constraint.name).filter(Boolean);
    for (const name of expectedUnique) {
      if (!(actualTable.uniqueConstraints || []).includes(name)) missingUniqueConstraints.push({ table: table.name, name });
    }
    for (const name of actualTable.uniqueConstraints || []) {
      if (!expectedUnique.includes(name)) unexpectedUniqueConstraints.push({ table: table.name, name });
    }

    const expectedChecks = (table.checks || [])
      .map((constraint) => constraint.name)
      .filter(Boolean);
    for (const name of expectedChecks) {
      if (!(actualTable.checkConstraints || []).includes(name)) missingCheckConstraints.push({ table: table.name, name });
    }
    for (const name of actualTable.checkConstraints || []) {
      if (!expectedChecks.includes(name)) unexpectedCheckConstraints.push({ table: table.name, name });
    }

    const expectedForeignKeys = (table.foreignKeys || []).map((constraint) => constraint.name).filter(Boolean);
    for (const name of expectedForeignKeys) {
      if (!(actualTable.foreignKeys || []).includes(name)) missingForeignKeys.push({ table: table.name, name });
    }
    for (const name of actualTable.foreignKeys || []) {
      if (!expectedForeignKeys.includes(name)) unexpectedForeignKeys.push({ table: table.name, name });
    }
  }

  const ok =
    missingTables.length === 0 &&
    unexpectedTables.length === 0 &&
    missingIndexes.length === 0 &&
    unexpectedIndexes.length === 0 &&
    missingUniqueConstraints.length === 0 &&
    unexpectedUniqueConstraints.length === 0 &&
    missingForeignKeys.length === 0 &&
    unexpectedForeignKeys.length === 0 &&
    missingCheckConstraints.length === 0 &&
    unexpectedCheckConstraints.length === 0 &&
    missingPrimaryKeys.length === 0 &&
    columnMismatches.length === 0 &&
    nullabilityMismatches.length === 0 &&
    typeMismatches.length === 0;

  return {
    ok,
    missingTables,
    unexpectedTables,
    missingIndexes,
    unexpectedIndexes,
    missingUniqueConstraints,
    unexpectedUniqueConstraints,
    missingForeignKeys,
    unexpectedForeignKeys,
    missingCheckConstraints,
    unexpectedCheckConstraints,
    missingPrimaryKeys,
    columnMismatches,
    nullabilityMismatches,
    typeMismatches,
  };
}

async function runSchemaParity(options = {}) {
  const settings = options && typeof options === "object" ? options : {};
  const manifest = settings.manifest || require(MANIFEST_PATH);
  const schemaName = settings.schema || "public";
  let ownedPool = null;
  let source = settings.client || settings.pool || null;

  if (!source && settings.adapter && settings.adapter.client === "postgres") {
    source = settings.adapter.postgres.getPool();
  }
  if (!source && !settings.client) {
    const { readDatabaseConfig } = require("../databaseConfig");
    const { createPostgresPool } = require("../postgres");
    const config = settings.config || readDatabaseConfig(settings.env || process.env);
    source = createPostgresPool(config, settings.postgresOptions || {});
    ownedPool = source;
  }

  try {
    const actual = await collectPostgresSchema(source, schemaName);
    const comparison = compareSchema(manifest, actual);
    return {
      schema: schemaName,
      manifestTables: (manifest.tables || []).length,
      manifestIndexes: (manifest.indexes || []).length,
      actualTables: actual.tables.length,
      ...comparison,
    };
  } finally {
    if (ownedPool && typeof ownedPool.end === "function") {
      try {
        await ownedPool.end();
      } catch {
        // Cleanup errors must not mask parity results.
      }
    }
  }
}

module.exports = {
  MANIFEST_PATH,
  TRACKING_TABLE,
  collectPostgresSchema,
  compareSchema,
  runSchemaParity,
};
