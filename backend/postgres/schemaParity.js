"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MANIFEST_PATH = path.join(__dirname, "schema-manifest.json");
const TRIGGER_PARITY_PATH = path.join(__dirname, "trigger-parity-manifest.json");
const TRACKING_TABLE = "postgres_schema_migrations";

const UNSUPPORTED_PARITY_DIMENSIONS = Object.freeze([
  "trigger WHEN clauses and trigger/function PL/pgSQL body AST equivalence",
  "function owners, non-PUBLIC ACL grants and volatility/cost attributes",
  "sequence attributes, ownership and current values",
  "column collations and numeric precision/scale details",
  "row-level security policies and table/schema owners",
  "extension versions and installed extension membership",
  "constraint deferrability and index storage/opclass parameters",
]);

const COMPATIBILITY_FUNCTIONS = Object.freeze([
  "json_valid",
  "json_extract",
  "json_type",
  "json_each",
  "strftime",
  "bool_eq_int",
  "bool_ne_int",
  "int4_to_bool",
]);

const REQUIRED_HELPER_FUNCTIONS = Object.freeze([
  "fs_gen_random_bytes",
]);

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

function stripIdentifierQuotes(value) {
  return String(value || "").replace(/"/g, "").replace(/\bpublic\./gi, "");
}

function normalizeKeyExpression(value) {
  return stripIdentifierQuotes(String(value || "").toLowerCase())
    .replace(/::(?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]*(?:\s+(?:varying|precision|with time zone|without time zone))?(?:\(\d+(?:,\d+)?\))?(?:\[\])?/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1")
    .replace(/\basc\b/g, "")
    .trim();
}

function normalizeIndexDefinition(value) {
  let text = stripIdentifierQuotes(String(value || "").toLowerCase()).trim();
  text = text.replace(/;\s*$/, "");
  const whereIndex = text.search(/\swhere\s/);
  let core = whereIndex >= 0 ? text.slice(0, whereIndex) : text;
  const predicate = whereIndex >= 0 ? text.slice(whereIndex).replace(/^\s*where\s+/, "") : "";
  core = core
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1")
    .replace(/\basc\b/g, "")
    .trim();
  return predicate
    ? `${core} where ${normalizeCheckExpression(predicate)}`
    : core;
}

function normalizeCheckExpression(value) {
  let text = String(value || "").toLowerCase().trim();
  text = text.replace(/^check\s+/, "").replace(/\s+not valid\s*$/, "");
  text = text.replace(/::(?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]*(?:\s+(?:varying|precision|with time zone|without time zone))?(?:\(\d+(?:,\d+)?\))?(?:\[\])?/g, "");
  text = text.replace(/"/g, "").replace(/\bpublic\./g, "");
  const operand = "([a-z_][a-z0-9_.]*(?:\\((?:[^()]|\\([^()]*\\))*\\))?)";
  // PostgreSQL rewrites x BETWEEN a AND b into x >= a AND x <= b.
  text = text.replace(
    new RegExp(operand + "\\s+between\\s+(-?'?[0-9]+(?:\\.[0-9]+)?)\\s+and\\s+(-?'?[0-9]+(?:\\.[0-9]+)?)", "g"),
    "$1>=$2 and $1<=$3"
  );
  // PostgreSQL rewrites x IN (a, b) into x = ANY (ARRAY[a, b]).
  text = text.replace(
    new RegExp(operand + "\\s+in\\s*\\(([^()]*)\\)", "g"),
    (match, left, list) => {
      const items = list.split(",").map((item) => item.trim()).filter(Boolean);
      return `${left}=any array[${items.join(", ")}]`;
    }
  );
  // PostgreSQL normalises single-element IN lists to equality.
  text = text.replace(/=any array\[\s*'([^',]*)'\s*\]/g, "='$1'");
  text = text.replace(/<>/g, "!=");
  text = text.replace(/[()]/g, " ");
  // PostgreSQL normalises numeric literals in comparisons to quoted constants.
  text = text.replace(/([=<>!]+|\s)\s*'(-?[0-9]+(?:\.[0-9]+)?)'/g, "$1$2");
  text = text.replace(/\s*([=<>!+*/,])\s*/g, "$1");
  text = text.replace(/\btrim\s+(?:both\s+from|from)\s+/g, "trim ");
  text = text.replace(/\bbtrim\s+/g, "trim ");
  return text.replace(/\s+/g, " ").trim();
}

function normalizeDefaultExpression(value) {
  if (value === null || value === undefined) return null;
  let text = String(value).trim();
  if (text === "" || text.toLowerCase() === "null") return null;
  // Strip redundant outer parentheses repeatedly.
  while (text.startsWith("(") && text.endsWith(")")) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === "(") depth += 1;
      else if (text[i] === ")") depth -= 1;
      if (depth === 0 && i < text.length - 1) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole) break;
    text = text.slice(1, -1).trim();
  }
  const lower = text.toLowerCase();
  if (lower === "now()" || lower === "current_timestamp" || lower === "transaction_timestamp()") {
    return "CURRENT_TIMESTAMP";
  }
  if (lower === "true" || lower === "false") {
    return lower.toUpperCase();
  }
  // Remove PostgreSQL type casts appended to literal defaults (e.g. 'INR'::text, '[]'::jsonb -> preserve jsonb).
  const jsonbMatch = /^('(?:''|[^'])*')::jsonb$/i.exec(text);
  if (jsonbMatch) return `${jsonbMatch[1]}::jsonb`;
  const stripped = text.replace(/::(?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]*(?:\s+(?:varying|precision|with time zone|without time zone))?(?:\(\d+(?:,\d+)?\))?$/i, "").trim();
  if (/^-?\d+(?:\.\d+)?$/.test(stripped)) {
    return String(Number(stripped));
  }
  return stripped.toLowerCase();
}

function decodeTriggerType(tgtype) {
  const mask = Number(tgtype || 0);
  const timing = (mask & 64) !== 0
    ? "INSTEAD OF"
    : (mask & 2) !== 0
      ? "BEFORE"
      : "AFTER";
  const level = (mask & 1) !== 0 ? "ROW" : "STATEMENT";
  const events = [];
  if ((mask & 4) !== 0) events.push("INSERT");
  if ((mask & 8) !== 0) events.push("DELETE");
  if ((mask & 16) !== 0) events.push("UPDATE");
  if ((mask & 32) !== 0) events.push("TRUNCATE");
  return { timing, level, events };
}

function hasPinnedSearchPath(proconfig) {
  if (!Array.isArray(proconfig)) return false;
  return proconfig.some((entry) => {
    const text = String(entry || "").trim().toLowerCase().replace(/\s+/g, " ");
    return text === "search_path=pg_catalog, pg_temp";
  });
}

function hasPublicExecute(proacl) {
  if (proacl === null || proacl === undefined) return true;
  if (Array.isArray(proacl)) {
    return proacl.some((entry) => /^=[Xx]/.test(String(entry || "")));
  }
  const text = String(proacl).trim();
  if (!text) return true;
  return /(^|[,{])=[Xx]/.test(text);
}

function arrayEquals(left, right) {
  const a = Array.isArray(left) ? left.map(String) : [];
  const b = Array.isArray(right) ? right.map(String) : [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function actionFromCode(code) {
  switch (String(code || "").toLowerCase()) {
    case "r": return "RESTRICT";
    case "c": return "CASCADE";
    case "n": return "SET NULL";
    case "d": return "SET DEFAULT";
    case "a":
    default: return "NO ACTION";
  }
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
      `SELECT table_name,
              column_name,
              data_type,
              udt_name,
              is_nullable,
              column_default,
              is_identity,
              identity_generation,
              is_generated,
              generation_expression
       FROM information_schema.columns
       WHERE table_schema = $1
       ORDER BY table_name, ordinal_position`,
      [schemaName]
    );

    const constraintResult = await client.query(
      `SELECT c.relname AS table_name,
              con.conname AS constraint_name,
              con.contype AS constraint_type,
              pg_get_constraintdef(con.oid) AS definition,
              ARRAY(
                SELECT a.attname
                FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                ORDER BY k.ord
              )::text[] AS columns,
              CASE WHEN con.contype = 'f' THEN con.confrelid::regclass::text ELSE NULL END AS reference_table,
              ARRAY(
                SELECT a.attname
                FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
                ORDER BY k.ord
              )::text[] AS reference_columns,
              con.confupdtype AS update_action,
              con.confdeltype AS delete_action
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND con.contype IN ('p', 'u', 'f', 'c')
       ORDER BY c.relname, con.conname`,
      [schemaName]
    );

    const indexResult = await client.query(
      `SELECT c.relname AS table_name,
              i.relname AS indexname,
              am.amname AS access_method,
              ix.indisunique AS is_unique,
              pg_get_expr(ix.indpred, ix.indrelid, true) AS predicate,
              ARRAY(
                SELECT pg_get_indexdef(ix.indexrelid, k.n, true)
                  || CASE WHEN (ix.indoption[k.n - 1] & 1) = 1 THEN ' DESC' ELSE '' END
                FROM generate_series(1, ix.indnkeyatts) AS k(n)
                ORDER BY k.n
              )::text[] AS key_expressions,
              pg_get_indexdef(ix.indexrelid) AS indexdef
       FROM pg_index ix
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_class c ON c.oid = ix.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_am am ON am.oid = i.relam
       WHERE n.nspname = $1
       ORDER BY c.relname, i.relname`,
      [schemaName]
    );

    const triggersResult = await client.query(
      `SELECT t.tgname AS trigger_name,
              c.relname AS table_name,
              pn.nspname AS function_schema,
              p.proname AS function_name,
              t.tgtype AS trigger_type,
              t.tgenabled AS enabled,
              pg_get_triggerdef(t.oid) AS definition
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
       JOIN pg_namespace pn ON pn.oid = p.pronamespace
       WHERE n.nspname = $1 AND NOT t.tgisinternal
       ORDER BY c.relname, t.tgname`,
      [schemaName]
    );
    const functionsResult = await client.query(
      `SELECT p.proname AS function_name,
              p.prosecdef AS security_definer,
              p.proconfig AS config,
              array_to_string(p.proacl, ',') AS acl,
              p.proacl IS NULL AS acl_is_null,
              l.lanname AS language,
              pg_catalog.format_type(p.prorettype, NULL) AS return_type
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_language l ON l.oid = p.prolang
       WHERE n.nspname = $1
         AND (
           p.proname LIKE 'fs_trg_%'
           OR p.proname = ANY($2::text[])
         )
       ORDER BY p.proname`,
      [schemaName, [...REQUIRED_HELPER_FUNCTIONS, ...COMPATIBILITY_FUNCTIONS]]
    );
    const migrationResult = await client.query(
      "SELECT version, name, checksum FROM postgres_schema_migrations ORDER BY version"
    );

    const columnsByTable = new Map();
    for (const row of columnsResult.rows || []) {
      if (!columnsByTable.has(row.table_name)) columnsByTable.set(row.table_name, []);
      columnsByTable.get(row.table_name).push({
        name: row.column_name,
        dataType: row.data_type,
        udtName: row.udt_name,
        nullable: row.is_nullable === "YES",
        defaultValue: row.column_default !== undefined ? row.column_default : null,
        isIdentity: String(row.is_identity || "").toUpperCase() === "YES",
        identityGeneration: row.identity_generation || null,
        isGenerated: String(row.is_generated || "NEVER").toUpperCase() !== "NEVER",
        generationExpression: row.generation_expression || null,
      });
    }

    const pkByTable = new Map();
    const uniqueByTable = new Map();
    const fkByTable = new Map();
    const checkByTable = new Map();
    const allConstraintNames = new Set();
    for (const row of constraintResult.rows || []) {
      allConstraintNames.add(row.constraint_name);
      if (row.constraint_type === "p") {
        pkByTable.set(row.table_name, { name: row.constraint_name, columns: row.columns || [], definition: row.definition });
      } else if (row.constraint_type === "u") {
        if (!uniqueByTable.has(row.table_name)) uniqueByTable.set(row.table_name, []);
        uniqueByTable.get(row.table_name).push({ name: row.constraint_name, columns: row.columns || [], definition: row.definition });
      } else if (row.constraint_type === "f") {
        if (!fkByTable.has(row.table_name)) fkByTable.set(row.table_name, []);
        fkByTable.get(row.table_name).push({
          name: row.constraint_name,
          columns: row.columns || [],
          references: { table: stripIdentifierQuotes(String(row.reference_table || "").toLowerCase()), columns: row.reference_columns || [] },
          onUpdate: actionFromCode(row.update_action),
          onDelete: actionFromCode(row.delete_action),
          definition: row.definition,
        });
      } else if (row.constraint_type === "c") {
        if (!checkByTable.has(row.table_name)) checkByTable.set(row.table_name, []);
        checkByTable.get(row.table_name).push({ name: row.constraint_name, definition: row.definition, columns: row.columns || [] });
      }
    }

    const indexesByTable = new Map();
    for (const row of indexResult.rows || []) {
      if (allConstraintNames.has(row.indexname)) continue;
      if (!indexesByTable.has(row.table_name)) indexesByTable.set(row.table_name, []);
      indexesByTable.get(row.table_name).push({
        name: row.indexname,
        table: row.table_name,
        accessMethod: row.access_method,
        unique: Boolean(row.is_unique),
        keys: row.key_expressions || [],
        predicate: row.predicate || null,
        definition: row.indexdef,
      });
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

    const triggers = (triggersResult.rows || []).map((row) => {
      const decoded = decodeTriggerType(row.trigger_type);
      return {
        name: row.trigger_name,
        table: row.table_name,
        functionSchema: row.function_schema,
        functionName: row.function_name,
        timing: decoded.timing,
        level: decoded.level,
        events: decoded.events,
        enabled: row.enabled || "O",
        definition: row.definition || null,
      };
    });
    const functions = (functionsResult.rows || []).map((row) => ({
      name: row.function_name,
      securityDefiner: Boolean(row.security_definer),
      config: Array.isArray(row.config) ? row.config : null,
      acl: row.acl_is_null ? null : (row.acl || ""),
      language: row.language || null,
      returnType: row.return_type || null,
    }));
    const triggerFunctionCount = functions.filter((fn) => fn.name.startsWith("fs_trg_")).length;

    return {
      schema: schemaName,
      tables: tableNames,
      tableDetails: tables,
      triggers,
      functions,
      triggerCount: triggers.length,
      functionCount: triggerFunctionCount,
      migrations: migrationResult.rows || [],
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
  const indexDefinitionMismatches = [];
  const missingUniqueConstraints = [];
  const unexpectedUniqueConstraints = [];
  const uniqueConstraintMismatches = [];
  const missingForeignKeys = [];
  const unexpectedForeignKeys = [];
  const foreignKeyMismatches = [];
  const missingCheckConstraints = [];
  const unexpectedCheckConstraints = [];
  const checkConstraintMismatches = [];
  const missingPrimaryKeys = [];
  const primaryKeyMismatches = [];
  const columnMismatches = [];
  const nullabilityMismatches = [];
  const typeMismatches = [];
  const defaultMismatches = [];
  const identityMismatches = [];
  const generatedColumnMismatches = [];

  const expectedIndexes = new Map((manifest.indexes || []).map((index) => [index.name, index]));
  const actualIndexes = new Map();
  for (const tableName of Object.keys(actual.tableDetails || {})) {
    for (const index of actual.tableDetails[tableName].indexes || []) {
      actualIndexes.set(index.name, index);
    }
  }
  for (const indexName of expectedIndexes.keys()) {
    if (!actualIndexes.has(indexName)) missingIndexes.push(indexName);
  }
  for (const indexName of actualIndexes.keys()) {
    if (!expectedIndexes.has(indexName)) unexpectedIndexes.push(indexName);
  }
  for (const [indexName, expectedIndex] of expectedIndexes) {
    const actualIndex = actualIndexes.get(indexName);
    if (!actualIndex) continue;
    const expectedKeys = Array.isArray(expectedIndex.keysPg) ? expectedIndex.keysPg.map(normalizeKeyExpression) : [];
    const actualKeys = Array.isArray(actualIndex.keys) ? actualIndex.keys.map(normalizeKeyExpression) : [];
    const expectedPredicate = expectedIndex.predicatePg ? normalizeCheckExpression(expectedIndex.predicatePg) : null;
    const actualPredicate = actualIndex.predicate ? normalizeCheckExpression(actualIndex.predicate) : null;
    const expectedShape = {
      table: String(expectedIndex.table || "").toLowerCase(),
      accessMethod: "btree",
      unique: Boolean(expectedIndex.unique),
      keys: expectedKeys,
      predicate: expectedPredicate || null,
    };
    const actualShape = {
      table: String(actualIndex.table || "").toLowerCase(),
      accessMethod: String(actualIndex.accessMethod || "").toLowerCase(),
      unique: Boolean(actualIndex.unique),
      keys: actualKeys,
      predicate: actualPredicate || null,
    };
    if (JSON.stringify(expectedShape) !== JSON.stringify(actualShape)) {
      indexDefinitionMismatches.push({ name: indexName, expected: expectedShape, actual: actualShape });
    }
  }

  for (const table of manifest.tables || []) {
    const actualTable = (actual.tableDetails || {})[table.name];
    if (!actualTable) continue;

    const expectedPk = table.primaryKey && table.primaryKey.name ? table.primaryKey : null;
    const actualPk = actualTable.primaryKey || null;
    if (expectedPk) {
      if (!actualPk || actualPk.name !== expectedPk.name) {
        missingPrimaryKeys.push({ table: table.name, expected: expectedPk.name, actual: actualPk ? actualPk.name : null });
      } else if (!arrayEquals(expectedPk.columns, actualPk.columns)) {
        primaryKeyMismatches.push({ table: table.name, name: expectedPk.name, expected: expectedPk.columns || [], actual: actualPk.columns || [] });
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
        typeMismatches.push({ table: table.name, column: columnName, expected: expectedType, actual: actualType });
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
      const expectedIdentity = Boolean(column.identity);
      const actualIdentity = Boolean(actualColumn.isIdentity);
      if (Object.prototype.hasOwnProperty.call(actualColumn, "isIdentity") && expectedIdentity !== actualIdentity) {
        identityMismatches.push({
          table: table.name,
          column: columnName,
          expected: expectedIdentity,
          actual: actualIdentity,
        });
      }
      const expectedGenerated = Boolean(column.isGenerated || column.generated);
      const actualGenerated = Boolean(actualColumn.isGenerated);
      if (Object.prototype.hasOwnProperty.call(actualColumn, "isGenerated") && expectedGenerated !== actualGenerated) {
        generatedColumnMismatches.push({
          table: table.name,
          column: columnName,
          expected: expectedGenerated,
          actual: actualGenerated,
        });
      }
      if (!expectedIdentity && Object.prototype.hasOwnProperty.call(actualColumn, "defaultValue")) {
        const expectedDefault = normalizeDefaultExpression(column.defaultPg);
        const actualDefault = normalizeDefaultExpression(actualColumn.defaultValue);
        if (expectedDefault !== actualDefault) {
          defaultMismatches.push({
            table: table.name,
            column: columnName,
            expected: expectedDefault,
            actual: actualDefault,
          });
        }
      }
    }
    for (const columnName of actualColumns.keys()) {
      if (!expectedColumns.has(columnName)) {
        columnMismatches.push({ table: table.name, column: columnName, kind: "unexpected-column" });
      }
    }

    const expectedUnique = new Map((table.uniqueConstraints || []).filter((constraint) => constraint.name).map((constraint) => [constraint.name, constraint]));
    const actualUnique = new Map((actualTable.uniqueConstraints || []).map((constraint) => [constraint.name, constraint]));
    for (const [name, expectedConstraint] of expectedUnique) {
      if (!actualUnique.has(name)) {
        missingUniqueConstraints.push({ table: table.name, name });
        continue;
      }
      const actualConstraint = actualUnique.get(name);
      if (!arrayEquals(expectedConstraint.columns, actualConstraint.columns)) {
        uniqueConstraintMismatches.push({ table: table.name, name, expected: expectedConstraint.columns || [], actual: actualConstraint.columns || [] });
      }
    }
    for (const name of actualUnique.keys()) {
      if (!expectedUnique.has(name)) unexpectedUniqueConstraints.push({ table: table.name, name });
    }

    const expectedChecks = new Map((table.checks || []).filter((constraint) => constraint.name).map((constraint) => [constraint.name, constraint]));
    const actualChecks = new Map((actualTable.checkConstraints || []).map((constraint) => [constraint.name, constraint]));
    for (const [name, expectedConstraint] of expectedChecks) {
      if (!actualChecks.has(name)) {
        missingCheckConstraints.push({ table: table.name, name });
        continue;
      }
      const expectedExpr = normalizeCheckExpression(expectedConstraint.pgExpression || expectedConstraint.sourceExpression || "");
      const actualExpr = normalizeCheckExpression(actualChecks.get(name).definition || "");
      if (expectedExpr !== actualExpr) {
        checkConstraintMismatches.push({ table: table.name, name, expected: expectedExpr, actual: actualExpr });
      }
    }
    for (const name of actualChecks.keys()) {
      if (!expectedChecks.has(name)) unexpectedCheckConstraints.push({ table: table.name, name });
    }

    const expectedForeignKeys = new Map((table.foreignKeys || []).filter((constraint) => constraint.name).map((constraint) => [constraint.name, constraint]));
    const actualForeignKeys = new Map((actualTable.foreignKeys || []).map((constraint) => [constraint.name, constraint]));
    for (const [name, expectedConstraint] of expectedForeignKeys) {
      if (!actualForeignKeys.has(name)) {
        missingForeignKeys.push({ table: table.name, name });
        continue;
      }
      const actualConstraint = actualForeignKeys.get(name);
      const expectedReference = expectedConstraint.references || {};
      const actualReference = actualConstraint.references || {};
      const expectedOnUpdate = String(expectedConstraint.onUpdate || "NO ACTION").toUpperCase();
      const expectedOnDelete = String(expectedConstraint.onDelete || "NO ACTION").toUpperCase();
      const mismatch = !arrayEquals(expectedConstraint.columns, actualConstraint.columns)
        || String(expectedReference.table || "").toLowerCase() !== String(actualReference.table || "").toLowerCase()
        || !arrayEquals(expectedReference.columns, actualReference.columns)
        || expectedOnUpdate !== String(actualConstraint.onUpdate || "NO ACTION").toUpperCase()
        || expectedOnDelete !== String(actualConstraint.onDelete || "NO ACTION").toUpperCase();
      if (mismatch) {
        foreignKeyMismatches.push({
          table: table.name,
          name,
          expected: {
            columns: expectedConstraint.columns || [],
            references: { table: expectedReference.table, columns: expectedReference.columns || [] },
            onUpdate: expectedOnUpdate,
            onDelete: expectedOnDelete,
          },
          actual: actualConstraint,
        });
      }
    }
    for (const name of actualForeignKeys.keys()) {
      if (!expectedForeignKeys.has(name)) unexpectedForeignKeys.push({ table: table.name, name });
    }
  }

  const ok =
    missingTables.length === 0 &&
    unexpectedTables.length === 0 &&
    missingIndexes.length === 0 &&
    unexpectedIndexes.length === 0 &&
    indexDefinitionMismatches.length === 0 &&
    missingUniqueConstraints.length === 0 &&
    unexpectedUniqueConstraints.length === 0 &&
    uniqueConstraintMismatches.length === 0 &&
    missingForeignKeys.length === 0 &&
    unexpectedForeignKeys.length === 0 &&
    foreignKeyMismatches.length === 0 &&
    missingCheckConstraints.length === 0 &&
    unexpectedCheckConstraints.length === 0 &&
    checkConstraintMismatches.length === 0 &&
    missingPrimaryKeys.length === 0 &&
    primaryKeyMismatches.length === 0 &&
    columnMismatches.length === 0 &&
    nullabilityMismatches.length === 0 &&
    typeMismatches.length === 0 &&
    defaultMismatches.length === 0 &&
    identityMismatches.length === 0 &&
    generatedColumnMismatches.length === 0;

  return {
    ok,
    missingTables,
    unexpectedTables,
    missingIndexes,
    unexpectedIndexes,
    indexDefinitionMismatches,
    missingUniqueConstraints,
    unexpectedUniqueConstraints,
    uniqueConstraintMismatches,
    missingForeignKeys,
    unexpectedForeignKeys,
    foreignKeyMismatches,
    missingCheckConstraints,
    unexpectedCheckConstraints,
    checkConstraintMismatches,
    missingPrimaryKeys,
    primaryKeyMismatches,
    columnMismatches,
    nullabilityMismatches,
    typeMismatches,
    defaultMismatches,
    identityMismatches,
    generatedColumnMismatches,
  };
}

function compareTriggers(triggerParityManifest, actualTriggers, schemaName = "public") {
  const expectedList = Array.isArray(triggerParityManifest && triggerParityManifest.triggers)
    ? triggerParityManifest.triggers
    : [];
  const expectedByKey = new Map(
    expectedList.map((entry) => [`${String(entry.table).toLowerCase()}.${String(entry.postgresTrigger)}`, entry])
  );
  const actualByKey = new Map(
    (Array.isArray(actualTriggers) ? actualTriggers : []).map((entry) => [
      `${String(entry.table).toLowerCase()}.${String(entry.name)}`,
      entry,
    ])
  );

  const missingTriggers = [];
  const unexpectedTriggers = [];
  const triggerDefinitionMismatches = [];

  for (const [key, expected] of expectedByKey) {
    const actual = actualByKey.get(key);
    if (!actual) {
      missingTriggers.push({
        table: expected.table,
        name: expected.postgresTrigger,
        expectedFunction: expected.postgresFunction,
      });
      continue;
    }
    const expectedTiming = String(expected.timing || "").toUpperCase();
    const expectedEvent = String(expected.event || "").toUpperCase();
    const actualEvents = Array.isArray(actual.events) ? actual.events.map((e) => String(e).toUpperCase()) : [];
    const expectedShape = {
      table: String(expected.table || "").toLowerCase(),
      timing: expectedTiming,
      event: expectedEvent,
      level: "ROW",
      functionSchema: schemaName,
      functionName: expected.postgresFunction,
      enabled: true,
    };
    const actualShape = {
      table: String(actual.table || "").toLowerCase(),
      timing: String(actual.timing || "").toUpperCase(),
      event: actualEvents.join(","),
      level: String(actual.level || "").toUpperCase(),
      functionSchema: actual.functionSchema || schemaName,
      functionName: actual.functionName,
      enabled: String(actual.enabled || "O") !== "D",
    };
    if (
      expectedShape.table !== actualShape.table ||
      expectedShape.timing !== actualShape.timing ||
      expectedShape.event !== actualShape.event ||
      expectedShape.level !== actualShape.level ||
      expectedShape.functionSchema !== actualShape.functionSchema ||
      expectedShape.functionName !== actualShape.functionName ||
      expectedShape.enabled !== actualShape.enabled
    ) {
      triggerDefinitionMismatches.push({
        table: expected.table,
        name: expected.postgresTrigger,
        expected: expectedShape,
        actual: actualShape,
      });
    }
  }

  for (const [key, actual] of actualByKey) {
    if (!expectedByKey.has(key)) {
      unexpectedTriggers.push({
        table: actual.table,
        name: actual.name,
        functionName: actual.functionName,
      });
    }
  }

  return {
    missingTriggers,
    unexpectedTriggers,
    triggerDefinitionMismatches,
    ok:
      missingTriggers.length === 0 &&
      unexpectedTriggers.length === 0 &&
      triggerDefinitionMismatches.length === 0,
  };
}

function compareFunctions(triggerParityManifest, actualFunctions) {
  const expectedTriggers = Array.isArray(triggerParityManifest && triggerParityManifest.triggers)
    ? triggerParityManifest.triggers
    : [];
  const expectedTriggerFunctions = new Set(expectedTriggers.map((entry) => entry.postgresFunction));
  const includeHelpers = expectedTriggers.length > 0;
  const requiredSecureFunctions = new Set([
    ...expectedTriggerFunctions,
    ...(includeHelpers ? REQUIRED_HELPER_FUNCTIONS : []),
  ]);

  const actualList = Array.isArray(actualFunctions) ? actualFunctions : [];
  const actualByName = new Map(actualList.map((fn) => [fn.name, fn]));

  const missingFunctions = [];
  const unexpectedTriggerFunctions = [];
  const functionSecurityMismatches = [];

  for (const name of requiredSecureFunctions) {
    const fn = actualByName.get(name);
    if (!fn) {
      missingFunctions.push(name);
      continue;
    }
    const issues = [];
    if (fn.securityDefiner) issues.push("security_definer_must_be_invoker");
    if (!hasPinnedSearchPath(fn.config)) issues.push("search_path_not_pinned_to_pg_catalog_pg_temp");
    if (hasPublicExecute(fn.acl)) issues.push("public_execute_granted");
    if (issues.length > 0) {
      functionSecurityMismatches.push({
        name,
        issues,
        securityDefiner: fn.securityDefiner,
        config: fn.config,
        acl: fn.acl,
      });
    }
  }

  for (const fn of actualList) {
    if (fn.name.startsWith("fs_trg_") && !expectedTriggerFunctions.has(fn.name)) {
      unexpectedTriggerFunctions.push(fn.name);
    }
  }

  const missingCompatibilityFunctions = [];
  const compatibilityFunctionPublicExecute = [];
  const compatibilityFunctionsUnpinnedSearchPath = [];
  if (includeHelpers) {
    for (const name of COMPATIBILITY_FUNCTIONS) {
      const fn = actualByName.get(name);
      if (!fn) {
        missingCompatibilityFunctions.push(name);
        continue;
      }
      if (fn.securityDefiner) {
        functionSecurityMismatches.push({
          name,
          issues: ["security_definer_must_be_invoker"],
          securityDefiner: fn.securityDefiner,
          config: fn.config,
          acl: fn.acl,
        });
      }
      if (hasPublicExecute(fn.acl)) {
        compatibilityFunctionPublicExecute.push(name);
      }
      if (!hasPinnedSearchPath(fn.config)) {
        compatibilityFunctionsUnpinnedSearchPath.push(name);
      }
    }
  }

  return {
    missingFunctions,
    unexpectedTriggerFunctions,
    functionSecurityMismatches,
    missingCompatibilityFunctions,
    compatibilityFunctionPublicExecute,
    compatibilityFunctionsUnpinnedSearchPath,
    ok:
      missingFunctions.length === 0 &&
      unexpectedTriggerFunctions.length === 0 &&
      functionSecurityMismatches.length === 0 &&
      missingCompatibilityFunctions.length === 0 &&
      compatibilityFunctionPublicExecute.length === 0 &&
      compatibilityFunctionsUnpinnedSearchPath.length === 0,
  };
}

async function runSchemaParity(options = {}) {
  const settings = options && typeof options === "object" ? options : {};
  const manifest = settings.manifest || require(MANIFEST_PATH);
  const triggerParityManifest = settings.triggerManifest || require(TRIGGER_PARITY_PATH);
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
    const { loadMigrations } = require("./migrationRunner");
    const migrationFiles = loadMigrations(path.join(__dirname, "migrations"));
    const migrationFilesByVersion = new Map(migrationFiles.map((migration) => [migration.version, migration]));
    const appliedMigrations = new Map((actual.migrations || []).map((row) => [Number(row.version), row]));
    const migrationChecksumMismatches = (actual.migrations || []).filter((row) => {
      const migration = migrationFilesByVersion.get(Number(row.version));
      return !migration || migration.checksum !== row.checksum || migration.name !== row.name;
    }).map((row) => ({
      version: row.version,
      name: row.name,
      expected: migrationFilesByVersion.get(Number(row.version)) || null,
    }));
    const missingMigrations = migrationFiles
      .filter((migration) => !appliedMigrations.has(migration.version))
      .map((migration) => ({ version: migration.version, name: migration.name }));
    const expectedTriggerCount = Number(
      (triggerParityManifest && triggerParityManifest.postgresTriggerCount) ||
      (manifest.triggers && manifest.triggers.sourceCount) || 0
    );
    const expectedFunctionCount = Number(
      (triggerParityManifest && triggerParityManifest.postgresFunctionCount) ||
      (manifest.triggers && manifest.triggers.sourceCount) || 0
    );
    const triggerComparison = Array.isArray(triggerParityManifest && triggerParityManifest.triggers)
      ? compareTriggers(triggerParityManifest, actual.triggers, schemaName)
      : {
          missingTriggers: [],
          unexpectedTriggers: [],
          triggerDefinitionMismatches: [],
          ok: true,
        };
    const functionComparison = Array.isArray(triggerParityManifest && triggerParityManifest.triggers)
      ? compareFunctions(triggerParityManifest, actual.functions)
      : {
          missingFunctions: [],
          unexpectedTriggerFunctions: [],
          functionSecurityMismatches: [],
          missingCompatibilityFunctions: [],
          compatibilityFunctionPublicExecute: [],
          compatibilityFunctionsUnpinnedSearchPath: [],
          ok: true,
        };
    const triggerCountMismatch = expectedTriggerCount > 0 && actual.triggerCount !== expectedTriggerCount;
    const functionCountMismatch = expectedFunctionCount > 0 && actual.functionCount !== expectedFunctionCount;
    const migrationOk = migrationChecksumMismatches.length === 0 && missingMigrations.length === 0;
    return {
      schema: schemaName,
      manifestTables: (manifest.tables || []).length,
      manifestIndexes: (manifest.indexes || []).length,
      actualTables: actual.tables.length,
      expectedTriggerCount,
      actualTriggerCount: actual.triggerCount,
      triggerCountMismatch,
      expectedFunctionCount,
      actualFunctionCount: actual.functionCount,
      functionCountMismatch,
      missingTriggers: triggerComparison.missingTriggers,
      unexpectedTriggers: triggerComparison.unexpectedTriggers,
      triggerDefinitionMismatches: triggerComparison.triggerDefinitionMismatches,
      missingFunctions: functionComparison.missingFunctions,
      unexpectedTriggerFunctions: functionComparison.unexpectedTriggerFunctions,
      functionSecurityMismatches: functionComparison.functionSecurityMismatches,
      missingCompatibilityFunctions: functionComparison.missingCompatibilityFunctions,
      compatibilityFunctionPublicExecute: functionComparison.compatibilityFunctionPublicExecute,
      compatibilityFunctionsUnpinnedSearchPath: functionComparison.compatibilityFunctionsUnpinnedSearchPath,
      migrationFiles: migrationFiles.map((migration) => ({ version: migration.version, name: migration.name, checksum: migration.checksum })),
      appliedMigrations: actual.migrations || [],
      migrationChecksumMismatches,
      missingMigrations,
      migrationOk,
      unsupportedDimensions: [...UNSUPPORTED_PARITY_DIMENSIONS],
      ...comparison,
      ok: Boolean(
        comparison.ok &&
        migrationOk &&
        !triggerCountMismatch &&
        !functionCountMismatch &&
        triggerComparison.ok &&
        functionComparison.ok
      ),
    };
  } finally {
    if (ownedPool) {
      try { await ownedPool.end(); } catch (_) {}
    }
  }
}

module.exports = {
  collectPostgresSchema,
  compareSchema,
  compareTriggers,
  compareFunctions,
  runSchemaParity,
  normalizeIndexDefinition,
  normalizeCheckExpression,
  normalizeKeyExpression,
  normalizeDefaultExpression,
  decodeTriggerType,
  hasPinnedSearchPath,
  hasPublicExecute,
  COMPATIBILITY_FUNCTIONS,
  REQUIRED_HELPER_FUNCTIONS,
  UNSUPPORTED_PARITY_DIMENSIONS,
};
